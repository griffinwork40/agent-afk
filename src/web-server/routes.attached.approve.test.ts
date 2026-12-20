import { afterEach, describe, expect, it } from 'vitest';
import type { ServerResponse } from 'node:http';
import { handleAttachedApprove } from './routes.attached.approve.js';
import { dispatchAttachedRoute } from './routes.attached.js';
import { AttachManager } from './attach-manager.js';
import { LiveBroker } from './live-broker.js';
import type { AttachStatePayload } from './shared/attach-wire.js';
import type { AttachPrompt } from '../agent/attach/protocol.js';
import { startFakeAttachServer, type FakeAttachServer } from '../__test-utils__/fake-attach-server.js';
import { waitFor } from '../__test-utils__/wait-for.js';

interface Captured { status: number; body: Record<string, unknown> }
function fakeRes(): { res: ServerResponse; out: Captured } {
  const out: Captured = { status: 0, body: {} };
  const res = {
    writeHead(status: number) { out.status = status; return res; },
    end(payload: string) { out.body = JSON.parse(payload) as Record<string, unknown>; },
  } as unknown as ServerResponse;
  return { res, out };
}

const PROMPT: AttachPrompt = { id: 'rp_abc', createdAt: '2026-01-01T00:00:00.000Z', request: { serverName: 'agent', origin: 'agent', type: 'choice', message: 'red or blue?', choices: ['red', 'blue'] } };

let server: FakeAttachServer | undefined;
let manager: AttachManager | undefined;
afterEach(async () => {
  manager?.stop();
  await server?.close();
  server = undefined;
  manager = undefined;
});

async function setup(pending?: AttachPrompt): Promise<{ srv: FakeAttachServer; mgr: AttachManager; states: AttachStatePayload[] }> {
  const srv = await startFakeAttachServer('term');
  if (pending) srv.welcome = { ...srv.welcome, prompt: pending };
  server = srv;
  const mgr = new AttachManager(new LiveBroker(0), { listPresence: async () => [{ sessionId: 'term', attachSocket: srv.socketPath, attachToken: srv.token }], presenceTtlMs: 0, reconnectMs: 5 });
  manager = mgr;
  const states: AttachStatePayload[] = [];
  mgr.subscribeState('term', (s) => states.push(s));
  await mgr.ensure('term');
  return { srv, mgr, states };
}

async function approve(mgr: AttachManager, body: unknown, sessionId?: string): Promise<{ handled: boolean; out: Captured }> {
  const { res, out } = fakeRes();
  const handled = await handleAttachedApprove(mgr, res, body, sessionId);
  return { handled, out };
}

describe('attached prompt answering', () => {
  it('a prompt pending at connect is listed and in attach_state (welcome carries it)', async () => {
    const { mgr } = await setup(PROMPT);
    expect(mgr.pendingPrompts()).toEqual([{ id: 'rp_abc', sessionId: 'term', createdAt: PROMPT.createdAt, request: PROMPT.request }]);
    expect(mgr.statePayload('term').promptId).toBe('rp_abc');
  });

  it('forwards the answer to the terminal, then the second tab gets 409 already_answered', async () => {
    const { srv, mgr } = await setup(PROMPT);
    const body = { requestId: 'rp_abc', response: { action: 'accept', content: { value: 'blue' } } };
    expect(await approve(mgr, body)).toEqual({ handled: true, out: { status: 200, body: { ok: true } } });
    expect(srv.received.find((m) => m.t === 'answer')).toMatchObject({ promptId: 'rp_abc', response: { action: 'accept', content: { value: 'blue' } } });
    expect(mgr.pendingPrompts()).toEqual([]);
    const second = await approve(mgr, body);
    expect(second.out.status).toBe(409);
    expect(second.out.body['error']).toBe('already_answered');
  });

  it('terminal answered first: prompt_end clears the card and a late POST conflicts', async () => {
    const { srv, mgr, states } = await setup(PROMPT);
    srv.broadcast({ t: 'prompt_end', id: 'rp_abc', by: 'terminal' });
    await waitFor(() => expect(mgr.pendingPrompts()).toEqual([]));
    expect(states.at(-1)?.promptId).toBeUndefined();
    expect((await approve(mgr, { requestId: 'rp_abc', response: { action: 'accept' } })).out.status).toBe(409);
  });

  it('the REPL refusing an answer (raced by the terminal) maps to 409', async () => {
    const { srv, mgr } = await setup(PROMPT);
    srv.onAnswer = () => ({ ok: false, error: 'unknown_prompt' });
    const { out } = await approve(mgr, { requestId: 'rp_abc', response: { action: 'accept' } });
    expect(out.status).toBe(409);
  });

  it('unknown ids 404; non-terminal ids fall through to the owned bridge', async () => {
    const { mgr } = await setup(PROMPT);
    expect((await approve(mgr, { requestId: 'rp_nope', response: { action: 'accept' } })).out.status).toBe(404);
    expect((await approve(mgr, { requestId: 'el_1', response: { action: 'accept' } })).handled).toBe(false);
  });

  it('a new prompt arrives live, and a socket drop clears it', async () => {
    const { srv, mgr, states } = await setup();
    srv.broadcast({ t: 'prompt', prompt: PROMPT });
    await waitFor(() => expect(states.at(-1)?.promptId).toBe('rp_abc'));
    srv.dropClients();
    await waitFor(() => expect(states.some((s) => !s.connected && s.promptId === undefined)).toBe(true));
    expect(mgr.sessionForPrompt('rp_abc')).toBeUndefined();
  });

  it('per-session approve route forwards terminal prompts and still 409s other approvals', async () => {
    const { srv, mgr } = await setup(PROMPT);
    const call = async (body: unknown) => {
      const { res, out } = fakeRes();
      await dispatchAttachedRoute(mgr, new Set(), res, '/api/sessions/term/approve', 'POST', async () => body);
      return out;
    };
    expect(await call({ requestId: 'el_7', response: { action: 'accept' } })).toMatchObject({ status: 409, body: { error: 'answer_in_terminal' } });
    expect(await call({ requestId: 'rp_abc', response: { action: 'accept', content: { value: 'red' } } })).toEqual({ status: 200, body: { ok: true } });
    expect(srv.received.filter((m) => m.t === 'answer')).toHaveLength(1);
  });
});
