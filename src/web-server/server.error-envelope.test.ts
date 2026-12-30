/**
 * Integration tests for the unified error envelope contract.
 *
 * Contract: every error response from the web server must carry
 *   { error: string, message: string }
 * and certain scenarios require additional fields:
 *   - 413 oversized body: error='payload_too_large', client can read the response
 *   - unexpected throws: 500 with generic message, no internal details
 *   - HttpError thrown by route: maps to its status and envelope
 *   - choices errors: all have message
 *   - 429 auth rate limit: Retry-After header + retryAfterMs body field
 *
 * Pattern: real node:http server on an ephemeral port, native fetch (no mocks,
 * no supertest), matching the convention in server.test.ts.
 */

import { request as httpRequest, type ServerResponse } from 'node:http';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { startWebServer, type WebServerHandle } from './server.js';
import { HttpError } from './http-error.js';
import { handleChoiceAnswer } from './routes.choices.js';
import type { RouteContext } from './routes.js';
import type { SessionOwner } from './session-owner.js';

let handle: WebServerHandle | undefined;

afterEach(async () => {
  await handle?.stop();
  handle = undefined;
});

async function start(opts: Parameters<typeof startWebServer>[0] = {}): Promise<WebServerHandle> {
  handle = await startWebServer({ port: 0, ...opts });
  return handle;
}

function api(h: WebServerHandle, path: string): string {
  return `http://127.0.0.1:${h.port}${path}`;
}

function authed(h: WebServerHandle, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${h.token}`, ...extra };
}

// ---------------------------------------------------------------------------
// HttpError class unit test
// ---------------------------------------------------------------------------

describe('HttpError', () => {
  it('carries status and envelope', () => {
    const e = new HttpError(413, { error: 'payload_too_large', message: 'too big' });
    expect(e.status).toBe(413);
    expect(e.envelope.error).toBe('payload_too_large');
    expect(e.envelope.message).toBe('too big');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('HttpError');
  });

  it('propagates optional hint and retryAfterMs', () => {
    const e = new HttpError(429, { error: 'rate_limited', message: 'slow down', hint: 'wait', retryAfterMs: 5000 });
    expect(e.envelope.hint).toBe('wait');
    expect(e.envelope.retryAfterMs).toBe(5000);
  });
});

// ---------------------------------------------------------------------------
// 413 oversized body — the RED→GREEN scenario
// ---------------------------------------------------------------------------

describe('oversized body → 413', () => {
  it('returns 413 payload_too_large with the limit in the message', async () => {
    const h = await start({ owned: new Set(['s1']), submitPrompt: () => {} });
    // Send 1 MB + 1 byte
    const oversized = Buffer.alloc(1_000_001, 0x61);
    const res = await fetch(api(h, '/api/sessions/s1/prompt'), {
      method: 'POST',
      headers: {
        ...authed(h),
        'content-type': 'application/octet-stream',
        origin: `http://127.0.0.1:${h.port}`,
      },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const body = await res.json() as { error: string; message: string; hint?: string };
    expect(body.error).toBe('payload_too_large');
    expect(body.message).toMatch(/1,000,000/);
    expect(body.hint).toBeTruthy();
  });

  it('client can read the 413 response body (socket not reset)', async () => {
    // The drain-then-throw design means the response arrives cleanly.
    const h = await start({ owned: new Set(['s1']), submitPrompt: () => {} });
    const oversized = Buffer.alloc(1_000_001, 0x61);
    const res = await fetch(api(h, '/api/sessions/s1/prompt'), {
      method: 'POST',
      headers: {
        ...authed(h),
        'content-type': 'application/octet-stream',
        origin: `http://127.0.0.1:${h.port}`,
      },
      body: oversized,
    });
    // If the socket were reset the fetch itself would throw; reaching here proves it did not.
    expect(res.status).toBe(413);
    const text = await res.text();
    expect(text).toBeTruthy();
  });
});

// Far past the drain cap: reaching this means the server never cut the upload off.
const GIVE_UP_BYTES = 64_000_000;

/** POST an endless chunked body to `path` until the server cuts it off (or GIVE_UP_BYTES). */
function uploadUntilCutOff(h: WebServerHandle, path: string): Promise<{ sent: number; endedBy: string }> {
  const chunk = Buffer.alloc(1_000_000, 0x61);
  return new Promise((resolve) => {
    let sent = 0;
    let done = false;
    const finish = (endedBy: string): void => {
      if (done) return;
      done = true;
      req.destroy();
      resolve({ sent, endedBy });
    };
    const req = httpRequest({
      host: '127.0.0.1', port: h.port, path, method: 'POST',
      headers: { ...authed(h), origin: `http://127.0.0.1:${h.port}`, 'transfer-encoding': 'chunked' },
    });
    req.on('error', () => finish('socket-error'));
    req.on('close', () => finish('socket-close'));
    const pump = (): void => {
      while (!done) {
        if (sent >= GIVE_UP_BYTES) return finish('never-cut-off');
        sent += chunk.byteLength;
        if (!req.write(chunk)) { req.once('drain', pump); return; }
      }
    };
    pump();
  });
}

describe('oversized body drain is bounded', () => {
  it('cuts off an endless upload instead of reading it forever, and keeps serving', async () => {
    const h = await start({ owned: new Set(['s1']), submitPrompt: () => {} });
    const outcome = await uploadUntilCutOff(h, '/api/sessions/s1/prompt');

    expect(outcome.endedBy).not.toBe('never-cut-off');
    expect(outcome.sent).toBeLessThan(GIVE_UP_BYTES);

    // The raw socket is destroyed by the server before a response is written,
    // so there is no response status to assert here. The server must keep
    // serving subsequent requests after the drain.
    const health = await fetch(api(h, '/health'));
    expect(health.status).toBe(200);
  });

  it('stops dispatch after the cut-off: POST /api/sessions creates no session', async () => {
    const create = vi.fn(async () => ({ id: 's1', cwd: '/tmp', model: 'm', createdAt: 'n' }));
    const owner = { owned: new Set<string>(), create, submitPrompt: () => {} } as Partial<SessionOwner> as SessionOwner;
    const h = await start({ owner });

    const outcome = await uploadUntilCutOff(h, '/api/sessions');
    expect(outcome.endedBy).not.toBe('never-cut-off');

    // Control: an absent body legitimately creates a session with defaults, so
    // the spy is wired. This later request also gives a wrongly continued
    // dispatch time to surface: it would be a second call.
    const res = await fetch(api(h, '/api/sessions'), {
      method: 'POST',
      headers: { ...authed(h), origin: `http://127.0.0.1:${h.port}` },
    });
    expect(res.ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Unexpected throw → generic 500 (no internal details reflected)
// ---------------------------------------------------------------------------

describe('unexpected throw → generic 500', () => {
  it('returns 500 internal with a generic message when a route throws unexpectedly', async () => {
    // submitPrompt throwing propagates through handlePrompt → dispatch catch
    const h = await start({
      owned: new Set(['s1']),
      submitPrompt: () => { throw new Error('internal secret path /home/user/.afk/key'); },
    });
    const res = await fetch(api(h, '/api/sessions/s1/prompt'), {
      method: 'POST',
      headers: { ...authed(h), 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(500);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe('internal');
    // Internal path must NOT appear in the response
    expect(body.message).not.toContain('/home/user');
    expect(body.message).not.toContain('internal secret path');
    expect(body.message).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// HttpError thrown by a route helper → maps to its status
// ---------------------------------------------------------------------------

describe('HttpError propagation through dispatch', () => {
  it('a thrown HttpError reaches the client with its status and envelope', async () => {
    // We can test this via the oversized body path, which throws HttpError(413).
    const h = await start({ owned: new Set(['s1']), submitPrompt: () => {} });
    const oversized = Buffer.alloc(1_000_001, 0x61);
    const res = await fetch(api(h, '/api/sessions/s1/prompt'), {
      method: 'POST',
      headers: {
        ...authed(h),
        origin: `http://127.0.0.1:${h.port}`,
      },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe('payload_too_large');
    expect(body.message).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// choices errors all carry message
// ---------------------------------------------------------------------------

describe('choices errors carry message', () => {
  it('session_not_owned has a message', async () => {
    const h = await start({ owned: new Set(['mine']) });
    const res = await fetch(api(h, '/api/sessions/theirs/choices/c1'), {
      method: 'POST',
      headers: { ...authed(h), 'content-type': 'application/json', origin: `http://127.0.0.1:${h.port}` },
      body: JSON.stringify({ value: 'x' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe('session_not_owned');
    expect(typeof body.message).toBe('string');
    expect(body.message.length).toBeGreaterThan(0);
  });

  it('choices_not_supported has a message (no choice broker wired)', () => {
    // startWebServer always creates a ChoiceBroker, so the 501 branch is
    // unreachable via the HTTP stack. Call handleChoiceAnswer directly with
    // choiceBroker: undefined to exercise that branch in isolation.
    const owned = new Set<string>(['s1']);
    const responses: Array<{ status: number; body: unknown }> = [];
    const fakeRes = {
      writeHead: (status: number, _headers?: unknown) => { responses.push({ status, body: null }); },
      setHeader: () => {},
      end: (data: string) => { const last = responses.at(-1); if (last) last.body = JSON.parse(data); },
    } as unknown as ServerResponse;
    handleChoiceAnswer(
      { owned, choiceBroker: undefined, submitPrompt: () => {} } as unknown as RouteContext,
      fakeRes,
      's1',
      'c1',
      { value: 'x' },
    );
    expect(responses[0]?.status).toBe(501);
    const body = responses[0]?.body as { error: string; message: string };
    expect(body.error).toBe('choices_not_supported');
    expect(typeof body.message).toBe('string');
    expect(body.message.length).toBeGreaterThan(0);
  });

  it('bad_request (malformed body) has a message', async () => {
    // Use an owner so the choice broker is present, then send wrong body shape
    const owned = new Set<string>(['s1']);
    const h = await start({ owner: { owned, create: async () => ({ id: 's1', cwd: '/tmp', model: 'm', createdAt: 'n' }), submitPrompt: () => {} } as Partial<SessionOwner> as SessionOwner });
    const res = await fetch(api(h, '/api/sessions/s1/choices/c1'), {
      method: 'POST',
      headers: { ...authed(h), 'content-type': 'application/json', origin: `http://127.0.0.1:${h.port}` },
      body: JSON.stringify({ notvalue: 'x' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe('bad_request');
    expect(typeof body.message).toBe('string');
    expect(body.message.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 429 carries Retry-After header and retryAfterMs body field
// ---------------------------------------------------------------------------

describe('429 auth rate limit carries Retry-After', () => {
  it('exhausting the auth rate limit returns Retry-After header and retryAfterMs', async () => {
    const h = await start();
    // Exhaust the 10-request window
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`http://127.0.0.1:${h.port}/auth/login`, { method: 'POST', body: '{}' });
      await r.arrayBuffer();
    }
    // 11th request should be 429
    const res = await fetch(`http://127.0.0.1:${h.port}/auth/login`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(429);

    const retryAfter = res.headers.get('retry-after');
    expect(retryAfter).toBeTruthy();
    expect(Number(retryAfter)).toBeGreaterThan(0);

    const body = await res.json() as { error: string; message: string; retryAfterMs?: number };
    expect(body.error).toBe('rate_limited');
    expect(typeof body.message).toBe('string');
    expect(body.message.length).toBeGreaterThan(0);
    expect(typeof body.retryAfterMs).toBe('number');
    expect(body.retryAfterMs).toBeGreaterThan(0);

    // Retry-After in seconds should be max(1, ceil(retryAfterMs / 1000))
    expect(Number(retryAfter)).toBe(Math.max(1, Math.ceil((body.retryAfterMs ?? 0) / 1000)));
  });
});
