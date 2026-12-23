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

import { describe, it, expect, afterEach } from 'vitest';
import { startWebServer, type WebServerHandle } from './server.js';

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

  it('does not rate-limit authenticated /api/* traffic', async () => {
    handle = await startWebServer({ port: 0, failedAuthWindow: 60_000, failedAuthMax: 5 });
    const h = handle;
    // Exhaust failed-auth budget first.
    await hitWithBadToken(h, 6);
    // Authenticated request must still succeed.
    const res = await fetch(url(h, '/api/sessions'), {
      headers: { authorization: `Bearer ${h.token}` },
    });
    expect(res.status).toBe(200);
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
