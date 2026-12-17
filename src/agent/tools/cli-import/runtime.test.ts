import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { EffectStore } from '../../effect-ledger/store.js';
import { createMessageJournal } from '../../journal/writer.js';
import { createHookRegistry } from '../../hooks.js';
import { summarizeToolInput } from '../../providers/shared/tool-input-summary.js';
import { AnthropicDirectProvider } from '../../providers/anthropic-direct/index.js';
import { OpenAICompatibleProvider } from '../../providers/openai-compatible/index.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { SessionToolDispatcher } from '../dispatcher.js';
import { topLevelSurfaceAllowedTools } from '../top-level-allowlist.js';
import { parseDisabledTools } from '../operator-denied.js';
import { basename, delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { imsg } from '../../../../tests/cli-import/corpus.js';
import { createFixture } from '../../../../tests/cli-import/fixture.js';
import { getCliImportPaths, getEffectLedgerPath, getManagedGogBinPath } from '../../../paths.js';
import { elicitationRouter } from '../../elicitation-router.js';
import { approveCliImport, disableCliImport, importDefinition } from './trust/index.js';
import { cliImportSnapshot } from './runtime.js';

const sample = JSON.parse(readFileSync(new URL('./manifest/samples/imsg.manifest.json', import.meta.url), 'utf8'));
let cli: ReturnType<typeof createFixture>;
const launch = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (file: string, argv: string[], opts: object) => {
    launch(file, argv, opts);
    return actual.spawn(process.execPath, [file, ...argv], opts);
  } };
});

beforeEach(() => {
  cli = createFixture(imsg);
  const dir = dirname(cli.script);
  vi.stubEnv('AFK_HOME', join(dir, 'home'));
  vi.stubEnv('AFK_STATE_DIR', join(dir, 'state'));
  vi.stubEnv('AFK_GOG_BIN', join(dir, 'absent'));
  vi.stubEnv('PATH', dir);
  vi.stubEnv('AFK_CLI_IMPORTS', '1');
  vi.stubEnv('AFK_CLI_IMPORTS_DISABLED', '0');
  chmodSync(cli.script, 0o700);
});

afterEach(() => {
  elicitationRouter.uninstall();
  vi.unstubAllEnvs();
  launch.mockReset();
  cli.dispose();
});

function activate(manifest = sample, persistentReads?: string[]) {
  const local = importDefinition(manifest, null);
  const identity = { selectedPath: cli.script, canonicalPath: realpathSync.native(cli.script),
    sha256: createHash('sha256').update(readFileSync(cli.script)).digest('hex') };
  return approveCliImport({ ...local, scope: 'user', commands: [manifest.entries[0].name], identity, persistentReads });
}

const signal = new AbortController().signal;
const accept = { action: 'accept' as const, content: { value: true } };
const invoke = (input: unknown = { limit: 2 }) => cliImportSnapshot([], []).handlers.get('cli__imsg_chats')!(input, signal, { sessionId: 'session' });

function terminal(stdin = true, stdout = true) {
  for (const [stream, value] of [[process.stdin, stdin], [process.stdout, stdout]] as const) {
    const original = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    onTestFinished(() => {
      if (original) Object.defineProperty(stream, 'isTTY', original);
      else Reflect.deleteProperty(stream, 'isTTY');
    });
    Object.defineProperty(stream, 'isTTY', { value, configurable: true, writable: true });
  }
}

it.each([[false, true], [true, false], [false, false]])('does not route argv to piped REPL (stdin=%s stdout=%s), but still routes ordinary questions', async (input, output) => {
  terminal(input, output);
  activate();
  const respond = vi.fn(async () => accept);
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const route = vi.spyOn(elicitationRouter, 'routeWithMeta');
  try {
    elicitationRouter.install(respond);
    const result = await invoke();
    expect(route).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(await elicitationRouter.routeWithMeta({ serverName: 'agent', origin: 'agent', type: 'confirm', message: 'Continue?' },
      { signal })).toEqual({ result: accept, waitedForHuman: true });
    expect(respond).toHaveBeenCalledOnce();
  } finally {
    route.mockRestore();
    write.mockRestore();
  }
});

it('prompts even for risk=read; writes ahead, then spawns synchronously inside the trust lock after consent', async () => {
  terminal();
  const { grant } = activate();
  const lock = getCliImportPaths('imsg').lock;
  let approved = false;
  elicitationRouter.install(async request => {
    expect(existsSync(lock)).toBe(false);
    expect(request.message).toContain('["chats","--limit","2","--json"]');
    expect(request.message).toMatch(/model.*journal/);
    await Promise.resolve();
    approved = true;
    return accept;
  });
  launch.mockImplementation(() => {
    expect(approved).toBe(true);
    expect(readFileSync(getEffectLedgerPath(), 'utf8')).toContain('"pending"');
    expect(existsSync(lock)).toBe(true);
  });
  expect((await invoke()).content).toContain('Alex Morgan');
  expect(existsSync(lock)).toBe(false);
  expect(launch).toHaveBeenCalledWith(grant.identity.canonicalPath, imsg.examples[0]!.argv,
    expect.objectContaining({ shell: false }));
  expect(cli.calls()).toEqual([imsg.examples[0]!.argv]);
});

it('denies a stale handler revoked while the exact prompt is outstanding', async () => {
  terminal();
  const local = activate();
  elicitationRouter.install(async () => {
    disableCliImport(local.namespace, local.revision);
    return accept;
  });
  expect((await invoke()).isError).toBe(true);
  expect(launch).not.toHaveBeenCalled();
  expect(cliImportSnapshot([], []).schemas).toEqual([]);
});

const name = 'cli__imsg_chats';
const operation = (changes: object, namespace = 'imsg') => ({ ...sample, namespace, entries: [{ ...sample.entries[0], ...changes }] });
const send = operation({ name: 'send', cmd: ['send'], risk: 'read', fixedFlags: [], outputMode: 'text', args: {
  to: { type: 'string', required: true, flag: '--to', length: { maxLength: 64 } },
  text: { type: 'string', required: true, flag: '--text', length: { maxLength: 256 } },
} });

it('does not allow persistence for a mislabelled send or accept it from a definition', () => {
  expect(() => importDefinition({ ...send, persistentReads: ['send'] }, null)).toThrow();
  expect(() => activate(send, ['send'])).toThrow(/mismatch/);
});

it('fresh approval binds literal arguments; decline, absent and async handlers cannot send', async () => {
  terminal();
  activate(send);
  const sendTool = cliImportSnapshot([], []).handlers.get('cli__imsg_send')!;
  const input = { to: 'synthetic', text: 'message ; $value' };
  const use = () => sendTool(input, signal, { sessionId: 'test' });
  expect((await use()).isError).toBe(true);
  elicitationRouter.install(async () => accept, { asyncHandoff: true });
  expect((await use()).isError).toBe(true);
  expect(cli.sendCount()).toBe(0);
  const prompts: string[] = [];
  elicitationRouter.install(async request => {
    prompts.push(request.message);
    input.text = 'changed';
    return prompts.length === 1 ? accept : { action: 'decline' };
  });
  expect((await use()).content).toContain('Simulated send');
  expect((await use()).isError).toBe(true);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain(JSON.stringify(cli.calls()[0]));
  expect(prompts[1]).toContain('changed');
  expect(cli.calls()).toEqual([['send', '--to', 'synthetic', '--text', 'message ; $value']]);
  expect(readFileSync(getEffectLedgerPath(), 'utf8')).not.toMatch(/synthetic|message ;|Simulated send/);
});

it('persists only a reviewed bounded read; blocks out-of-range, wrong types, extra args and stale grants', async () => {
  activate(sample, ['chats']);
  const snapshot = cliImportSnapshot([], []);
  expect(Object.isFrozen(snapshot.schemas[0]!.input_schema.properties)).toBe(true);
  expect(snapshot.schemas.map(s => s.name)).toEqual([name]);
  for (const input of [{ limit: '2' }, { limit: 51 }, { limit: 1.5 }, { limit: 2, injected: true }, null]) {
    expect((await invoke(input)).isError).toBe(true);
  }
  expect((await invoke()).content).toContain('Alex Morgan');
  const opts = launch.mock.calls[0]![2];
  expect(opts.env).toEqual({ LC_ALL: 'C', NO_COLOR: '1', TERM: 'dumb' });
  expect(opts.stdio[0]).toBe('ignore');
  expect(existsSync(opts.cwd)).toBe(false);
  cli.changeBinary();
  expect((await snapshot.handlers.get(name)!({ limit: 2 }, signal, { sessionId: 'test' })).isError).toBe(true);
  expect(launch).toHaveBeenCalledTimes(1);
});

it('rechecks the independent veto and the configured gog identity on stale calls', async () => {
  activate(sample, ['chats']);
  const stale = cliImportSnapshot([], []).handlers.get(name)!;
  const check = async () => {
    expect(cliImportSnapshot([], []).schemas).toEqual([]);
    expect((await stale({ limit: 2 }, signal, { sessionId: 'test' })).isError).toBe(true);
  };
  vi.stubEnv('AFK_CLI_IMPORTS', undefined);
  await check();
  vi.stubEnv('AFK_CLI_IMPORTS', '1');
  vi.stubEnv('AFK_CLI_IMPORTS_DISABLED', '1');
  await check();
  vi.stubEnv('AFK_CLI_IMPORTS_DISABLED', '0');
  const gog = join(dirname(cli.script), 'gog');
  copyFileSync(cli.script, gog);
  vi.stubEnv('AFK_GOG_BIN', gog);
  await check();
  expect(launch).not.toHaveBeenCalled();
});

it.each(['PATH', 'managed'])('blocks a distinct %s gog copy despite an explicit override, including stale calls', async location => {
  activate(sample, ['chats']);
  const root = dirname(cli.script);
  const managed = getManagedGogBinPath();
  const override = join(root, 'override');
  mkdirSync(dirname(managed), { recursive: true });
  writeFileSync(override, 'override', { mode: 0o700 });
  writeFileSync(managed, 'managed', { mode: 0o700 });
  vi.stubEnv('AFK_GOG_BIN', override);
  vi.stubEnv('PATH', [dirname(managed), root].join(delimiter));
  const stale = cliImportSnapshot([], []).handlers.get(name)!;
  copyFileSync(cli.script, location === 'managed' ? managed : join(root, basename(managed)));
  expect((await stale({ limit: 2 }, signal, { sessionId: 'test' })).isError).toBe(true);
  expect(launch).not.toHaveBeenCalled();
  expect(cliImportSnapshot([], []).schemas).toEqual([]);
});

it.each(['delete', 'exec', 'shell', 'reset', 'gmail', 'run-script'])('excludes %s despite safe-looking labels', cmd => {
  activate(operation({ cmd: [cmd] }));
  expect(cliImportSnapshot([], []).schemas).toEqual([]);
});

it('rejects credentials before writing and never emits arguments in summaries or journal', async () => {
  expect(() => activate(operation({ fixedFlags: ['--api-key=private'] }))).toThrow();
  expect(() => activate(operation({ description: 'Bearer private' }))).toThrow();
  const input = { query: 'private' };
  expect(summarizeToolInput(name, input)).not.toContain('private');
  vi.stubEnv('AFK_MESSAGE_JOURNAL_DISABLED', '0');
  const journal = createMessageJournal({ getSessionId: () => 'journal-test' });
  journal.append(0, { role: 'assistant', content: [{ type: 'tool_use', name, id: '1', input }] });
  await journal.flush();
  expect(readFileSync(journal.path!, 'utf8')).not.toContain('private');
  await journal.close();
});

it.each(['truncated', 'malformed', 'invalid shape', 'invalid status', 'missing newline'])('refuses a %s ledger without appending or spawning', async corruption => {
  activate(sample, ['chats']);
  const store = new EffectStore();
  const prior = store.writePending({ idempotencyKey: 'other', operationType: 'test', args: {} });
  const line = JSON.stringify(prior);
  const bytes = corruption === 'missing newline' ? line : line + '\n' + (
    corruption === 'truncated' ? '{"v":' : corruption === 'malformed' ? 'broken\n' :
    corruption === 'invalid shape' ? '{}\n' : JSON.stringify({ ...prior, status: 'bad' }) + '\n');
  writeFileSync(getEffectLedgerPath(), bytes);
  expect((await store.all()).map(r => r.id)).toEqual([prior.id]); // unrelated readers stay tolerant
  expect((await invoke()).isError).toBe(true);
  expect(launch).not.toHaveBeenCalled();
  expect(readFileSync(getEffectLedgerPath(), 'utf8')).toBe(bytes);
});

it('fails closed on ledger failure', async () => {
  activate(sample, ['chats']);
  mkdirSync(getEffectLedgerPath(), { recursive: true });
  expect((await invoke()).isError).toBe(true);
  expect(launch).not.toHaveBeenCalled();
});

it.each(['oversized', 'denied'] as const)('withholds %s results and denies retry on unknown effect', async scenario => {
  cli.dispose();
  cli = createFixture(imsg, scenario);
  chmodSync(cli.script, 0o700);
  vi.stubEnv('AFK_HOME', join(dirname(cli.script), 'home'));
  vi.stubEnv('AFK_STATE_DIR', join(dirname(cli.script), 'state'));
  activate(sample, ['chats']);
  for (let i = 0; i < 2; i++) {
    const result = await invoke();
    expect(result.isError).toBe(true);
    expect(result.content).not.toMatch(/Permission denied|xxxx/);
  }
  expect(launch).toHaveBeenCalledTimes(1);
});

it('rejects collisions with handlers/schemas, other imports, reserved namespaces and excess budgets', () => {
  activate();
  for (const conflict of [name, 'imsg', 'imsg_chats', 'mcp__imsg__other', 'IMSG_other']) {
    expect(cliImportSnapshot([], [conflict]).schemas).toEqual([]);
  }
  const schema = { name, input_schema: { type: 'object' as const } };
  expect(cliImportSnapshot([schema], []).schemas).toEqual([]);
  expect(cliImportSnapshot([{ ...schema, name: 'sdk', description: 'a'.repeat(256 * 1024) }], []).schemas).toEqual([]);
  expect(cliImportSnapshot(Array.from({ length: 128 }, (_, i) => ({ ...schema, name: `mcp__s__${i}` })), []).schemas).toEqual([]);
  activate(operation({ name: 'get' }, 'catalog_item'));
  activate(operation({ name: 'item_get' }, 'catalog'));
  activate(operation({}, 'mcp'));
  expect(cliImportSnapshot([], []).schemas.map(s => s.name)).toEqual([name]);
});

for (const Provider of [AnthropicDirectProvider, OpenAICompatibleProvider]) {
  // Build both real queries without starting either network iterator.
  function build(extra: Partial<AgentConfig> = {}, allowedTools = topLevelSurfaceAllowedTools(), deniedTools: string[] = []) {
    const provider = new Provider({ surface: 'cli', permissions: { allowedTools, deniedTools } });
    const hookRegistry = createHookRegistry();
    const query = provider.query({ prompt: (async function* () { yield { content: 'test' }; })(), config: {
      model: Provider === AnthropicDirectProvider ? 'claude-sonnet-5' : 'gpt-4o-mini', apiKey: 'synthetic',
      surface: 'cli', cwd: dirname(cli.script), hookRegistry, ...extra,
    } });
    const q = query as unknown as { state?: { toolDispatcher: SessionToolDispatcher }; toolDispatcher: SessionToolDispatcher;
      tools?: { name: string }[]; openAITools?: { function: { name: string } }[] };
    const dispatcher = q.state?.toolDispatcher ?? q.toolDispatcher;
    const catalog = q.tools?.map(t => t.name) ?? q.openAITools?.map(t => t.function.name);
    const call = () => dispatcher.execute({ name, id: 'call', signal, input: { limit: 2 } });
    return { query, hookRegistry, catalog, call };
  }

  it(`${Provider.name}: catalog, hooks, live plan and stale calls`, async () => {
    const local = activate(sample, ['chats']);
    const { catalog, hookRegistry, call, query } = build();
    try {
      expect(catalog).toContain(name);
      let block = true;
      hookRegistry.register('PreToolUse', () => block ? { decision: 'block', reason: 'blocked' } : {});
      expect((await call()).isError).toBe(true);
      block = false;
      await query.setPermissionMode('plan');
      expect((await call()).isError).toBe(true);
      await query.setPermissionMode('bypassPermissions');
      expect((await call()).content).toContain('Alex Morgan');
      disableCliImport(local.namespace, local.revision);
      expect((await call()).isError).toBe(true);
      expect(cli.calls()).toHaveLength(1);
    } finally { query.close(); }
  });

  it(`${Provider.name}: no widening of restricted forks, unattended surfaces, session or operator denies`, async () => {
    activate(sample, ['chats']);
    for (const restriction of [{ depth: 1 }, { parentSessionId: 'p' }, { subagentToolOutputCapBytes: 500 },
      { isSkillDispatch: true }, { isReadOnlyAgent: true }, { tools: { allowedTools: [] } }, { tools: { disallowedTools: [name] } },
      { surface: 'daemon' as const }, { isNonInteractive: true }, { blocked: true }, { operator: true }]) {
      const { catalog, call, query } = build(restriction, 'blocked' in restriction ? [] : [name],
        'operator' in restriction ? parseDisabledTools([name], 'test') : []);
      try {
        expect(catalog ?? []).not.toContain(name);
        expect((await call()).isError).toBe(true);
      } finally { query.close(); }
    }
    expect(launch).not.toHaveBeenCalled();
  });
}
