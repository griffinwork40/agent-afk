/**
 * Contract: a browser navigation that fails authentication gets an explanatory
 * HTML page; API and stream requests keep the JSON 401 envelope. Real
 * node:http server on an ephemeral port, as in server.test.ts.
 */

import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startWebServer, type WebServerHandle } from './server.js';

let handle: WebServerHandle | undefined;
afterEach(async () => {
  await handle?.stop();
  handle = undefined;
});

async function start(): Promise<WebServerHandle> {
  handle = await startWebServer({ port: 0, token: 'the-real-token-value' });
  return handle;
}
const url = (h: WebServerHandle, path: string): string => `http://127.0.0.1:${h.port}${path}`;
/** Raw GET: undici's fetch always overrides `sec-fetch-mode` with `cors`. */
function get(h: WebServerHandle, path: string, headers: Record<string, string>): Promise<{ status: number; type: string; csp: string; cookie: unknown; body: string }> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: h.port, path, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        type: String(res.headers['content-type'] ?? ''),
        csp: String(res.headers['content-security-policy'] ?? ''),
        cookie: res.headers['set-cookie'],
        body,
      }));
    }).on('error', reject).end();
  });
}
const NAV = { 'sec-fetch-mode': 'navigate', accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };

describe('auth failure by request type', () => {
  it('a navigation with a stale cookie (server restarted) gets the HTML help page', async () => {
    const h = await start();
    const res = await get(h, '/?session=abc', { ...NAV, cookie: 'afk_web_doc=from-old-run' });
    expect(res.status).toBe(401);
    expect(res.type).toMatch(/text\/html/);
    expect(res.csp).not.toMatch(/script-src|unsafe-inline/);
    expect(res.body).toMatch(/restarted/);
    expect(res.body).toMatch(/printed in its terminal/);
    expect(res.body).not.toContain(h.token);
    expect(res.cookie).toBeUndefined();
  });

  it('a navigation with a wrong query token gets the HTML page, no token in it', async () => {
    const h = await start();
    const res = await get(h, '/?token=wrong', NAV);
    expect(res.status).toBe(401);
    expect(res.type).toMatch(/text\/html/);
    expect(res.body).not.toContain(h.token);
  });

  it('falls back to the Accept header when fetch metadata is absent', async () => {
    const h = await start();
    const res = await get(h, '/', { accept: 'text/html' });
    expect(res.status).toBe(401);
    expect(res.type).toMatch(/text\/html/);
  });

  it('a non-navigation fetch of a static path keeps the plain-text 401', async () => {
    const h = await start();
    const res = await get(h, '/app.js', { 'sec-fetch-mode': 'no-cors', accept: 'text/html' });
    expect(res.status).toBe(401);
    expect(res.type).toMatch(/text\/plain/);
  });

  it('an API request with a missing or wrong token keeps the JSON envelope, even with navigation headers', async () => {
    const h = await start();
    for (const headers of [NAV, { ...NAV, authorization: 'Bearer wrong' }]) {
      const res = await get(h, '/api/sessions', headers);
      expect(res.status).toBe(401);
      expect(res.type).toMatch(/application\/json/);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'unauthorized' });
    }
  });

  it('a stream request with a wrong token keeps the JSON envelope', async () => {
    const h = await start();
    const res = await fetch(url(h, '/api/sessions/abc/stream'), { headers: { authorization: 'Bearer wrong', accept: 'text/event-stream' } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'unauthorized' });
  });
});
