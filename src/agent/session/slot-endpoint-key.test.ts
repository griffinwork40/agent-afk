/**
 * A slot's own endpoint must not receive a credential issued for another
 * service. The session cases use the real session, provider and SDK client
 * against a loopback server.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSession } from '../session.js';
import { resolveOneShotTarget, routedOneShot } from '../providers/shared/one-shot-router.js';
import { useTmpAfkHome } from '../journal/__test-utils__/helpers.js';
import { writeXaiTokens } from '../providers/xai/auth-store.js';
import { isModelAvailable } from '../auth/model-availability.js';
import { applySlotCredentials, type SlotCredentialTarget } from './slot-credentials.js';
import { computeSlotBindings, resetSlotBindings, setSlotBindings, type ModelSlotBinding } from './model-slots.js';
import { slotEndpointPlaceholderKey } from './slot-endpoint-key.js';

useTmpAfkHome();
const OPENAI_KEY = 'SYNTHETIC-OPENAI';
const XAI_KEY = 'SYNTHETIC-XAI';
const SHIM = 'http://127.0.0.1:9/v1';
let server: Server;
let url: string;
let seen: string[];

beforeEach(async () => {
  seen = [];
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(req.headers.authorization ?? '');
      res.writeHead(400, { 'content-type': 'application/json' }); // not retried
      res.end(JSON.stringify({ error: { message: 'stub', type: 'invalid_request_error' } }));
    });
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  for (const name of ['AFK_PROVIDER', 'AFK_OPENAI_BASE_URL', 'OPENAI_BASE_URL', 'AFK_XAI_BASE_URL']) vi.stubEnv(name, '');
  vi.stubEnv('AFK_TRACE_DISABLED', '1');
  vi.stubEnv('OPENAI_API_KEY', OPENAI_KEY);
  vi.stubEnv('XAI_API_KEY', XAI_KEY);
  vi.stubEnv('ANTHROPIC_API_KEY', 'SYNTHETIC-ANTHROPIC');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  resetSlotBindings();
  await new Promise((r) => { server.close(r); });
});
const bind = (small: ModelSlotBinding): void => setSlotBindings({ ...computeSlotBindings(), small });

async function sentBySession(small: ModelSlotBinding): Promise<string[]> {
  bind(small);
  const session = new AgentSession({ model: 'small' });
  await session.sendMessage('synthetic prompt').catch(() => undefined);
  await session.close();
  return [...new Set(seen)];
}

describe('a session on a tier with its own endpoint', () => {
  it.each<[string, ModelSlotBinding]>([
    ['bare local id', { id: 'llama3.2:3b' }],
    ['explicit openai provider', { id: 'my-model', provider: 'openai' }],
    ['a GPT id behind a gateway', { id: 'gpt-4o-mini' }],
    ['a Grok id', { id: 'grok-4.5', provider: 'xai' }],
  ])('%s without a key: sends a placeholder', async (_name, slot) => {
    expect(await sentBySession({ ...slot, baseUrl: url })).toEqual(['Bearer local']);
  }, 30_000);

  it('a stored SuperGrok login is neither sent nor reported as ambiguous', async () => {
    writeXaiTokens({ access_token: 'SYNTHETIC-LOGIN', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600 } as never);
    expect(await sentBySession({ id: 'grok-4.5', provider: 'xai', baseUrl: url })).toEqual(['Bearer local']);
  }, 30_000);

  it('sends the tier key when there is one', async () => {
    expect(await sentBySession({ id: 'llama3.2:3b', baseUrl: url, apiKey: 'SYNTHETIC-TIER' })).toEqual(['Bearer SYNTHETIC-TIER']);
  }, 30_000);

  it('keeps OPENAI_API_KEY when AFK_OPENAI_BASE_URL already pairs it with this host', async () => {
    vi.stubEnv('AFK_OPENAI_BASE_URL', url);
    expect(await sentBySession({ id: 'llama3.2:3b', baseUrl: `${url}/` })).toEqual([`Bearer ${OPENAI_KEY}`]);
  }, 30_000);
});

describe('slotEndpointPlaceholderKey', () => {
  it.each<[string, Omit<ModelSlotBinding, 'id'>, 'openai-compatible' | 'xai' | 'anthropic', string | undefined]>([
    ['custom OpenAI endpoint', { baseUrl: SHIM }, 'openai-compatible', 'local'],
    ['custom xAI endpoint', { baseUrl: SHIM }, 'xai', 'local'],
    ['unparseable endpoint', { baseUrl: 'not a url' }, 'openai-compatible', 'local'],
    ['lookalike host', { baseUrl: 'https://api.openai.com.evil.test/v1' }, 'openai-compatible', 'local'],
    ['OpenAI\'s own API', { baseUrl: 'https://api.openai.com/v1' }, 'openai-compatible', undefined],
    ['xAI\'s own API', { baseUrl: 'https://api.x.ai/v1' }, 'xai', undefined],
    ['OpenAI key for xAI\'s API', { baseUrl: 'https://api.x.ai/v1' }, 'openai-compatible', 'local'],
    ['no endpoint', {}, 'openai-compatible', undefined],
    ['own key', { baseUrl: SHIM, apiKey: 'K' }, 'openai-compatible', undefined],
    ['slot names the ChatGPT login', { baseUrl: SHIM, provider: 'chatgpt-oauth' }, 'openai-compatible', undefined],
    ['Anthropic: handled by its provider', { baseUrl: SHIM }, 'anthropic', undefined],
  ])('%s', (_name, binding, route, expected) => {
    expect(slotEndpointPlaceholderKey(binding, route)).toBe(expected);
  });
});

it('a conflicting AFK_PROVIDER pin does not carry the placeholder to the pinned provider', () => {
  vi.stubEnv('AFK_PROVIDER', 'anthropic');
  bind({ id: 'my-model', provider: 'openai', baseUrl: SHIM });
  const config: SlotCredentialTarget = { model: 'small', apiKey: 'K' };
  applySlotCredentials(config);
  expect(config.apiKey).toBeUndefined();
});

it('AFK_PROVIDER=xai-oauth does not send the stored login to a tier endpoint', async () => {
  vi.stubEnv('AFK_PROVIDER', 'xai-oauth');
  writeXaiTokens({ access_token: 'SYNTHETIC-LOGIN', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600 } as never);
  bind({ id: 'grok-4.5', baseUrl: url });
  await routedOneShot({
    ...resolveOneShotTarget('small'), system: 's', user: 'synthetic', maxTokens: 8, label: { tag: '[t]', purpose: 't' }, quiet: true,
  }).catch(() => undefined);
  expect([...new Set(seen)]).toEqual(['Bearer local']);
});

it('AFK_XAI_BASE_URL pairs the endpoint with XAI_API_KEY only, never with the stored login', async () => {
  vi.stubEnv('AFK_XAI_BASE_URL', url);
  writeXaiTokens({ access_token: 'SYNTHETIC-LOGIN', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600 } as never);
  const slot: ModelSlotBinding = { id: 'grok-4.5', baseUrl: url };
  const oneShot = (): Promise<unknown> => routedOneShot({
    ...resolveOneShotTarget('small'), system: 's', user: 'synthetic', maxTokens: 8, label: { tag: '[t]', purpose: 't' }, quiet: true,
  }).catch(() => undefined);
  expect(await sentBySession(slot)).toEqual([`Bearer ${XAI_KEY}`]);
  await oneShot();
  expect([...new Set(seen)]).toEqual([`Bearer ${XAI_KEY}`]);
  vi.stubEnv('XAI_API_KEY', '');
  seen = [];
  expect(await sentBySession(slot)).toEqual([]);
  await oneShot();
  expect(seen).toEqual([]);
}, 30_000);

it('a keyless tier on its own endpoint is not shown as needing sign-in', () => {
  vi.stubEnv('XAI_API_KEY', '');
  bind({ id: 'grok-4.5', provider: 'xai', baseUrl: url });
  expect(isModelAvailable('small')).toBe(true);
  bind({ id: 'grok-4.5', provider: 'xai' });
  expect(isModelAvailable('small')).toBe(false);
});

it('one-shot calls on the tier (compaction, model_complete) follow the same rule', async () => {
  for (const slot of [{ id: 'llama3.2:3b', baseUrl: url }, { id: 'grok-4.5', provider: 'xai', baseUrl: url }] as ModelSlotBinding[]) {
    bind(slot);
    await routedOneShot({
      ...resolveOneShotTarget('small'), system: 's', user: 'synthetic', maxTokens: 8, label: { tag: '[t]', purpose: 't' }, quiet: true,
    }).catch(() => undefined);
  }
  expect(seen.length).toBeGreaterThan(1);
  expect(new Set(seen)).toEqual(new Set(['Bearer local']));
}, 30_000);
