/** `afk tools` read-only slice against a real temp trust store and synthetic fake CLIs only. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command, CommanderError } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contacts, imsg, type Corpus } from '../../../../tests/cli-import/corpus.js';
import { createFixture } from '../../../../tests/cli-import/fixture.js';
import { discoverCli } from '../../../agent/tools/cli-import/discovery/index.js';
import { approveCliImport, importDefinition, loadCliImports } from '../../../agent/tools/cli-import/trust/index.js';
import { getCliImportDir, getCliImportPaths } from '../../../paths.js';
import { registerToolsCommand, type ToolsCommandDeps } from './index.js';

let root: string;
const cleanups: Array<() => void> = [];
const originalExit = process.exitCode;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'afk tools-')));
  vi.stubEnv('AFK_HOME', join(root, 'home'));
  vi.stubEnv('AFK_STATE_DIR', join(root, 'state'));
  vi.stubEnv('AFK_REMOTE_DEPTH', '');
});
afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  process.exitCode = originalExit;
});

function fixture(corpus: Corpus) {
  const cli = createFixture(corpus);
  cleanups.push(cli.dispose);
  chmodSync(cli.script, 0o700);
  return cli;
}

async function run(args: string[], deps: ToolsCommandDeps = {}) {
  let out = '';
  const program = new Command().exitOverride();
  registerToolsCommand(program, { write: text => { out += text; }, ...deps });
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(['node', 'afk', 'tools', ...args]);
  } finally {
    stderr.mockRestore();
  }
  return { out, json: () => JSON.parse(out), stderr: stderr.mock.calls.map(c => String(c[0])).join('') };
}

const trusted = (consent = vi.fn(() => true)) => ({
  dryRun: { trusted: () => true, consent, interpreter: process.execPath, cwd: root },
});

async function enabledImport(corpus: Corpus) {
  const cli = fixture(corpus);
  const report = await discoverCli({
    namespace: corpus.name, selectedPath: cli.script, interpreter: process.execPath, consent: { approveProbePlan: () => true },
  });
  const { manifest, identity } = report;
  if (!manifest || !identity) throw new Error('fixture discovery failed');
  const { revision, definitionDigest } = importDefinition(manifest, null);
  approveCliImport({ namespace: corpus.name, revision, definitionDigest, scope: 'user', identity, commands: [manifest.entries[0]!.name] });
  return { cli, identity, manifest };
}

describe('registration', () => {
  it('rejects an unknown tools subcommand instead of falling through to the default REPL', async () => {
    const repl = vi.fn();
    const program = new Command().exitOverride();
    program.command('interactive', { isDefault: true }).argument('[input...]').action(repl);
    registerToolsCommand(program);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await expect(program.parseAsync(['node', 'afk', 'tools', 'foo'])).rejects.toBeInstanceOf(CommanderError);
      await expect(program.parseAsync(['node', 'afk', 'tools', 'foo'])).rejects.toMatchObject({ code: 'commander.unknownCommand' });
    } finally {
      stderr.mockRestore();
    }
    expect(repl).not.toHaveBeenCalled();
  });

  it('is registered in the real CLI entry point and the CLI reference generator', () => {
    for (const file of ['../../index.ts', '../../../../scripts/render-cli-reference.ts']) {
      expect(readFileSync(new URL(file, import.meta.url), 'utf8')).toMatch(/^\s*registerToolsCommand\(program\);$/m);
    }
  });
});

describe('list', () => {
  it('reports an empty store without creating the profile', async () => {
    const { json } = await run(['list', '--json']);
    expect(json()).toMatchObject({ imports: [], diagnostics: [] });
    expect(existsSync(join(root, 'home'))).toBe(false);
    expect((await run(['list'])).out).toContain('No imported CLI tools.');
  });

  it('shows a stored but unapproved definition as disabled with guidance', async () => {
    const cli = fixture(contacts);
    const report = await discoverCli({ namespace: 'contacts', selectedPath: cli.script, interpreter: process.execPath, consent: { approveProbePlan: () => true } });
    importDefinition(report.manifest, null);
    const [view] = (await run(['list', '--json'])).json().imports;
    expect(view).toMatchObject({ namespace: 'contacts', status: 'disabled', binding: 'unbound', selected: [], binary: null });
    expect(view.diagnostics).toEqual([expect.objectContaining({ reason: 'disabled' })]);
  });

  it('shows binary, fingerprint and granted commands, then executable drift after the binary changes', async () => {
    const { cli, identity } = await enabledImport(contacts);
    const [view] = (await run(['list', '--json'])).json().imports;
    expect(view).toMatchObject({ status: 'enabled', binding: 'verified', selected: ['search'], binary: identity });
    const text = (await run(['list'])).out;
    expect(text).toContain(identity.canonicalPath);
    expect(text).toContain(identity.sha256);
    cli.changeBinary();
    const [drifted] = (await run(['list', '--json'])).json().imports;
    expect(drifted).toMatchObject({ status: 'disabled', binding: 'unbound', selected: [] });
    expect(drifted.diagnostics[0]).toMatchObject({ reason: 'executable-drift', guidance: expect.stringContaining('dry-run') });
  });

  it('isolates a corrupt definition as an invalid row', async () => {
    mkdirSync(getCliImportDir(), { recursive: true, mode: 0o700 });
    chmodSync(dirname(getCliImportDir()), 0o700);
    writeFileSync(getCliImportPaths('broken').definition, '{not json', { mode: 0o600 });
    const { imports } = (await run(['list', '--json'])).json();
    expect(imports).toEqual([expect.objectContaining({ namespace: 'broken', status: 'invalid', commands: [] })]);
    expect(imports[0].diagnostics[0].reason).toBe('invalid-definition');
  });
});

describe('inspect', () => {
  it('shows exact argv previews, parameters, grant scope and a non-authoritative risk label', async () => {
    const { identity } = await enabledImport(contacts);
    const { import: view, riskLabel } = (await run(['inspect', 'contacts', '--json'])).json();
    expect(riskLabel).toMatch(/non-authoritative/);
    expect(view).toMatchObject({ scope: 'user', binding: 'verified' });
    const search = view.commands.find((c: { name: string }) => c.name === 'search');
    expect(search).toMatchObject({
      selected: true, suggestedRisk: 'read', argv: [identity.canonicalPath, 'search', '--format', 'json', '--', '<name>'],
      parameters: [{ key: 'name', type: 'string', required: true, mapping: 'positional 0', constraints: expect.any(Array) }],
    });
    expect(view.commands.find((c: { name: string }) => c.name === 'lookup')).toMatchObject({ selected: false });
    const text = (await run(['inspect', 'contacts'])).out;
    expect(text).toContain(`argv:   '${identity.canonicalPath}' search --format json -- '<name>'`);
    expect(text).toContain('(non-authoritative)');
  });

  it('fails with guidance for an unknown import', async () => {
    const { json } = await run(['inspect', 'nope', '--json']);
    expect(json()).toMatchObject({ ok: false, reason: expect.stringContaining('afk tools list') });
    expect(process.exitCode).toBe(2);
  });
});

describe('dry-run', () => {
  it('fails closed without a trusted terminal: no consent prompt, no probe, no store', async () => {
    const cli = fixture(imsg);
    const consent = vi.fn(() => true);
    const { json } = await run(['dry-run', cli.script, '--json'], { dryRun: { trusted: () => false, consent, interpreter: process.execPath } });
    expect(json()).toMatchObject({ ok: false, status: 'untrusted', granted: false, probes: [] });
    expect(consent).not.toHaveBeenCalled();
    expect(cli.calls()).toEqual([]);
    expect(existsSync(join(root, 'home'))).toBe(false);
  });

  it('treats a remote run as untrusted by default', async () => {
    vi.stubEnv('AFK_REMOTE_DEPTH', '1');
    const cli = fixture(imsg);
    const { json } = await run(['dry-run', cli.script, '--json'], { dryRun: { consent: () => true, interpreter: process.execPath } });
    expect(json().status).toBe('untrusted');
    expect(cli.calls()).toEqual([]);
  });

  it('runs nothing when consent is denied', async () => {
    const cli = fixture(imsg);
    const { json } = await run(['dry-run', cli.script, '--json'], trusted(vi.fn(() => false)));
    expect(json()).toMatchObject({ status: 'denied', probes: [] });
    expect(cli.calls()).toEqual([]);
  });

  it('proposes tools with exact argv, runs only help probes, never sends, and writes zero grants', async () => {
    const cli = fixture(imsg);
    const consent = vi.fn(() => true);
    const first = (await run(['dry-run', cli.script, '--namespace', 'imsg', '--json'], trusted(consent))).json();
    expect(consent).toHaveBeenCalledTimes(1);
    for (const argv of cli.calls()) expect(argv.at(-1) === '--help' || (argv.length === 1 && argv[0] === '--version')).toBe(true);
    expect(cli.sendCount()).toBe(0);
    expect(existsSync(join(root, 'home'))).toBe(false);
    expect(loadCliImports()).toEqual({ active: [], disabled: [], diagnostics: [] });
    expect(first).toMatchObject({ ok: true, status: 'proposed', dryRun: true, granted: false, namespace: 'imsg' });
    const canonical = realpathSync.native(cli.script);
    const chats = first.proposed.find((c: { name: string }) => c.name === 'chats');
    expect(chats.argv[0]).toBe(canonical);
    expect(chats.argv).toContain('--limit');
    const send = first.proposed.find((c: { name: string }) => c.name === 'send');
    if (send) expect(send.suggestedRisk).toBe('send');
    // Deterministic scripted preview: same binary, same JSON.
    const second = (await run(['dry-run', cli.script, '--namespace', 'imsg', '--json'], trusted())).json();
    expect(second).toEqual(first);
    const text = (await run(['dry-run', cli.script, '--namespace', 'imsg'], trusted())).out;
    expect(text).toContain('Proposed tools (not granted):');
    expect(text).toContain('nothing was imported, granted or registered');
  });

  it('warns on an existing import and on a protected namespace', async () => {
    await enabledImport(contacts);
    const cli = fixture(contacts);
    const existing = (await run(['dry-run', cli.script, '--namespace', 'contacts', '--json'], trusted())).json();
    expect(existing.collisions).toEqual([expect.stringContaining('already exists')]);
    const reserved = (await run(['dry-run', cli.script, '--namespace', 'gmail', '--json'], trusted())).json();
    expect(reserved.collisions).toEqual([expect.stringContaining('reserved or protected')]);
  });

  it('refuses an ambiguous bare name and lists the candidates without probing either', async () => {
    const consent = vi.fn(() => true);
    const dirs = ['a', 'b'].map(name => join(root, name));
    dirs.forEach((dir, i) => {
      mkdirSync(dir);
      writeFileSync(join(dir, 'dupe'), `#!/bin/sh\n# build ${i}\n`, { mode: 0o700 });
    });
    vi.stubEnv('PATH', dirs.join(process.platform === 'win32' ? ';' : ':'));
    const result = (await run(['dry-run', 'dupe', '--json'], trusted(consent))).json();
    expect(result).toMatchObject({ status: 'unresolved', probes: [] });
    expect(result.notes[0]).toMatch(/matches 2 different executables/);
    expect(result.notes).toEqual(expect.arrayContaining(dirs.map(dir => `candidate: ${join(dir, 'dupe')}`)));
    expect(consent).not.toHaveBeenCalled();
  });
});
