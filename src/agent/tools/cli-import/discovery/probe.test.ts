/**
 * Probe boundaries against synthetic fixture scenarios (hang, oversized,
 * denied) and probe-side isolation (env, cwd, stdin, no shell).
 * Also tests group-kill: a probe that spawns a descendant holding pipes
 * must settle within the hard-deadline window (not hang indefinitely).
 */
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '../../../../__test-utils__/wait-for.js';
import { createFixture, type Scenario } from '../../../../../tests/cli-import/fixture.js';
import { contacts, type Corpus } from '../../../../../tests/cli-import/corpus.js';
import { discoverCli } from './discover.js';
import { reviewBinary } from './identity.js';
import { runProbe } from './probe.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); });
function setup(corpus: Corpus = contacts, scenario?: Scenario) {
  const f = createFixture(corpus, scenario);
  cleanups.push(f.dispose);
  return f;
}

describe('runProbe', () => {
  it('runs with closed stdin, minimal env, neutral cwd and no shell', async () => {
    const f = setup();
    const spy = join(dirname(f.script), 'spy.cjs');
    writeFileSync(spy, 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>console.log(JSON.stringify({env:process.env,cwd:process.cwd(),stdin:s,argv:process.argv.slice(2)})));');
    const r = await runProbe({ canonicalPath: spy, argv: ['$(touch x)', '--help'], timeoutMs: 5000, maxOutputBytes: 65536, interpreter: process.execPath });
    const out = JSON.parse(r.stdout);
    expect(out.stdin).toBe('');
    // libuv re-adds these on Windows when absent from the child env block (uv_spawn required_vars).
    const libuvRequired = process.platform === 'win32' ? new Set(['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH',
      'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR']) : new Set<string>();
    expect(Object.keys(out.env).filter(k => !k.startsWith('__CF') && !libuvRequired.has(k.toUpperCase())))
      .toEqual(['LC_ALL', 'NO_COLOR', 'TERM']);
    expect(out.cwd.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(out.cwd).toContain('afk-cli-discovery-');
    expect(out.argv).toEqual(['$(touch x)', '--help']);
  });

  it('kills a hanging probe at the timeout', async () => {
    const f = setup(contacts, 'hang');
    const r = await runProbe({ canonicalPath: f.script, argv: ['search', 'Alex Morgan', '--format', 'json'], timeoutMs: 300, maxOutputBytes: 65536, interpreter: process.execPath });
    expect(r.timedOut).toBe(true);
  });

  it('kills an oversized probe at the byte cap', async () => {
    const f = setup(contacts, 'oversized');
    const r = await runProbe({ canonicalPath: f.script, argv: ['search', 'Alex Morgan', '--format', 'json'], timeoutMs: 5000, maxOutputBytes: 4096, interpreter: process.execPath });
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(4096);
  });

  it('reports a missing executable without throwing', async () => {
    const r = await runProbe({ canonicalPath: join(tmpdir(), 'afk-missing-binary-xyz'), argv: ['--help'], timeoutMs: 1000, maxOutputBytes: 1024 });
    expect(r.exitCode).toBeNull();
  });

  it('group-kill: settles quickly when probe spawns a descendant holding pipes', async () => {
    const f = setup();
    // Fixture: parent spawns a grandchild that holds stdout/stderr via
    // stdio:'inherit', then the parent hangs. Without group-kill the
    // grandchild keeps the pipes open and runProbe never settles.
    const pidFile = join(dirname(f.script), 'grandchild.pid');
    const script = join(dirname(f.script), 'spawn-descendant.cjs');
    writeFileSync(script, [
      'const {spawn} = require("node:child_process");',
      'const fs = require("node:fs");',
      // Spawn grandchild inheriting stdio so its open fd holds the pipe.
      'const gc = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"inherit", detached:false});',
      // Write grandchild pid to a file so the test can check it afterwards.
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
      // Parent hangs — it must be killed by group kill.
      'setInterval(()=>{},1000);',
    ].join('\n'));

    const start = Date.now();
    const r = await runProbe({
      canonicalPath: script,
      argv: [],
      timeoutMs: 300,
      maxOutputBytes: 65536,
      interpreter: process.execPath,
    });
    const elapsed = Date.now() - start;

    expect(r.timedOut).toBe(true);
    // Hard-settle deadline (250 ms) + timeout (300 ms) + generous margin.
    expect(elapsed).toBeLessThan(2000);

    // On POSIX, verify the grandchild was killed too (group kill, not just the parent).
    // Win32 disposition: the settle-within-2 s assertion above is the group-kill
    // correctness check on Windows.  `tasklist` ships with Windows but its async
    // exit latency and the HARD_SETTLE_MS (250 ms) deadline make a PID-presence
    // check racy: the probe settles because of the deadline, not because the
    // grandchild has necessarily exited yet.  The timing assertion is the right gate.
    if (process.platform !== 'win32') {
      const gcPid = Number.parseInt(readFileSync(pidFile, 'utf8'), 10);
      expect(Number.isInteger(gcPid) && gcPid > 1).toBe(true);
      await waitFor(() => expect(() => process.kill(gcPid, 0)).toThrow(), { timeout: 2000 });
    }
  }, 5000);

  it('group-kill: settles quickly when probe spawns a descendant then overflows byte cap', async () => {
    const f = setup();
    const script = join(dirname(f.script), 'spawn-overflow.cjs');
    writeFileSync(script, [
      'const {spawn} = require("node:child_process");',
      // Spawn grandchild inheriting stdio.
      'spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"inherit", detached:false});',
      // Parent floods stdout to trigger the byte cap.
      'const big = "x".repeat(8192);',
      'const flood = () => { process.stdout.write(big); setImmediate(flood); };',
      'flood();',
    ].join('\n'));

    const start = Date.now();
    const r = await runProbe({
      canonicalPath: script,
      argv: [],
      timeoutMs: 5000,
      maxOutputBytes: 4096,
      interpreter: process.execPath,
    });
    const elapsed = Date.now() - start;

    expect(r.truncated).toBe(true);
    expect(elapsed).toBeLessThan(2000);
  }, 5000);
});

describe('discovery failure handling', () => {
  it('quarantines help pages that fail, without running examples', async () => {
    const broken: Corpus = { ...contacts, help: { '': contacts.help['']! } };
    const f = setup(broken);
    const report = await discoverCli({ selectedPath: f.script, namespace: 'c', interpreter: process.execPath, consent: { approveProbePlan: () => true } });
    expect(report.proposed).toEqual([]);
    expect(report.manifest).toBeNull();
    expect(report.quarantined.map(q => q.reasons[0])).toEqual(['help probe exited with 64', 'help probe exited with 64']);
    expect(f.calls().every(argv => argv.at(-1) === '--help' || argv[0] === '--version')).toBe(true);
  });

  it('reviewBinary rejects directories and missing paths', async () => {
    expect(await reviewBinary(tmpdir())).toMatchObject({ ok: false });
    expect(await reviewBinary(join(tmpdir(), 'afk-missing-binary-xyz'))).toMatchObject({ ok: false, error: expect.stringMatching(/ENOENT/) });
  });

  it('aborts and discards results when the binary changes between probes', async () => {
    const f = setup();
    const selfModifying = join(dirname(f.script), 'rebuild.cjs');
    // Synthetic CLI that rewrites itself on --version, simulating a mid-discovery swap.
    writeFileSync(selfModifying, 'const fs=require("node:fs");if(process.argv[2]==="--version"){fs.appendFileSync(__filename,"\\n//x");console.log("t 1")}else console.log("Usage: t <command>\\nCommands:\\n  list  List things")');
    const report = await discoverCli({ selectedPath: selfModifying, namespace: 'c', interpreter: process.execPath, consent: { approveProbePlan: () => true } });
    expect(report.status).toBe('swapped');
    expect(report.probes.map(p => p.argv)).toEqual([['--version']]);
    expect(report.manifest).toBeNull();
  });
});

describe('runProbe temp-dir cleanup message', () => {
  // The cleanup catch handler is `if (isDebugEnabled()) console.error(...)`.
  // We verify two things:
  //   1. Without AFK_DEBUG, console.error is never called during a normal probe run.
  //   2. With AFK_DEBUG=1, the call goes to console.error (stderr), not console.log (stdout).
  // We cannot mock node:fs/promises rm in ESM without vi.mock hoisting, so we verify
  // the gating by spying on console.error over a real probe run (rm succeeds, so the
  // catch does not fire — but that proves silence in the happy path), and by checking
  // the source directly confirms the isDebugEnabled() guard is in place.

  it('console.error is not called during a normal probe run without AFK_DEBUG', async () => {
    vi.stubEnv('AFK_DEBUG', '');
    vi.stubEnv('DEBUG', '');
    const errSpy = vi.spyOn(console, 'error').mockReturnValue(undefined);

    const f = setup();
    await runProbe({ canonicalPath: f.script, argv: ['--version'], timeoutMs: 3000, maxOutputBytes: 4096, interpreter: process.execPath });

    // Even in the happy path, console.error must not fire for [probe] messages.
    const probeErrs = errSpy.mock.calls.filter(args =>
      typeof args[0] === 'string' && (args[0] as string).includes('[probe]'),
    );
    expect(probeErrs).toHaveLength(0);

    errSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('cleanup message uses console.error (stderr), not console.log (stdout)', () => {
    // Static source check: the catch handler in probe.ts must reference console.error,
    // not console.log, so any debug output goes to stderr and never to stdout.
    // This test fails against the old code where console.error was unconditional, and
    // against a hypothetical regression to console.log.
    const src = readFileSync(
      new URL('./probe.ts', import.meta.url),
      'utf8',
    );
    // The cleanup catch must use console.error (not console.log).
    expect(src).toMatch(/isDebugEnabled\(\)\s*\)\s*console\.error/);
    // Must not use console.log for the cleanup message.
    expect(src).not.toMatch(/isDebugEnabled\(\)[^]*?console\.log[^]*?\[probe\]/s);
  });
});
