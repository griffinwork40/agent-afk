/**
 * Per-IP failed-auth rate limiter tests (fix #5924, item 1).
 *
 * Verifies that repeated failed bearer/JWT attempts on /api/* return 429 once
 * the threshold is exceeded, while successful auth and /auth/* traffic are
 * unaffected. The limiter is shared between HTTP (/api/*) and WS (/ws) so
 * split-transport brute-force counts against a single budget.
 *
 * Uses a real node:http server on an ephemeral port (the server.test.ts
 * pattern) so the full wiring — FailedAuthLimiter → dispatch → response — is
 * exercised end-to-end.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { startWebServer, type WebServerHandle } from './server.js';
import { FailedAuthLimiter } from './rate-limit.js';

let handle: WebServerHandle | undefined;

afterEach(async () => {
  await handle?.stop();
  handle = undefined;
});

const url = (h: WebServerHandle, path: string): string => `http://127.0.0.1:${h.port}${path}`;

async function hitWithBadToken(h: WebServerHandle, count: number): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < count; i++) {
    const res = await fetch(url(h, '/api/sessions'), {
      headers: { authorization: 'Bearer wrong-token' },
    });
    await res.arrayBuffer();
    statuses.push(res.status);
  }
  return statuses;
}

describe('failed-auth rate limiter on /api/*', () => {
  it('returns 401 for the first N failed attempts then 429', async () => {
    // Use a small window/threshold so the test runs fast.
    handle = await startWebServer({ port: 0, failedAuthWindow: 60_000, failedAuthMax: 5 });
    const statuses = await hitWithBadToken(handle, 8);
    // First 5 are within threshold → 401.
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    // After threshold → 429.
    expect(statuses.slice(5)).toEqual([429, 429, 429]);
  });

  it('does not count authenticated /api/* traffic against the budget', async () => {
    handle = await startWebServer({ port: 0, failedAuthWindow: 60_000, failedAuthMax: 5 });
    const h = handle;
    for (let i = 0; i < 10; i++) {
      const ok = await fetch(url(h, '/api/sessions'), { headers: { authorization: `Bearer ${h.token}` } });
      await ok.arrayBuffer();
      expect(ok.status).toBe(200);
    }
    // Budget is untouched: the next 5 failures are still plain 401s.
    expect(await hitWithBadToken(h, 5)).toEqual([401, 401, 401, 401, 401]);
  });

  it('rejects a correct token with 429 once the budget is spent (no 429-vs-200 oracle)', async () => {
    handle = await startWebServer({ port: 0, failedAuthWindow: 60_000, failedAuthMax: 5 });
    const h = handle;
    await hitWithBadToken(h, 5); // exactly exhaust
    const res = await fetch(url(h, '/api/sessions'), {
      headers: { authorization: `Bearer ${h.token}` },
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).not.toBeNull();
  });

  it('429 response includes Retry-After header', async () => {
    handle = await startWebServer({ port: 0, failedAuthWindow: 60_000, failedAuthMax: 3 });
    await hitWithBadToken(handle, 3); // exhaust
    const res = await fetch(url(handle, '/api/sessions'), {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get('retry-after');
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  it('429 carries the error envelope, and Retry-After is 1 (not 0) at the window boundary', async () => {
    const spy = vi.spyOn(FailedAuthLimiter.prototype, 'retryAfterMs').mockReturnValue(0);
    try {
      handle = await startWebServer({ port: 0, failedAuthWindow: 60_000, failedAuthMax: 1 });
      await hitWithBadToken(handle, 1); // exhaust
      const res = await fetch(url(handle, '/api/sessions'), {
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(await res.json()).toEqual({ error: 'rate_limited', message: expect.any(String), retryAfterMs: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it('does not affect /auth/* traffic (separate login limiter)', async () => {
    handle = await startWebServer({ port: 0, failedAuthWindow: 60_000, failedAuthMax: 3 });
    // Exhaust the failed-auth budget on /api/*.
    await hitWithBadToken(handle, 4);
    // /auth/login is NOT an /api/* request — it goes through the login limiter,
    // not the failed-auth limiter.
    const res = await fetch(url(handle, '/auth/login'), { method: 'POST', body: '{}' });
    // Without JWT configured it's 404; it must NOT be 429 from the failed-auth limiter.
    expect(res.status).not.toBe(429);
  });
});
