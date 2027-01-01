/**
 * The stream must send a body byte at once. Firefox does not resolve `fetch()`
 * on headers alone, so a quiet new session stayed "Connecting" until the first
 * 15 s heartbeat.
 */
import { request } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { useTmpAfkHome } from '../agent/journal/__test-utils__/helpers.js';
import { parseSseChunk } from './sse-protocol.js';
import { startWebServer, type WebServerHandle } from './server.js';

useTmpAfkHome();
let handle: WebServerHandle | undefined;
afterEach(async () => { await handle?.stop(); handle = undefined; });

it('writes a comment before any record exists, and the client parser ignores it', async () => {
  handle = await startWebServer({ port: 0 });
  const { port, token } = handle;
  const first = await new Promise<string>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/sessions/quiet-session/stream', headers: { authorization: `Bearer ${token}` } }, (res) => {
      res.once('data', (chunk: Buffer) => { resolve(chunk.toString('utf8')); req.destroy(); });
    });
    req.on('error', reject);
    req.end();
  });
  expect(first.startsWith(':')).toBe(true);
  expect(parseSseChunk(first)).toEqual({ events: [], remainder: '' });
}, 5_000);
