import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachRefusal, wireLive } from './server.live.js';
import { startWebServer, type WebServerHandle } from './server.js';

let handle: WebServerHandle | undefined;
afterEach(async () => {
  await handle?.stop();
  handle = undefined;
  vi.unstubAllEnvs();
});

describe('attach gating', () => {
  it('attachRefusal: only an explicit, loopback, non-JWT request may attach', () => {
    expect(attachRefusal(undefined, '0.0.0.0', true)).toBeUndefined();
    expect(attachRefusal(false, '0.0.0.0', true)).toBeUndefined();
    expect(attachRefusal(true, '127.0.0.1', false)).toBeUndefined();
    expect(attachRefusal(true, 'localhost', false)).toBeUndefined();
    expect(attachRefusal(true, '0.0.0.0', false)).toMatch(/loopback/);
    expect(attachRefusal(true, '192.168.1.5', false)).toMatch(/loopback/);
    expect(attachRefusal(true, '127.0.0.1', true)).toMatch(/JWT/);
  });

  it('wireLive creates an attach manager only when asked', async () => {
    const off = wireLive(undefined);
    expect(off.attach).toBeUndefined();
    await off.stop();
    const on = wireLive(undefined, true);
    expect(on.attach).toBeDefined();
    await on.stop();
  });

  it('startWebServer refuses attach on a non-loopback bind (the afk serve shape)', async () => {
    await expect(startWebServer({ port: 0, host: '0.0.0.0', token: 'deliberate', tokenExplicit: true, attach: true })).rejects.toThrow(/loopback/);
  });

  it('startWebServer refuses attach while JWT auth is on', async () => {
    vi.stubEnv('AFK_JWT_SECRET', 'x'.repeat(48));
    await expect(startWebServer({ port: 0, attach: true })).rejects.toThrow(/JWT/);
  });

  it('without attach, a server never routes to terminal REPLs', async () => {
    handle = await startWebServer({ port: 0, host: '0.0.0.0', token: 'deliberate', tokenExplicit: true });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/term/prompt`, {
      method: 'POST',
      headers: { authorization: 'Bearer deliberate', 'content-type': 'application/json', origin: `http://127.0.0.1:${handle.port}` },
      body: JSON.stringify({ text: 'hi' }),
    });
    // Falls through to the owned-session route: not owned, so refused (never forwarded).
    expect(res.status).not.toBe(202);
  });
});
