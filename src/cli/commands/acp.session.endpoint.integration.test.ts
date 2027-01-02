/**
 * ACP sessions (`afk acp`, and `/ws` on `afk web`) honour AFK_LOCAL_BASE_URL.
 * Real session and provider; only the SDK client constructor is faked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../utils/debug.js', () => ({ debugLog: vi.fn() }));
vi.mock('../../agent/default-hook-registry.js', () => ({ createDefaultHookRegistry: () => ({ registry: undefined }) }));
vi.mock('../../agent/tools/skill-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensurePluginEntrypointsLoaded: vi.fn(async () => undefined),
}));
vi.mock('../../agent/trace/factory.js', () => ({ createDefaultTraceWriter: () => undefined }));
const wired = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../../agent/session/wire-executors.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../agent/session/wire-executors.js')>();
  return { ...real, wireExecutors: (opts: Parameters<typeof real.wireExecutors>[0]) => { wired.calls.push(opts as never); return real.wireExecutors(opts); } };
});
vi.mock('./acp.session.mcp.js', () => ({ connectAcpMcp: async () => undefined }));

import { __setAnthropicClientFactory } from '../../agent/providers/anthropic-direct/index.js';
import { __setOpenAIClientFactory } from '../../agent/providers/openai-compatible/query.js';
import { CHATGPT_BACKEND_BASE_URL } from '../../agent/providers/openai-compatible/responses-config.js';
import { resetSlotBindings } from '../../agent/session/model-slots.js';
import { useTmpAfkHome } from '../../agent/journal/__test-utils__/helpers.js';
import { anthropicText, openaiText, runTurn, uninstallWire } from '../../agent/session/__test-utils__/model-fallback-wire.js';
import { applyManagerApiKeyFallback } from '../../agent/tools/child-credential.js';
import { providerForModel } from '../../agent/providers/index.js';
import { _resetConfigCache, loadConfig } from '../config.js';
import { getJsonConfigPath } from '../../paths.js';
import { buildAcpSession, closeAcpSession } from './acp.session.js';

useTmpAfkHome();
const MODEL = 'claude-sonnet-4-6';
const LOCAL = 'http://127.0.0.1:9/local';
const OTHER = 'http://127.0.0.1:9/other';
let clients: Array<Record<string, unknown>> = [];

beforeEach(() => {
  clients = [];
  resetSlotBindings();
  _resetConfigCache();
  for (const name of ['AFK_PROVIDER', 'AFK_LOCAL_API_KEY', 'AFK_OPENAI_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']) vi.stubEnv(name, '');
  vi.stubEnv('ANTHROPIC_API_KEY', 'SYNTHETIC-ANTHROPIC');
  __setAnthropicClientFactory(((opts: Record<string, unknown>) => {
    clients.push(opts);
    return { messages: { create: () => (async function* () { yield* anthropicText(MODEL, 'ok'); })() } };
  }) as never);
});
afterEach(() => { uninstallWire(); resetSlotBindings(); _resetConfigCache(); vi.unstubAllEnvs(); });

it.each([
  [LOCAL, { baseURL: LOCAL, apiKey: 'local' }],
  ['', { baseURL: undefined, apiKey: 'SYNTHETIC-ANTHROPIC' }],
  ['https://api.anthropic.com', { baseURL: undefined, apiKey: 'SYNTHETIC-ANTHROPIC' }],
])('AFK_LOCAL_BASE_URL=%j', async (baseUrl, expected) => {
  vi.stubEnv('AFK_LOCAL_BASE_URL', baseUrl);
  const handle = await buildAcpSession({ model: MODEL, maxTurns: 10, cwd: process.cwd() });
  try { await runTurn(handle.session, 'synthetic prompt'); } finally { await closeAcpSession(handle); }
  expect(clients.length).toBeGreaterThan(0);
  for (const c of clients) expect({ baseURL: c['baseURL'], apiKey: c['apiKey'] }).toEqual(expected);
});

it('labels the key children may inherit with the model it was resolved for, not the default model', async () => {
  vi.stubEnv('AFK_MODEL', MODEL);
  vi.stubEnv('OPENAI_API_KEY', 'SYNTHETIC-OPENAI');
  vi.stubEnv('AFK_LOCAL_BASE_URL', LOCAL);
  await closeAcpSession(await buildAcpSession({ model: 'gpt-4o', maxTurns: 10, cwd: process.cwd() }));
  const opts = wired.calls.at(-1)! as { apiKey?: string; managerParentModel: string };
  expect(opts).toMatchObject({ apiKey: 'SYNTHETIC-OPENAI', managerParentModel: 'gpt-4o' });
  // What a Claude child on the local endpoint then inherits:
  expect(applyManagerApiKeyFallback({
    childModel: MODEL, configApiKey: undefined, parentApiKey: opts.apiKey, parentProvider: providerForModel(opts.managerParentModel),
  })).toBeUndefined();
});

it.each(['', OTHER])('refuses a slot whose key belongs to another provider than the pinned one (AFK_OPENAI_BASE_URL=%j)', async (openaiBaseUrl) => {
  vi.stubEnv('AFK_PROVIDER', 'anthropic');
  vi.stubEnv('AFK_OPENAI_BASE_URL', openaiBaseUrl);
  vi.stubEnv('AFK_LOCAL_BASE_URL', '');
  vi.stubEnv('AFK_MODEL_MEDIUM', 'gpt-4o');
  vi.stubEnv('AFK_MODEL_MEDIUM_API_KEY', 'SYNTHETIC-SLOT');
  await expect(buildAcpSession({ model: 'medium', maxTurns: 10, cwd: process.cwd() })).rejects.toThrow(/different provider/);
  expect(clients).toEqual([]);
});

it.each([
  ['gpt-5.5', '', CHATGPT_BACKEND_BASE_URL, 'SYNTHETIC-LOGIN'],
  ['gpt-5.5', 'SYNTHETIC-OPENAI', undefined, 'SYNTHETIC-OPENAI'], // the tier below keeps the session off the gateway
  ['medium', 'SYNTHETIC-OPENAI', CHATGPT_BACKEND_BASE_URL, 'SYNTHETIC-LOGIN'], // the chatgpt-oauth tier itself
])('%s with OPENAI_API_KEY=%j never sends the ChatGPT login to AFK_OPENAI_BASE_URL', async (model, openaiKey, baseURL, apiKey) => {
  mkdirSync(dirname(getJsonConfigPath()), { recursive: true });
  writeFileSync(getJsonConfigPath(), JSON.stringify({ models: { medium: { id: 'gpt-5.6', provider: 'chatgpt-oauth' } } }));
  loadConfig(); // the CLI installs the tiers before it starts ACP
  const home = mkdtempSync(join(tmpdir(), 'acp-endpoint-home-'));
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'SYNTHETIC-LOGIN' } }));
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
  for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'AFK_LOCAL_BASE_URL', 'AFK_OPENAI_USE_RESPONSES']) vi.stubEnv(name, '');
  vi.stubEnv('OPENAI_API_KEY', openaiKey);
  vi.stubEnv('AFK_OPENAI_BASE_URL', OTHER);
  __setOpenAIClientFactory(((opts: Record<string, unknown>) => {
    clients.push(opts);
    const create = async () => (async function* () { yield* openaiText('ok'); })();
    return { responses: { create }, chat: { completions: { create } } };
  }) as never);
  try {
    const handle = await buildAcpSession({ model, maxTurns: 10, cwd: process.cwd() });
    try { await runTurn(handle.session, 'synthetic prompt'); } finally { await closeAcpSession(handle); }
  } finally { rmSync(home, { recursive: true, force: true }); }
  expect(clients.map((c) => ({ baseURL: c['baseURL'], apiKey: c['apiKey'] }))).toEqual([{ baseURL, apiKey }]);
});

it.each(['ft:gpt-4o-mini:acme::x', 'chatgpt-4o-latest'])('starts on a keyed tier whose id it does not recognise (%s) and keeps that key', async (id) => {
  for (const name of ['AFK_LOCAL_BASE_URL', 'OPENAI_BASE_URL', 'CODEX_API_KEY']) vi.stubEnv(name, '');
  vi.stubEnv('AFK_PROVIDER', 'openai');
  vi.stubEnv('OPENAI_API_KEY', 'SYNTHETIC-OTHER-ACCOUNT');
  vi.stubEnv('AFK_MODEL_MEDIUM', id);
  vi.stubEnv('AFK_MODEL_MEDIUM_API_KEY', 'SYNTHETIC-SLOT');
  __setOpenAIClientFactory(((opts: Record<string, unknown>) => {
    clients.push(opts);
    const create = async () => (async function* () { yield* openaiText('ok'); })();
    return { responses: { create }, chat: { completions: { create } } };
  }) as never);
  const handle = await buildAcpSession({ model: 'medium', maxTurns: 10, cwd: process.cwd() });
  try { await runTurn(handle.session, 'synthetic prompt'); } finally { await closeAcpSession(handle); }
  expect(clients.map((c) => c['apiKey'])).toEqual(['SYNTHETIC-SLOT']);
});
