/**
 * Where a browser-started session's prompt and credential actually go.
 *
 * Contract: a credential only ever reaches the provider it was issued for, and
 * a configured local endpoint is never bypassed. Everything from SessionOwner
 * down to the provider is real; only the SDK client constructors are faked, so
 * each recorded call is the exact (endpoint, key, model) a real request would
 * carry. All keys are synthetic and no network is opened.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fallback = vi.hoisted(() => ({ model: undefined as string | undefined, tiers: {} as Record<string, unknown> }));
const wired = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../cli/config/json-tier.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadJsonConfig: () => ({ config: fallback.model ? { fallbackModel: fallback.model } : {}, modelsPartial: fallback.tiers, sourcePath: undefined }),
}));
vi.mock('./session-owner.mcp-warm.js', () => ({ takeWebMcpManager: async () => undefined, prewarmWebMcp: () => async () => {} }));
vi.mock('../agent/default-hook-registry.js', () => ({ createDefaultHookRegistry: () => ({ registry: undefined }) }));
vi.mock('../agent/session/wire-executors.js', () => ({
  wireExecutors: (opts: Record<string, unknown>) => {
    wired.calls.push(opts);
    return {
      rootManager: { setOnSubagentSucceeded: () => {}, abortAllAndDrain: async () => {}, getPendingChildTerminalWrites: () => [] },
      composeExecutor: { setOnSubagentSucceeded: () => {} },
    };
  },
}));
vi.mock('../utils/debug.js', () => ({ debugLog: vi.fn() }));

import { endpointKeysOpt } from '../agent/auth/endpoint-keys.js';
import { SessionOwner } from './session-owner.js';
import type { WebSessionControl } from './session-owner.control.js';
import { createWebSlashContext } from './slash-context.web.js';
import { BufferingWriter } from './writer.buffer.js';
import { infoCommands } from '../cli/slash/commands/info.js';
import type { SessionStats } from '../cli/slash/types.js';
import type { FastModeStatus } from '../agent/fast-mode.js';
import { startWebServer } from './server.js';
import { loadConfig } from '../cli/config.js';
import { saveSession } from '../cli/session-store.js';
import { createSessionStats } from '../cli/slash/session-stats.js';
import { CHATGPT_BACKEND_BASE_URL } from '../agent/providers/openai-compatible/responses-config.js';
import { useTmpAfkHome } from '../agent/journal/__test-utils__/helpers.js';
import { resetSlotBindings } from '../agent/session/model-slots.js';
import { __setAnthropicClientFactory } from '../agent/providers/anthropic-direct/index.js';
import { __setOpenAIClientFactory } from '../agent/providers/openai-compatible/query.js';
import { anthropicText, openaiText, uninstallWire, usageLimit429 } from '../agent/session/__test-utils__/model-fallback-wire.js';

useTmpAfkHome();

const ANTHROPIC_KEY = 'SYNTHETIC-ANTHROPIC';
const OPENAI_KEY = 'SYNTHETIC-OPENAI';
const XAI_KEY = 'SYNTHETIC-XAI';
const LOCAL = 'http://127.0.0.1:9/local';
const OTHER = 'http://127.0.0.1:9/other';

interface Sent { wire: 'anthropic' | 'openai'; baseURL: string | undefined; key: unknown; model: unknown; tier?: unknown }
let sent: Sent[] = [];
let failModel: string | undefined;
let rejectOpenAI: (() => Error) | undefined;
const owners: SessionOwner[] = [];

async function* replay(events: unknown[]): AsyncIterable<unknown> { yield* events; }

beforeEach(() => {
  sent = [];
  failModel = undefined;
  rejectOpenAI = undefined;
  wired.calls = [];
  fallback.model = undefined;
  fallback.tiers = {};
  for (const name of ['AFK_PROVIDER', 'AFK_LOCAL_BASE_URL', 'AFK_LOCAL_API_KEY', 'AFK_OPENAI_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'AFK_MODEL', 'CLAUDE_MODEL']) vi.stubEnv(name, '');
  vi.stubEnv('AFK_TRACE_DISABLED', '1');
  vi.stubEnv('ANTHROPIC_API_KEY', ANTHROPIC_KEY);
  vi.stubEnv('OPENAI_API_KEY', OPENAI_KEY);
  vi.stubEnv('XAI_API_KEY', XAI_KEY);
  resetSlotBindings();
  __setAnthropicClientFactory(((opts: Record<string, unknown>) => ({
    messages: {
      create: (body: Record<string, unknown>) => {
        sent.push({ wire: 'anthropic', baseURL: opts['baseURL'] as string | undefined, key: opts['apiKey'] ?? opts['authToken'], model: body['model'] });
        if (body['model'] === failModel) throw usageLimit429();
        return replay(anthropicText(String(body['model']), 'ok'));
      },
    },
  })) as never);
  __setOpenAIClientFactory(((opts: Record<string, unknown>) => {
    const create = async (body: Record<string, unknown>) => {
      sent.push({ wire: 'openai', baseURL: opts['baseURL'] as string | undefined, key: opts['apiKey'], model: body['model'], ...(body['service_tier'] !== undefined ? { tier: body['service_tier'] } : {}) });
      if (rejectOpenAI) throw rejectOpenAI();
      return replay(openaiText('ok'));
    };
    return { responses: { create }, chat: { completions: { create } } };
  }) as never);
});
afterEach(async () => {
  await Promise.all(owners.splice(0).map((o) => o.closeAll()));
  uninstallWire();
  resetSlotBindings();
  vi.unstubAllEnvs();
});

function newOwner(model = 'claude-sonnet-4-6'): SessionOwner {
  loadConfig(); // what `afk web` does at startup: installs the slot bindings from env
  const owner = new SessionOwner({ model });
  owners.push(owner);
  return owner;
}
async function turn(owner: SessionOwner, id: string): Promise<void> {
  owner.submitPrompt(id, 'synthetic prompt');
  await (owner as unknown as { turns: Map<string, Promise<void>> }).turns.get(id);
}
/** Create with `model`; if that is accepted, also send a prompt, so a leak shows in `sent`. */
async function createAndSend(owner: SessionOwner, model?: string): Promise<unknown> {
  try {
    const { id } = await owner.create(model === undefined ? {} : { model });
    await turn(owner, id);
    return undefined;
  } catch (err) { return err; }
}

describe('new chat: a model the web provider cannot serve', () => {
  it.each(['gpt-5.5', 'grok', 'grok-4.5', 'org/model', 'o3'])('%s is refused before any request is built', async (model) => {
    const err = await createAndSend(newOwner(), model);
    expect(sent).toEqual([]);
    expect(err).toMatchObject({ status: 422, envelope: { error: 'model_not_supported', message: expect.stringContaining(model) } });
    expect(wired.calls).toEqual([]); // refused before executors, stores or MCP exist
  });

  it('is refused when it is the launch model, not only when the browser picks it', async () => {
    const err = await createAndSend(newOwner('gpt-5.5'));
    expect(sent).toEqual([]);
    expect(err).toMatchObject({ status: 422 });
  });

  it('a tier rebound to another provider is refused under its tier name', async () => {
    vi.stubEnv('AFK_MODEL_LOCAL', 'llama3.2:3b');
    vi.stubEnv('AFK_MODEL_LOCAL_BASE_URL', OTHER);
    const err = await createAndSend(newOwner(), 'local');
    expect(sent).toEqual([]);
    expect(err).toMatchObject({ status: 422 });
  });

  it('AFK_PROVIDER=openai never sends the OpenAI key to Anthropic', async () => {
    vi.stubEnv('AFK_PROVIDER', 'openai');
    const err = await createAndSend(newOwner(), 'claude-sonnet-4-6');
    expect(sent).toEqual([]);
    expect(err).toMatchObject({ status: 422, envelope: { message: expect.stringContaining('Unset AFK_PROVIDER') } });
  });

  it('AFK_PROVIDER=anthropic does not carry an OpenAI tier key to Anthropic', async () => {
    vi.stubEnv('AFK_PROVIDER', 'anthropic');
    vi.stubEnv('AFK_MODEL_SMALL', 'gpt-4o-mini');
    vi.stubEnv('AFK_MODEL_SMALL_API_KEY', 'SYNTHETIC-SLOT');
    const err = await createAndSend(newOwner(), 'small');
    expect(sent).toEqual([]);
    expect(err).toMatchObject({ status: 422 });
  });

  it.each(['not-a-model', '', 'local', 'local-qwen'])('%j (unknown or unconfigured) fails closed', async (model) => {
    const err = await createAndSend(newOwner(), model);
    expect(sent).toEqual([]);
    expect(err).toMatchObject({ status: 422 });
  });

  it('a Claude model still works and gets the Anthropic key', async () => {
    expect(await createAndSend(newOwner(), 'claude-haiku-5-5')).toBeUndefined();
    expect(sent).toEqual([{ wire: 'anthropic', baseURL: undefined, key: ANTHROPIC_KEY, model: 'claude-haiku-5-5' }]);
  });

  it('is served by its own provider, with its own key, when models.fallback enables the router', async () => {
    fallback.model = 'claude-haiku-5-5';
    expect(await createAndSend(newOwner(), 'gpt-4o')).toBeUndefined();
    expect(sent).toEqual([expect.objectContaining({ wire: 'openai', key: OPENAI_KEY, model: 'gpt-4o' })]);
  });

  it('a fallback removed while the session is being built cannot reopen the direct path', async () => {
    fallback.model = 'claude-haiku-5-5';
    const owner = newOwner();
    const creating = owner.create({ model: 'gpt-4o' });
    fallback.model = undefined;
    await turn(owner, (await creating).id);
    expect(sent.map((s) => [s.wire, s.key])).toEqual([['openai', OPENAI_KEY]]);
  });
});

describe('/model in a running chat', () => {
  async function running(model?: string): Promise<{ owner: SessionOwner; id: string }> {
    const owner = newOwner(model);
    const { id } = await owner.create();
    return { owner, id };
  }

  it.each(['gpt-5.5', 'grok', 'local'])('refuses %s and keeps the chat on its model', async (target) => {
    const { owner, id } = await running();
    await expect(owner.getSession(id)!.setModel(target)).rejects.toThrow(/./);
    await turn(owner, id);
    expect(sent).toEqual([expect.objectContaining({ key: ANTHROPIC_KEY, model: 'claude-sonnet-4-6' })]);
  });

  it('switches between Claude models on the same endpoint', async () => {
    const { owner, id } = await running();
    await owner.getSession(id)!.setModel('claude-haiku-5-5');
    await turn(owner, id);
    expect(sent).toEqual([expect.objectContaining({ key: ANTHROPIC_KEY, model: 'claude-haiku-5-5' })]);
  });

  it('refuses a Claude tier on another endpoint, in both directions', async () => {
    vi.stubEnv('AFK_MODEL_SMALL', 'claude-haiku-5-5');
    vi.stubEnv('AFK_MODEL_SMALL_BASE_URL', OTHER);
    const cloud = await running();
    await expect(cloud.owner.getSession(cloud.id)!.setModel('small')).rejects.toThrow(/new chat/i);
    const tier = await running('small');
    await expect(tier.owner.getSession(tier.id)!.setModel('claude-sonnet-4-6')).rejects.toThrow(/new chat/i);
    await turn(cloud.owner, cloud.id);
    await turn(tier.owner, tier.id);
    expect(sent).toEqual([
      { wire: 'anthropic', baseURL: undefined, key: ANTHROPIC_KEY, model: 'claude-sonnet-4-6' },
      { wire: 'anthropic', baseURL: OTHER, key: 'local', model: 'claude-haiku-5-5' },
    ]);
  });

  it('the router carries a switch to the other provider with that provider\'s key', async () => {
    fallback.model = 'claude-haiku-5-5';
    const { owner, id } = await running();
    await turn(owner, id);
    await owner.getSession(id)!.setModel('gpt-4o');
    await turn(owner, id);
    expect(sent.map((s) => [s.wire, s.key])).toEqual([['anthropic', ANTHROPIC_KEY], ['openai', OPENAI_KEY]]);
  });
});

it.each(['/fork', '/resume'])('%s of a chat whose model can no longer run says why and starts nothing', async (command) => {
  fallback.model = 'claude-haiku-5-5';
  const owner = newOwner();
  const { id: old } = await owner.create({ model: 'gpt-4o' });
  await turn(owner, old);
  // /resume of the open chat itself is a no-op, so it comes from another one.
  const id = command === '/resume' ? (await owner.create({})).id : old;
  if (id !== old) await turn(owner, id);
  const before = [...owner.owned];
  fallback.model = undefined; // the operator removed models.fallback
  sent = [];
  const { stats } = (owner as unknown as { controls: Map<string, { stats: SessionStats }> }).controls.get(id)!;
  const error = vi.fn();
  const ctx = createWebSlashContext({ current: owner.getSession(id)! }, stats, new BufferingWriter(), process.cwd());
  ctx.out.error = error;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const result = await owner.executeSessionControl(id, { name: command, summary: command, handler: async () => 'continue' }, ctx, command === '/resume' ? old : '');
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/gpt-4o cannot run in a browser chat/));
  expect(result.control).toEqual({ kind: 'continue' });
  expect([...owner.owned]).toEqual(before);
  expect(sent).toEqual([]);
});

const controlOf = (owner: SessionOwner, id: string): WebSessionControl =>
  (owner as unknown as { controls: Map<string, WebSessionControl> }).controls.get(id)!;
function fast(owner: SessionOwner, id: string): FastModeStatus {
  const controls = controlOf(owner, id).context();
  controls.fastMode!.setPreference('on');
  return controls.fastMode!.resolveStatus(controls.getFastModeContext!());
}

describe('/fast in a routed chat', () => {

  it('reports what the next request will do, and follows /model', async () => {
    fallback.model = 'claude-haiku-5-5';
    const owner = newOwner();
    const { id } = await owner.create({ model: 'gpt-5.5' });
    expect(fast(owner, id)).toMatchObject({ effective: true });
    await turn(owner, id);
    expect(sent.at(-1)).toMatchObject({ model: 'gpt-5.5', tier: 'priority' });
    const { stats } = controlOf(owner, id) as unknown as { stats: SessionStats };
    const ctx = createWebSlashContext({ current: owner.getSession(id)! }, stats, new BufferingWriter(), process.cwd());
    await owner.executeSessionControl(id, infoCommands.find((c) => c.name === '/model')!, ctx, 'haiku');
    expect(fast(owner, id)).toMatchObject({ effective: false, reason: 'unsupported-model' });
  });

  it('follows an automatic fallback to another model', async () => {
    fallback.model = 'claude-haiku-5-5';
    const owner = newOwner();
    const { id } = await owner.create({ model: 'claude-opus-5-5' });
    expect(fast(owner, id)).toMatchObject({ effective: true });
    failModel = 'claude-opus-5-5';
    await turn(owner, id);
    expect(sent.map((s) => s.model)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5']);
    expect(fast(owner, id)).toMatchObject({ effective: false, reason: 'unsupported-model' });
  });

  it('follows /model to another tier with the same wire id after an automatic fallback', async () => {
    fallback.model = 'large';
    vi.stubEnv('AFK_MODEL_LARGE', 'claude-opus-5-5');
    vi.stubEnv('AFK_MODEL_SMALL', 'claude-opus-5-5');
    vi.stubEnv('AFK_MODEL_SMALL_BASE_URL', OTHER);
    const owner = newOwner();
    const { id } = await owner.create({ model: 'claude-sonnet-4-6' });
    failModel = 'claude-sonnet-4-6';
    await turn(owner, id);
    expect(sent.at(-1)).toMatchObject({ baseURL: undefined, model: 'claude-opus-5-5' });
    expect(fast(owner, id)).toMatchObject({ effective: true });
    const { stats } = controlOf(owner, id) as unknown as { stats: SessionStats };
    const ctx = createWebSlashContext({ current: owner.getSession(id)! }, stats, new BufferingWriter(), process.cwd());
    await owner.executeSessionControl(id, infoCommands.find((c) => c.name === '/model')!, ctx, 'small');
    expect(fast(owner, id)).toMatchObject({ effective: false, reason: 'custom-endpoint' });
    await turn(owner, id);
    expect(sent.at(-1)).toMatchObject({ baseURL: OTHER, model: 'claude-opus-5-5' });
  });

  it('is off for an OpenAI tier on its own endpoint, in status and on the wire', async () => {
    fallback.model = 'claude-haiku-5-5';
    vi.stubEnv('AFK_MODEL_SMALL', 'gpt-5.5');
    vi.stubEnv('AFK_MODEL_SMALL_BASE_URL', OTHER);
    vi.stubEnv('AFK_MODEL_SMALL_API_KEY', 'SYNTHETIC-SLOT');
    const owner = newOwner();
    const { id } = await owner.create({ model: 'small' });
    expect(fast(owner, id)).toMatchObject({ effective: false, reason: 'custom-endpoint' });
    await turn(owner, id);
    expect(sent).toEqual([{ wire: 'openai', baseURL: OTHER, key: 'SYNTHETIC-SLOT', model: 'gpt-5.5' }]);
  });
});

it('AFK_OPENAI_BASE_URL is honoured by a routed chat, its children and /fast', async () => {
  fallback.model = 'claude-haiku-5-5';
  vi.stubEnv('AFK_OPENAI_BASE_URL', OTHER);
  const owner = newOwner();
  const { id } = await owner.create({ model: 'gpt-5.5' });
  await turn(owner, id);
  expect(sent).toEqual([{ wire: 'openai', baseURL: OTHER, key: OPENAI_KEY, model: 'gpt-5.5' }]);
  expect(wired.calls[0]!['openaiBaseUrl']).toBe(OTHER);
  expect(fast(owner, id)).toMatchObject({ effective: false, reason: 'custom-endpoint' });
});

describe('a ChatGPT login in ~/.codex/auth.json and no OpenAI key', () => {
  let home: string;
  const login = (token: string): void => {
    writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, account_id: 'acct' } }));
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'web-route-home-'));
    mkdirSync(join(home, '.codex'));
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
    for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'AFK_OPENAI_USE_RESPONSES']) vi.stubEnv(name, '');
    fallback.model = 'claude-haiku-5-5';
    login('SYNTHETIC-LOGIN');
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it('is not sent to AFK_OPENAI_BASE_URL: without a key for it, the chat and its children stay on ChatGPT', async () => {
    vi.stubEnv('AFK_OPENAI_BASE_URL', OTHER);
    expect(await createAndSend(newOwner(), 'gpt-5.5')).toBeUndefined();
    expect(sent[0]).toMatchObject({ baseURL: CHATGPT_BACKEND_BASE_URL, key: 'SYNTHETIC-LOGIN' });
    expect(wired.calls[0]).not.toHaveProperty('openaiBaseUrl');
  });

  it('is not sent after the gateway answers 401 and codex has written a newer login', async () => {
    vi.stubEnv('AFK_OPENAI_BASE_URL', OTHER);
    vi.stubEnv('OPENAI_API_KEY', OPENAI_KEY);
    rejectOpenAI = () => { login('SYNTHETIC-LOGIN-2'); return Object.assign(new Error('unauthorized'), { status: 401 }); };
    await createAndSend(newOwner(), 'gpt-5.5');
    expect(sent.length).toBeGreaterThan(0);
    expect([...new Set(sent.map((s) => [s.baseURL, s.key].join()))]).toEqual([`${OTHER},${OPENAI_KEY}`]);
  });

  it('still goes to the ChatGPT backend when no endpoint is set', async () => {
    await createAndSend(newOwner(), 'gpt-5.5');
    expect(sent[0]).toMatchObject({ baseURL: CHATGPT_BACKEND_BASE_URL, key: 'SYNTHETIC-LOGIN' });
  });

  it.each([
    [undefined, CHATGPT_BACKEND_BASE_URL, false],
    [LOCAL, LOCAL, true], // the operator paired this login with this URL
  ])('a chatgpt-oauth tier with URL %s ignores AFK_OPENAI_BASE_URL, also when there is a key for it', async (baseUrl, expected, custom) => {
    vi.stubEnv('AFK_OPENAI_BASE_URL', OTHER);
    vi.stubEnv('OPENAI_API_KEY', OPENAI_KEY);
    fallback.tiers = { medium: { id: 'gpt-5.5', provider: 'chatgpt-oauth', ...(baseUrl !== undefined ? { baseUrl } : {}) } };
    const owner = newOwner();
    const { id } = await owner.create({ model: 'medium' });
    await turn(owner, id);
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) expect(s).toMatchObject({ baseURL: expected, key: 'SYNTHETIC-LOGIN' });
    // Children can run on that tier too, so they get the gateway only when the tier has its own URL.
    expect(wired.calls[0]!['openaiBaseUrl']).toBe(baseUrl === undefined ? undefined : OTHER);
    expect(fast(owner, id).reason === 'custom-endpoint').toBe(custom);
  });
});

describe('AFK_LOCAL_BASE_URL', () => {
  beforeEach(() => { vi.stubEnv('AFK_LOCAL_BASE_URL', LOCAL); });

  it.each([undefined, 'claude-haiku-5-5'])('fallback %s: prompts go to the local endpoint without the Anthropic key', async (target) => {
    fallback.model = target;
    expect(await createAndSend(newOwner())).toBeUndefined();
    expect(sent).toEqual([{ wire: 'anthropic', baseURL: LOCAL, key: 'local', model: 'claude-sonnet-4-6' }]);
  });

  it.each(['https://api.anthropic.com', 'https://api.anthropic.com/'])('%s is Anthropic itself, not a local endpoint', async (url) => {
    vi.stubEnv('AFK_LOCAL_BASE_URL', url);
    expect(await createAndSend(newOwner())).toBeUndefined();
    expect(sent).toEqual([{ wire: 'anthropic', key: ANTHROPIC_KEY, model: 'claude-sonnet-4-6' }]);
  });

  it('uses AFK_LOCAL_API_KEY when set', async () => {
    vi.stubEnv('AFK_LOCAL_API_KEY', 'SYNTHETIC-LOCAL');
    await createAndSend(newOwner());
    expect(sent).toEqual([expect.objectContaining({ baseURL: LOCAL, key: 'SYNTHETIC-LOCAL' })]);
  });

  it('accepts a local-* model and stays on the endpoint after /model', async () => {
    const owner = newOwner('local-qwen');
    const { id } = await owner.create();
    await turn(owner, id);
    await owner.getSession(id)!.setModel('claude-haiku-5-5');
    await turn(owner, id);
    expect(sent.map((s) => [s.baseURL, s.key, s.model])).toEqual([[LOCAL, 'local', 'local-qwen'], [LOCAL, 'local', 'claude-haiku-5-5']]);
  });

  it('child agents inherit the endpoint and never the ambient Anthropic key', async () => {
    await newOwner().create();
    const opts = wired.calls[0]! as { baseUrl?: string; apiKey?: string; resolveApiKeyForModel: (m: string) => string | undefined };
    expect(opts.baseUrl).toBe(LOCAL);
    expect(opts.apiKey).toBeUndefined();
    expect(opts.resolveApiKeyForModel('claude-haiku-5-5')).toBeUndefined();
    expect(opts.resolveApiKeyForModel('gpt-4o')).toBe(OPENAI_KEY);
    expect(endpointKeysOpt(opts.resolveApiKeyForModel).endpointKeys?.baseUrl).toBe(LOCAL); // for their retries
  });

  it.each(['', '  '])('still refuses an empty model name (%j)', async (model) => {
    expect(await createAndSend(newOwner(), model)).toMatchObject({ status: 422, envelope: { error: 'model_not_supported' } });
    expect(sent).toEqual([]);
  });

  it('still refuses another provider\'s model', async () => {
    expect(await createAndSend(newOwner(), 'gpt-5.5')).toMatchObject({ status: 422 });
    expect(sent).toEqual([]);
  });
});

describe('over HTTP', () => {
  type Models = { default: string; models: Array<{ id: string }>; groups: Array<{ label: string; rows: Array<{ id: string }> }> };
  async function withServer<T>(model: string, run: (call: (path: string, body?: unknown) => Promise<{ status: number; body: unknown }>) => Promise<T>): Promise<T> {
    const handle = await startWebServer({ port: 0, owner: newOwner(model) });
    try {
      return await run(async (path, body) => {
        const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
          headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' },
          ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, body: await res.json() };
      });
    } finally { await handle.stop(); }
  }

  it('create answers 422 with the reason, and the menu offers only what create accepts', async () => {
    await withServer('claude-sonnet-4-6', async (call) => {
      expect(await call('/api/sessions', { model: 'gpt-5.5' })).toEqual({
        status: 422, body: { error: 'model_not_supported', message: expect.stringContaining('gpt-5.5') },
      });
      const { models, groups } = (await call('/api/models')).body as Models;
      expect(groups.map((g) => g.label)).toEqual(['Anthropic']);
      expect(models.length).toBeGreaterThan(3);
      const owner = owners[0]!;
      for (const { id } of models) expect(owner.modelRefusal(id), id).toBeUndefined();
    });
  });

  it('resuming a stored chat on a model that cannot run here answers 422 with the reason', async () => {
    const stored = { ...createSessionStats('gpt-5.5'), sessionId: 'stored-gpt', cwd: process.cwd() };
    saveSession(stored, 'stored-gpt');
    await withServer('claude-sonnet-4-6', async (call) => {
      expect(await call('/api/sessions/stored-gpt/resume', {})).toEqual({
        status: 422, body: { error: 'model_not_supported', message: expect.stringContaining('gpt-5.5') },
      });
      expect(owners[0]!.owned.size).toBe(0);
    });
    expect(sent).toEqual([]);
  });

  it('the menu hides an unusable launch model but still reports it as the default', async () => {
    await withServer('gpt-5.5', async (call) => {
      const body = (await call('/api/models')).body as Models;
      expect(body.default).toBe('gpt-5.5');
      expect(body.models.map((m) => m.id)).not.toContain('gpt-5.5');
    });
  });

  it('the menu lists every provider when the router is on', async () => {
    fallback.model = 'claude-haiku-5-5';
    await withServer('claude-sonnet-4-6', async (call) => {
      const { groups } = (await call('/api/models')).body as Models;
      expect(groups.map((g) => g.label)).toEqual(expect.arrayContaining(['Anthropic', 'OpenAI', 'xAI']));
    });
  });
});
