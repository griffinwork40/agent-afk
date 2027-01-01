/**
 * A depth-2+ child that retries on another model stays on the session's
 * configured Anthropic endpoint. Real nested manager, handle and provider; only
 * the SDK client constructor is faked, so no network is opened.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// A retried child can leave its SQLite stores open, and Windows cannot delete
// the temporary home while they are. Track them so the test closes each one.
const stores = vi.hoisted(() => [] as Array<{ close(): void }>);
vi.mock('../providers/shared/provider-stores.js', async (original) => {
  const real = await original<typeof import('../providers/shared/provider-stores.js')>();
  const track = <T extends { close(): void }>(store: T): T => { stores.push(store); return store; };
  return {
    ...real,
    makeDefaultMemoryStore: () => track(real.makeDefaultMemoryStore()),
    makeDefaultStateStore: () => track(real.makeDefaultStateStore()),
  };
});
import type { ModelProvider } from '../provider.js';
import type { SubagentManager } from '../subagent.js';
import { useTmpAfkHome } from '../journal/__test-utils__/helpers.js';
import { __setAnthropicClientFactory } from '../providers/anthropic-direct/index.js';
import { resetSlotBindings } from '../session/model-slots.js';
import { anthropicText, modelNotFound404, uninstallWire } from '../session/__test-utils__/model-fallback-wire.js';
import { buildForkedChildConfig } from './skill-executor/fork-child-config.js';
import { buildChildConfig } from './subagent/child-config.js';
import type { SubagentExecutor } from './subagent-executor.js';

useTmpAfkHome();
const LOCAL = 'http://127.0.0.1:9/local';
const FIRST = 'claude-haiku-5-5';
const RETRY = 'claude-sonnet-4-6';
let sent: Array<{ baseURL: unknown; key: unknown; model: unknown }> = [];

beforeEach(() => {
  sent = [];
  resetSlotBindings();
  for (const name of ['AFK_PROVIDER', 'AFK_LOCAL_BASE_URL', 'AFK_LOCAL_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) vi.stubEnv(name, '');
  vi.stubEnv('AFK_TRACE_DISABLED', '1');
  vi.stubEnv('ANTHROPIC_API_KEY', 'SYNTHETIC-ANTHROPIC');
  __setAnthropicClientFactory(((opts: Record<string, unknown>) => ({
    messages: {
      create: (body: Record<string, unknown>) => {
        sent.push({ baseURL: opts['baseURL'], key: opts['apiKey'] ?? opts['authToken'], model: body['model'] });
        if (body['model'] === FIRST) throw modelNotFound404(FIRST);
        return (async function* () { yield* anthropicText(RETRY, 'ok'); })();
      },
    },
  })) as never);
});
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  uninstallWire();
  resetSlotBindings();
  vi.unstubAllEnvs();
});

const signal = new AbortController().signal;
const parent = { sessionId: 'root', getInputStreamRef: () => ({ pushUserMessage: () => {} }), abortSignal: signal };
const childProviderFactory = (): ModelProvider => ({}) as unknown as ModelProvider;

const agentToolManager = (baseUrl: string | undefined): SubagentManager | undefined => buildChildConfig({
  parsed: {
    prompt: 'p', max_turns: 10, max_turns_explicit: false, max_tool_use_iterations: 0,
    max_tool_use_iterations_explicit: false, id_prefix: 'agent-tool', mode: 'foreground',
  },
  namedAgent: undefined, depth: 0, maxDepth: 3, currentCwd: undefined, signal,
  defaultConfig: { ...(baseUrl !== undefined ? { baseUrl } : {}) },
  defaultSubagentModel: RETRY,
  childProviderFactory,
  createChildExecutor: () => ({}) as unknown as SubagentExecutor,
}).childManager;

const skillManager = (baseUrl: string | undefined): SubagentManager | undefined => buildForkedChildConfig(
  {
    ctx: {
      parentSession: parent, defaultModel: RETRY, defaultSubagentModel: RETRY, depth: 0, maxDepth: 3,
      childProviderFactory, ...(baseUrl !== undefined ? { baseUrl } : {}),
    },
    currentCwd: undefined,
  },
  { model: RETRY },
  signal,
).childManager;

it.each([['agent tool', agentToolManager], ['skill fork', skillManager]])(
  'nested manager of the %s: the retry keeps the endpoint and never takes the ambient key',
  async (_name, build) => {
    for (const [baseUrl, key] of [[LOCAL, 'local'], [undefined, 'SYNTHETIC-ANTHROPIC']] as const) {
      sent = [];
      const manager = build(baseUrl)!;
      const handle = await manager.forkSubagent({
        parent: parent as never,
        agentType: 'nested-endpoint',
        config: { model: FIRST, ...(baseUrl !== undefined ? { baseUrl } : { apiKey: key }) },
        modelFallback: { model: RETRY },
      });
      try { await handle.runToResult('synthetic prompt'); } finally { await manager.teardownAll(); }
      expect(sent).toEqual([{ baseURL: baseUrl, key, model: FIRST }, { baseURL: baseUrl, key, model: RETRY }]);
    }
  },
);

it('the tier\'s own endpoint the first attempt used is not carried to the retry', async () => {
  const manager = agentToolManager(LOCAL)!;
  const handle = await manager.forkSubagent({
    parent: parent as never,
    agentType: 'nested-endpoint',
    config: { model: FIRST, baseUrl: 'http://127.0.0.1:9/rejected-tier' },
    modelFallback: { model: RETRY },
  });
  try { await handle.runToResult('synthetic prompt'); } finally { await manager.teardownAll(); }
  expect(sent.map((s) => s.baseURL)).toEqual(['http://127.0.0.1:9/rejected-tier', LOCAL]);
});
