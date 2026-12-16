/**
 * Probe boundaries against synthetic fixture scenarios (hang, oversized,
 * denied) and probe-side isolation (env, cwd, stdin, no shell).
 */
import { realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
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
    expect(Object.keys(out.env).filter(k => !k.startsWith('__CF'))).toEqual(['LC_ALL', 'NO_COLOR', 'TERM']);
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
