import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachServer, type AttachServerHost } from './server.js';
import { TestAttachClient } from './server.test-helpers.js';
import type { AttachState } from './protocol.js';

let dir: string;
let servers: AttachServer[];
let clients: TestAttachClient[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-att-'));
  servers = [];
  clients = [];
});
afterEach(async () => {
  for (const c of clients) c.close();
  for (const s of servers) await s.stop('test-end');
  fs.rmSync(dir, { recursive: true, force: true });
});

function sockPath(name = 's'): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\afk-att-test-${path.basename(dir)}-${name}` : path.join(dir, `${name}.sock`);
}

function fakeHost(): AttachServerHost & { state: AttachState; sent: string[]; interrupts: number } {
  const h = {
    state: { turnState: 'idle', queued: [] } as AttachState,
    sent: [] as string[],
    interrupts: 0,
    getState: () => h.state,
    send(text: string) {
      h.sent.push(text);
      if (h.state.turnState === 'idle') return { queued: false };
      h.state = { ...h.state, queued: [...h.state.queued, text] };
      return { queued: true };
    },
    interrupt() { h.interrupts++; },
  };
  return h;
}

async function startServer(host: AttachServerHost, opts: { maxTurnEvents?: number; maxClientBacklogBytes?: number; helloTimeoutMs?: number } = {}, name = 's', sessionId = 'sess-1') {
  const server = new AttachServer({ socketPath: sockPath(name), sessionId, host, ...opts });
  servers.push(server);
  expect(await server.start()).toBe(true);
  return server;
}

async function connect(server: AttachServer): Promise<TestAttachClient> {
  const c = await TestAttachClient.connect(server.socketPath, server.token);
  clients.push(c);
  await c.next('welcome');
  return c;
}

describe('AttachServer', () => {
  it('welcomes with session id + idle state and no turn', async () => {
    const server = await startServer(fakeHost());
    const c = await TestAttachClient.connect(server.socketPath, server.token);
    clients.push(c);
    const w = await c.next('welcome');
    expect(w).toMatchObject({ v: 2, sessionId: 'sess-1', state: { turnState: 'idle', queued: [] } });
    expect(w.turn).toBeUndefined();
  });

  it('replays the current turn to a client connecting mid-turn, then streams live', async () => {
    const host = fakeHost();
    const server = await startServer(host);
    host.state = { turnState: 'busy', queued: [] };
    const seq = server.beginTurn('hello');
    server.pushEvent({ type: 'chunk', content: 'a' } as never);
    server.pushEvent({ type: 'error', error: new Error('boom') });
    const c = await TestAttachClient.connect(server.socketPath, server.token);
    clients.push(c);
    const w = await c.next('welcome');
    expect(w.turn?.seq).toBe(seq);
    expect(w.turn?.events).toHaveLength(2);
    expect(w.turn?.events[1]).toEqual({ type: 'error', error: { name: 'Error', message: 'boom' } });
    expect(w.turn?.truncated).toBeUndefined();
    server.pushEvent({ type: 'chunk', content: 'b' } as never);
    expect((await c.next('event')).event).toEqual({ type: 'chunk', content: 'b' });
    host.state = { turnState: 'idle', queued: [] };
    server.endTurn('done');
    expect(await c.next('turn_end')).toEqual({ t: 'turn_end', seq, reason: 'done' });
  });

  it('marks the replay truncated when the per-turn cap is hit', async () => {
    const server = await startServer(fakeHost(), { maxTurnEvents: 2 });
    server.beginTurn();
    for (let i = 0; i < 5; i++) server.pushEvent({ type: 'chunk', content: String(i) } as never);
    const c = await TestAttachClient.connect(server.socketPath, server.token);
    clients.push(c);
    const w = await c.next('welcome');
    expect(w.turn?.events).toHaveLength(2);
    expect(w.turn?.truncated).toBe(true);
  });

  it('broadcasts turn_begin with text and state changes to all clients', async () => {
    const host = fakeHost();
    const server = await startServer(host);
    const [a, b] = [await connect(server), await connect(server)];
    host.state = { turnState: 'busy', queued: [] };
    server.beginTurn('do it');
    for (const c of [a, b]) {
      expect(await c.next('turn_begin')).toEqual({ t: 'turn_begin', seq: 1, text: 'do it' });
      expect((await c.next('state')).state.turnState).toBe('busy');
    }
  });

  it('send acks queued:false when idle and queued:true when busy', async () => {
    const host = fakeHost();
    const server = await startServer(host);
    const c = await connect(server);
    c.send({ t: 'send', id: '1', text: 'first' });
    expect(await c.next('ack')).toEqual({ t: 'ack', id: '1', ok: true, queued: false });
    host.state = { turnState: 'busy', queued: [] };
    c.send({ t: 'send', id: '2', text: 'second' });
    expect(await c.next('ack')).toEqual({ t: 'ack', id: '2', ok: true, queued: true });
    expect((await c.next('state')).state).toEqual({ turnState: 'busy', queued: ['second'] });
    expect(host.sent).toEqual(['first', 'second']);
  });

  it('rejects empty sends', async () => {
    const host = fakeHost();
    const server = await startServer(host);
    const c = await connect(server);
    c.send({ t: 'send', id: 'e', text: '   ' });
    expect(await c.next('ack')).toMatchObject({ id: 'e', ok: false });
    expect(host.sent).toEqual([]);
  });

  describe('authentication', () => {
    it('mints a fresh 64-hex token per server instance', async () => {
      const a = await startServer(fakeHost(), {}, 'a');
      const b = await startServer(fakeHost(), {}, 'b');
      expect(a.token).toMatch(/^[0-9a-f]{64}$/);
      expect(b.token).not.toBe(a.token);
    });

    it('accepts a hello with the matching token', async () => {
      const server = await startServer(fakeHost());
      const c = await connect(server);
      expect(c.received[0]?.t).toBe('welcome');
      expect(server.clientCount).toBe(1);
    });

    it('destroys a connection whose hello carries the wrong token, sending nothing', async () => {
      const host = fakeHost();
      const server = await startServer(host);
      const c = await TestAttachClient.connect(server.socketPath, 'f'.repeat(64));
      clients.push(c);
      await c.closed;
      expect(c.bytes).toBe(0);
      expect(server.clientCount).toBe(0);
    });

    it('destroys a connection whose hello has no token', async () => {
      const server = await startServer(fakeHost());
      const c = await TestAttachClient.connect(server.socketPath);
      clients.push(c);
      c.sock.write(`${JSON.stringify({ t: 'hello', v: 1, client: 'old' })}\n`);
      await c.closed;
      expect(c.bytes).toBe(0);
    });

    it('destroys a connection whose first message is a send, without executing it', async () => {
      const host = fakeHost();
      const server = await startServer(host);
      const c = await TestAttachClient.connect(server.socketPath);
      clients.push(c);
      c.send({ t: 'send', id: 'x', text: 'pwned' });
      c.send({ t: 'interrupt', id: 'y' });
      await c.closed;
      expect(host.sent).toEqual([]);
      expect(host.interrupts).toBe(0);
      expect(c.bytes).toBe(0);
    });

    it('destroys a connection that never says hello once the deadline passes', async () => {
      const server = await startServer(fakeHost(), { helloTimeoutMs: 50 });
      const c = await TestAttachClient.connect(server.socketPath);
      clients.push(c);
      await c.closed;
      expect(c.bytes).toBe(0);
      expect(server.clientCount).toBe(0);
    });

    it('an unauthenticated socket receives zero bytes while a turn streams and the server stops', async () => {
      const host = fakeHost();
      const server = await startServer(host, { helloTimeoutMs: 60_000 });
      const lurker = await TestAttachClient.connect(server.socketPath);
      clients.push(lurker);
      const authed = await connect(server);
      host.state = { turnState: 'busy', queued: ['q'] };
      server.beginTurn('secret prompt');
      server.pushEvent({ type: 'chunk', content: 'secret output' } as never);
      server.endTurn('done');
      expect((await authed.next('turn_end')).reason).toBe('done');
      // Round-trip on the authed client: every broadcast above is flushed.
      authed.send({ t: 'interrupt', id: 'sync' });
      await authed.next('ack');
      expect(server.clientCount).toBe(2);
      await server.stop('shutdown');
      expect((await authed.next('bye')).reason).toBe('shutdown');
      await lurker.closed;
      expect(lurker.bytes).toBe(0);
    });
  });

  it('interrupt calls the host and acks', async () => {
    const host = fakeHost();
    const server = await startServer(host);
    const c = await connect(server);
    c.send({ t: 'interrupt', id: 'i1' });
    expect(await c.next('ack')).toEqual({ t: 'ack', id: 'i1', ok: true });
    expect(host.interrupts).toBe(1);
  });

  it('stop sends bye, closes clients and unlinks the socket', async () => {
    const server = await startServer(fakeHost());
    const c = await connect(server);
    await server.stop('shutdown');
    expect(await c.next('bye')).toEqual({ t: 'bye', reason: 'shutdown' });
    await c.closed;
    if (process.platform !== 'win32') expect(fs.existsSync(server.socketPath)).toBe(false);
  });

  it('drops a client whose backlog exceeds the cap without blocking others', async () => {
    const server = await startServer(fakeHost(), { maxClientBacklogBytes: 256 * 1024 });
    const slow = await connect(server);
    slow.sock.pause(); // never reads: its kernel + user-space buffers fill
    const fast = await connect(server);
    server.beginTurn();
    const big = 'x'.repeat(8 * 1024);
    // The healthy client consumes each event before the next push.
    for (let i = 0; i < 2000 && server.clientCount > 1; i++) {
      server.pushEvent({ type: 'chunk', content: big } as never);
      await fast.next('event');
    }
    expect(server.clientCount).toBe(1);
    server.endTurn('done');
    expect((await fast.next('turn_end')).reason).toBe('done');
  });

  it('replaces a stale socket file but never steals a live one', async () => {
    const p = sockPath('stale');
    // A leftover from a crashed REPL (POSIX only: Windows pipes vanish with their owner).
    if (process.platform !== 'win32') fs.writeFileSync(p, '');
    const s1 = new AttachServer({ socketPath: p, sessionId: 'a', host: fakeHost() });
    servers.push(s1);
    expect(await s1.start()).toBe(true);
    const s2 = new AttachServer({ socketPath: p, sessionId: 'b', host: fakeHost() });
    servers.push(s2);
    expect(await s2.start()).toBe(false);
    const c = await connect(s1);
    expect(c.received[0]).toMatchObject({ t: 'welcome', sessionId: 'a' });
  });
});
