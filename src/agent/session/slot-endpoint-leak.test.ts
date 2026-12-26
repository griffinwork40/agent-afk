/**
 * A model switch must not carry the startup slot's endpoint or key along.
 * Runs the real session, router and Anthropic client against a local server.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSession } from '../session.js';
import type { AgentConfig } from '../types.js';
import { computeSlotBindings, resetSlotBindings, setSlotBindings, type ModelSlotBinding } from './model-slots.js';

const GLOBAL_KEY = 'sk-ant-api03-FAKE-GLOBAL-KEY';
const SLOT_KEY = 'FAKE-SLOT-KEY';
let server: Server;
let url: string;
let seen: Array<{ path: string; model: string; auth: string }>;

beforeEach(async () => {
  seen = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      const model = body ? ((JSON.parse(body) as { model?: string }).model ?? '') : '';
      const auth = `${String(req.headers['x-api-key'] ?? '')} ${req.headers.authorization ?? ''}`.trim();
      seen.push({ path: (req.url ?? '').split('?')[0]!, model, auth });
      // A 400 is not retried, so each turn is exactly one request.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'stub' } }));
    });
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv('ANTHROPIC_API_KEY', GLOBAL_KEY);
  vi.stubEnv('OPENAI_API_KEY', 'FAKE-OPENAI-KEY');
  vi.stubEnv('AFK_OPENAI_BASE_URL', `${url}/openai`);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  resetSlotBindings();
  await new Promise((r) => { server.close(r); });
});

/** One turn per model in a single session. `/global` stands in for the default endpoint. */
async function runTurns(
  large: Partial<ModelSlotBinding>,
  models: [string, ...string[]],
  apiKey: string | undefined = GLOBAL_KEY,
): Promise<void> {
  const base = computeSlotBindings();
  setSlotBindings({ ...base, large: { ...base.large, ...large } });
  const config: AgentConfig = {
    model: models[0], baseUrl: `${url}/global`, ...(apiKey !== undefined ? { apiKey } : {}),
  };
  const session = new AgentSession(config);
  for (const [i, model] of models.entries()) {
    if (i > 0) await session.setModel(model);
    await session.sendMessage('hi').catch(() => undefined);
  }
  await session.close();
}

describe('startup slot credentials across a model switch', () => {
  it('never sends the global credential to the slot endpoint', async () => {
    await runTurns({ baseUrl: `${url}/slot` }, ['large', 'sonnet', 'large']);
    expect(seen.map((s) => s.path)).toEqual(['/slot/v1/messages', '/global/v1/messages', '/slot/v1/messages']);
    expect(seen.filter((s) => s.path.startsWith('/slot') && s.auth.includes(GLOBAL_KEY))).toEqual([]);
    expect(seen[1]?.auth).toContain(GLOBAL_KEY);
  }, 30_000);

  it('never sends the slot key to the default endpoint', async () => {
    await runTurns({ baseUrl: `${url}/slot`, apiKey: SLOT_KEY }, ['large', 'sonnet', 'large']);
    expect(seen.map((s) => s.path)).toEqual(['/slot/v1/messages', '/global/v1/messages', '/slot/v1/messages']);
    expect(seen.map((s) => s.auth.includes(SLOT_KEY))).toEqual([true, false, true]);
    expect(seen[1]?.auth).toContain(GLOBAL_KEY);
  }, 30_000);

  it('goes back to the key the caller passed, not the ambient one', async () => {
    await runTurns({ baseUrl: `${url}/slot`, apiKey: SLOT_KEY }, ['large', 'sonnet'], 'FAKE-CALLER-KEY');
    expect(seen[1]?.path).toBe('/global/v1/messages');
    expect(seen[1]?.auth).toContain('FAKE-CALLER-KEY');
  }, 30_000);

  it('keeps a key-only slot working after a switch when no other key exists', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '');
    await runTurns({ apiKey: SLOT_KEY }, ['large', 'sonnet'], undefined);
    expect(seen.map((s) => s.path)).toEqual(['/global/v1/messages', '/global/v1/messages']);
    expect(seen.every((s) => s.auth.includes(SLOT_KEY))).toBe(true);
  }, 30_000);

  it('keeps a slot key when switching to it from another provider family', async () => {
    await runTurns({ baseUrl: `${url}/slot`, apiKey: SLOT_KEY }, ['gpt-4o', 'large']);
    const slotTurn = seen.find((s) => s.path.startsWith('/slot'));
    expect(slotTurn?.auth).toContain(SLOT_KEY);
  }, 30_000);

  it('keeps a key-only slot key on the session endpoint after a provider switch', async () => {
    await runTurns({ apiKey: SLOT_KEY }, ['gpt-4o', 'large']);
    const turn = seen.find((s) => s.path.startsWith('/global'));
    expect(turn?.auth).toContain(SLOT_KEY);
  }, 30_000);

  it('never sends the ambient key to the session endpoint after a provider switch', async () => {
    await runTurns({}, ['gpt-4o', 'sonnet']);
    const turn = seen.find((s) => s.path.startsWith('/global'));
    expect(turn).toBeDefined();
    expect(turn?.auth).not.toContain(GLOBAL_KEY);
  }, 30_000);
});
