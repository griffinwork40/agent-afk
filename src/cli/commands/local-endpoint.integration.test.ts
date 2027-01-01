/**
 * With AFK_LOCAL_BASE_URL set, no CLI session may send the Anthropic credential
 * to that server. Real sessions, provider and SDK client against a loopback
 * server, so the recorded header is what a real request would carry.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wired = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../../agent/session/wire-executors.js', () => ({
  wireExecutors: (opts: Record<string, unknown>) => {
    wired.calls.push(opts);
    return {
      rootManager: {
        abortAllAndDrain: async () => {}, setOnSubagentSucceeded: () => {},
        getPendingChildTerminalWrites: () => [], getPendingChildBillingStreams: () => [],
      },
      composeExecutor: { setOnSubagentSucceeded: () => {}, getPendingChildBillingStreams: () => [] },
      continuationRegistry: { dispose: () => {}, getPendingReleaseWrites: () => [] },
    };
  },
}));
vi.mock('../../agent/tools/skill-bridge.js', async (original) => ({
  ...(await original<Record<string, unknown>>()), ensurePluginEntrypointsLoaded: async () => {},
}));
vi.mock('../../agent/default-hook-registry.js', () => ({ createDefaultHookRegistry: () => ({ registry: undefined }) }));
vi.mock('../../utils/debug.js', () => ({ debugLog: vi.fn() }));

import type { AgentSession } from '../../agent/session.js';
import { AnthropicDirectProvider } from '../../agent/providers/anthropic-direct/index.js';
import { computeSlotBindings, resetSlotBindings, setSlotBindings } from '../../agent/session/model-slots.js';
import { createWiredExecutors } from '../../agent/session/create-wired-executors.js';
import { useTmpAfkHome } from '../../agent/journal/__test-utils__/helpers.js';
import { closeStore as closeGoalStore } from '../../agent/goals/goal-store.js';
import { getApiKey } from '../shared-helpers.js';
import { loadConfig } from '../config.js';
import { resetEnvConfigCache } from '../config/env-tier.js';
import { buildChatSession, type ChatSessionSetupParams } from './chat.session-setup.js';
import { buildDaemonSessionFactory } from './daemon-session-factory.js';
import { buildAgentSession, type BuildAgentSessionDeps } from './interactive/bootstrap-session-builder.js';

useTmpAfkHome();
const CLOUD_KEY = 'SYNTHETIC-ANTHROPIC';
const MODEL = 'claude-sonnet-4-6';
let server: Server;
let url: string;
let seen: string[];
// Windows cannot delete the test's AFK_HOME while a store in it is open.
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  seen = [];
  wired.calls = [];
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${String(req.headers['x-api-key'] ?? '')}${req.headers.authorization ?? ''}`);
      res.writeHead(400, { 'content-type': 'application/json' }); // not retried: one request per turn
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'stub' } }));
    });
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  resetSlotBindings();
  for (const name of ['AFK_PROVIDER', 'AFK_OPENAI_BASE_URL', 'AFK_LOCAL_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) vi.stubEnv(name, '');
  vi.stubEnv('AFK_TRACE_DISABLED', '1');
  vi.stubEnv('AFK_MODEL', MODEL);
  vi.stubEnv('ANTHROPIC_API_KEY', CLOUD_KEY);
  vi.stubEnv('OPENAI_API_KEY', 'SYNTHETIC-OPENAI');
  vi.stubEnv('AFK_LOCAL_BASE_URL', url);
  resetEnvConfigCache();
});
afterEach(async () => {
  for (const close of cleanups.splice(0)) close();
  closeGoalStore(); // process-wide, opened by the first session's goal prompt
  vi.unstubAllEnvs();
  resetEnvConfigCache();
  resetSlotBindings();
  await new Promise((r) => { server.close(r); });
});

async function chatSession(): Promise<AgentSession> {
  const params: ChatSessionSetupParams = {
    model: MODEL, sessionModel: MODEL, apiKey: getApiKey(), maxTurns: 1, baseUrl: loadConfig().baseUrl,
    systemPrompt: undefined, systemPromptSource: undefined, basePrompt: undefined, providerHints: undefined,
    providerRaw: undefined, thinking: undefined, effort: undefined, maxBudgetUsd: undefined, taskBudget: undefined,
    maxOutputTokens: undefined, maxToolUseIterations: undefined, worktreeCwd: undefined, traceWriter: undefined,
    mcpManager: undefined, resumeConfig: {}, permissionMode: undefined, temperature: undefined,
    openaiBaseUrl: undefined, autoResumeOnUsageLimit: undefined,
  };
  const built = await buildChatSession(params);
  cleanups.push(() => { built.sharedMemoryStore.close(); built.sharedStateStore.close(); built.workspaceStore?.close(); });
  return built.session;
}
async function replSession(): Promise<AgentSession> {
  const deps = {
    model: MODEL, resumeConfig: {}, maxTurns: 1, baseUrl: loadConfig().baseUrl, hookRegistry: undefined,
    providerFactory: () => new AnthropicDirectProvider({}),
  } as unknown as BuildAgentSessionDeps;
  return buildAgentSession(deps);
}
async function daemonSession(): Promise<AgentSession> {
  const key = getApiKey();
  const shared = { model: MODEL, baseUrl: loadConfig().baseUrl!, ...(key !== undefined ? { apiKey: key } : {}) };
  const factory = buildDaemonSessionFactory(shared);
  cleanups.push(() => factory.dispose());
  return factory({ ...shared, maxTurns: 1 });
}
const surfaces: Array<[string, () => Promise<AgentSession>]> = [
  ['afk chat', chatSession], ['the REPL', replSession], ['the daemon', daemonSession],
];

async function runTurn(build: () => Promise<AgentSession>): Promise<string[]> {
  const session = await build();
  await session.sendMessage('synthetic prompt').catch(() => undefined);
  await session.close();
  return seen;
}

describe('AFK_LOCAL_BASE_URL', () => {
  it.each(surfaces)('%s sends the placeholder, not the Anthropic key', async (_name, build) => {
    expect(await runTurn(build)).toEqual(['Bearer local']);
  }, 30_000);

  it.each(surfaces)('%s sends AFK_LOCAL_API_KEY when set', async (_name, build) => {
    vi.stubEnv('AFK_LOCAL_API_KEY', 'SYNTHETIC-LOCAL');
    expect(await runTurn(build)).toEqual(['Bearer SYNTHETIC-LOCAL']);
  }, 30_000);

  it.each([surfaces[0]!, surfaces[2]!])('children of %s resolve keys by the same rule', async (_name, build) => {
    await (await build()).close();
    const opts = wired.calls[0]! as { apiKey?: string; baseUrl?: string; resolveApiKeyForModel: (m: string) => string | undefined };
    expect(opts.baseUrl).toBe(url);
    expect(opts.apiKey).toBeUndefined();
    expect(opts.resolveApiKeyForModel(MODEL)).toBeUndefined();
    expect(opts.resolveApiKeyForModel('gpt-4o')).toBe('SYNTHETIC-OPENAI');
  }, 30_000);

  it('a library session with its own baseUrl gives children no ambient key', () => {
    createWiredExecutors({ model: MODEL, baseUrl: url }, { unattended: true });
    const opts = wired.calls[0]! as { apiKey?: string; resolveApiKeyForModel: (m: string) => string | undefined };
    expect([opts.apiKey, opts.resolveApiKeyForModel(MODEL)]).toEqual([undefined, undefined]);
  });

  it('a daemon task on a tier bound to a local-* model fails when there is no local server', () => {
    vi.stubEnv('AFK_LOCAL_BASE_URL', '');
    setSlotBindings({ ...computeSlotBindings(), large: { id: 'local-qwen' } });
    expect(() => buildDaemonSessionFactory({ model: MODEL })({ model: 'large' })).toThrow(/AFK_LOCAL_BASE_URL/);
    expect(seen).toEqual([]);
  });

  it('unset: the Anthropic key is resolved as before', () => {
    vi.stubEnv('AFK_LOCAL_BASE_URL', '');
    expect(getApiKey()).toBe(CLOUD_KEY);
  });
});
