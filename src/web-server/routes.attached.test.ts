import { afterEach, describe, expect, it } from 'vitest';
import type { ServerResponse } from 'node:http';
import { dispatchAttachedRoute } from './routes.attached.js';
import { AttachManager } from './attach-manager.js';
import { LiveBroker } from './live-broker.js';
import { startFakeAttachServer, type FakeAttachServer } from '../__test-utils__/fake-attach-server.js';

interface Captured { status: number; body: Record<string, unknown> }

function fakeRes(): { res: ServerResponse; out: Captured } {
  const out: Captured = { status: 0, body: {} };
  const res = {
    writeHead(status: number) { out.status = status; return res; },
    end(payload: string) { out.body = JSON.parse(payload) as Record<string, unknown>; },
  } as unknown as ServerResponse;
  return { res, out };
}

let server: FakeAttachServer | undefined;
let manager: AttachManager | undefined;
afterEach(async () => {
  manager?.stop();
  await server?.close();
  server = undefined;
  manager = undefined;
});

async function setup(): Promise<{ srv: FakeAttachServer; mgr: AttachManager }> {
  const srv = await startFakeAttachServer('term');
  server = srv;
  const mgr = new AttachManager(new LiveBroker(0), { listPresence: async () => [{ sessionId: 'term', attachSocket: srv.socketPath, attachToken: srv.token }], presenceTtlMs: 0 });
  manager = mgr;
  return { srv, mgr };
}

async function call(mgr: AttachManager | undefined, path: string, body: unknown = {}, owned = new Set<string>()): Promise<{ handled: boolean; out: Captured }> {
  const { res, out } = fakeRes();
  const handled = await dispatchAttachedRoute(mgr, owned, res, path, 'POST', async () => body);
  return { handled, out };
}

describe('dispatchAttachedRoute', () => {
  it('forwards prompt text raw (slash commands included) and reports queued, never session_busy', async () => {
    const { srv, mgr } = await setup();
    srv.onSend = () => ({ ok: true, queued: true });
    const { handled, out } = await call(mgr, '/api/sessions/term/prompt', { text: '/compact now' });
    expect(handled).toBe(true);
    expect(out).toEqual({ status: 202, body: { ok: true, queued: true } });
    expect(srv.received.find((m) => m.t === 'send')).toMatchObject({ text: '/compact now' });
  });

  it('forwards /commands input raw with a no-op command response', async () => {
    const { srv, mgr } = await setup();
    const { out } = await call(mgr, '/api/sessions/term/commands', { input: '/model opus' });
    expect(out).toEqual({ status: 200, body: { blocks: [], control: { kind: 'continue' } } });
    expect(srv.received.find((m) => m.t === 'send')).toMatchObject({ text: '/model opus' });
  });

  it('forwards interrupt', async () => {
    const { srv, mgr } = await setup();
    const { out } = await call(mgr, '/api/sessions/term/interrupt');
    expect(out).toEqual({ status: 200, body: { ok: true } });
    expect(srv.received.some((m) => m.t === 'interrupt')).toBe(true);
  });

  it('refuses approvals and choices with an answer-in-terminal message', async () => {
    const { mgr } = await setup();
    for (const path of ['/api/sessions/term/approve', '/api/sessions/term/choices/c1']) {
      const { handled, out } = await call(mgr, path, { requestId: 'r' });
      expect(handled).toBe(true);
      expect(out.status).toBe(409);
      expect(out.body['error']).toBe('answer_in_terminal');
      expect(String(out.body['message'])).toMatch(/terminal/);
    }
  });

  it('400s an empty prompt and 409s terminal_refused with the REPL reason when it rejects the send', async () => {
    const { srv, mgr } = await setup();
    expect((await call(mgr, '/api/sessions/term/prompt', { text: ' ' })).out.status).toBe(400);
    srv.onSend = () => ({ ok: false, error: 'a picker is open in the terminal; close it and try again' });
    for (const [path, body] of [['/api/sessions/term/prompt', { text: 'hi' }], ['/api/sessions/term/commands', { input: '/model' }]] as const) {
      const { out } = await call(mgr, path, body);
      expect(out.status).toBe(409);
      expect(out.body['error']).toBe('terminal_refused');
      expect(String(out.body['message'])).toContain('a picker is open in the terminal');
    }
  });

  it('502s attach_failed when the terminal cannot be reached (wrong token)', async () => {
    const srv = await startFakeAttachServer('term');
    server = srv;
    const mgr = new AttachManager(new LiveBroker(0), { listPresence: async () => [{ sessionId: 'term', attachSocket: srv.socketPath, attachToken: 'stale' }], presenceTtlMs: 0, reconnectMs: 60_000 });
    manager = mgr;
    const { out } = await call(mgr, '/api/sessions/term/prompt', { text: 'hi' });
    expect(out.status).toBe(502);
    expect(out.body['error']).toBe('attach_failed');
    expect(srv.received.some((m) => m.t === 'send')).toBe(false);
  });

  it('treats a presence record without a token as not attachable', async () => {
    const srv = await startFakeAttachServer('term');
    server = srv;
    const mgr = new AttachManager(new LiveBroker(0), { listPresence: async () => [{ sessionId: 'term', attachSocket: srv.socketPath }], presenceTtlMs: 0 });
    manager = mgr;
    expect((await call(mgr, '/api/sessions/term/prompt', { text: 'hi' })).handled).toBe(false);
    expect(srv.connections).toBe(0);
  });

  it('falls through for owned, non-attachable, unsafe ids, GETs, and no manager', async () => {
    const { mgr } = await setup();
    expect((await call(mgr, '/api/sessions/term/prompt', { text: 'x' }, new Set(['term']))).handled).toBe(false);
    expect((await call(mgr, '/api/sessions/other/prompt', { text: 'x' })).handled).toBe(false);
    expect((await call(mgr, '/api/sessions/..%2Fx/prompt', { text: 'x' })).handled).toBe(false);
    expect((await call(undefined, '/api/sessions/term/prompt', { text: 'x' })).handled).toBe(false);
    const { res } = fakeRes();
    expect(await dispatchAttachedRoute(mgr, new Set(), res, '/api/sessions/term/prompt', 'GET', async () => ({}))).toBe(false);
  });
});
