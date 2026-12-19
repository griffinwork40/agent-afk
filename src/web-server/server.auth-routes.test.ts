/**
 * Contract: the login rate limiter guards /auth/* only. These tests run a REAL
 * node:http server on an ephemeral port (the server.test.ts pattern) because
 * the regression lived in the wiring between server.ts and this dispatcher:
 * every /api/* request was charged against the 10-per-minute login budget, so
 * the dashboard got 429s after ten API calls.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { startWebServer, type WebServerHandle } from './server.js';

let handle: WebServerHandle | undefined;

afterEach(async () => {
  await handle?.stop();
  handle = undefined;
});

async function start(): Promise<WebServerHandle> {
  handle = await startWebServer({ port: 0 });
  return handle;
}

const url = (h: WebServerHandle, path: string): string => `http://127.0.0.1:${h.port}${path}`;

async function statuses(count: number, request: () => Promise<Response>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const res = await request();
    await res.arrayBuffer();
    out.push(res.status);
  }
  return out;
}

describe('auth rate limiter scope', () => {
  it('does not rate-limit authenticated /api/* traffic', async () => {
    const h = await start();
    const got = await statuses(30, () =>
      fetch(url(h, '/api/sessions'), { headers: { authorization: `Bearer ${h.token}` } }));
    expect(got.filter((s) => s === 429)).toEqual([]);
    expect(new Set(got)).toEqual(new Set([200]));
  });

  it('still rate-limits /auth/*, and exhausting that budget leaves /api/* usable', async () => {
    const h = await start();
    const got = await statuses(15, () => fetch(url(h, '/auth/login'), { method: 'POST', body: '{}' }));
    expect(got.slice(0, 10)).not.toContain(429);
    expect(got.slice(10)).toEqual([429, 429, 429, 429, 429]);

    const api = await fetch(url(h, '/api/sessions'), { headers: { authorization: `Bearer ${h.token}` } });
    expect(api.status).toBe(200);
  });

  it('answers an unknown /auth/* path with 404, not a fall-through to the bearer check', async () => {
    const h = await start();
    const res = await fetch(url(h, '/auth/nope'));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('not_found');
  });
});
