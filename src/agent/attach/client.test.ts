import { afterEach, describe, expect, it } from 'vitest';
import { AttachClient, AttachRejectedError } from './client.js';
import { startFakeAttachServer, type FakeAttachServer } from '../../__test-utils__/fake-attach-server.js';
import { waitFor } from '../../__test-utils__/wait-for.js';
import type { OutputEvent } from '../types/session-types.js';

let server: FakeAttachServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('AttachClient', () => {
  it('says hello and resolves with the welcome (including the in-flight turn)', async () => {
    server = await startFakeAttachServer('s1');
    server.welcome = {
      t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: ['next'] },
      turn: { seq: 3, events: [{ type: 'chunk', chunk: { type: 'content', content: 'hi' } }] },
    };
    const client = new AttachClient({ socketPath: server.socketPath, token: server.token });
    const welcome = await client.connect();
    expect(server.received[0]).toMatchObject({ t: 'hello', v: 2, token: server.token });
    expect(welcome.turn?.seq).toBe(3);
    expect(client.state).toEqual({ turnState: 'busy', queued: ['next'] });
    client.close();
  });

  it('streams turn events (errors rebuilt) and state', async () => {
    server = await startFakeAttachServer('s1');
    const events: OutputEvent[] = [];
    const states: string[] = [];
    const client = new AttachClient({
      socketPath: server.socketPath, token: server.token,
      handlers: { onEvent: (_seq, e) => events.push(e), onState: (s) => states.push(s.turnState) },
    });
    await client.connect();
    server.broadcast({ t: 'turn_begin', seq: 1 });
    server.broadcast({ t: 'event', seq: 1, event: { type: 'error', error: { name: 'Boom', message: 'bad' } } });
    server.broadcast({ t: 'state', state: { turnState: 'blocked', queued: [] } });
    await waitFor(() => expect(states).toEqual(['blocked']));
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.type === 'error' && events[0].error).toBeInstanceOf(Error);
    client.close();
  });

  it('send resolves with ack.queued; a rejected ack throws', async () => {
    server = await startFakeAttachServer('s1');
    server.onSend = (msg) => (msg.text === 'no' ? { ok: false, error: 'nope' } : { ok: true, queued: true });
    const client = new AttachClient({ socketPath: server.socketPath, token: server.token });
    await client.connect();
    await expect(client.send('/compact')).resolves.toEqual({ queued: true });
    await expect(client.send('no')).rejects.toThrow('nope');
    await expect(client.send('no')).rejects.toBeInstanceOf(AttachRejectedError);
    await expect(client.interrupt()).resolves.toBeUndefined();
    expect(server.received.map((m) => m.t)).toEqual(['hello', 'send', 'send', 'send', 'interrupt']);
    client.close();
  });

  it('bye closes the connection and fires onClose once', async () => {
    server = await startFakeAttachServer('s1');
    let closes = 0;
    let bye = '';
    const client = new AttachClient({
      socketPath: server.socketPath, token: server.token,
      handlers: { onBye: (r) => { bye = r; }, onClose: () => { closes += 1; } },
    });
    await client.connect();
    server.broadcast({ t: 'bye', reason: 'exit' });
    await waitFor(() => expect(closes).toBe(1));
    expect(bye).toBe('exit');
    expect(client.isOpen).toBe(false);
    await expect(client.send('x')).rejects.toThrow('not connected');
  });

  it('connect rejects when nothing listens', async () => {
    server = await startFakeAttachServer('s1');
    const path = server.socketPath;
    await server.close();
    server = undefined;
    await expect(new AttachClient({ socketPath: path, token: 'x' }).connect()).rejects.toBeTruthy();
  });

  it('connect rejects when the server refuses the token', async () => {
    server = await startFakeAttachServer('s1');
    const client = new AttachClient({ socketPath: server.socketPath, token: 'wrong' });
    await expect(client.connect()).rejects.toThrow(/closed before welcome/);
    expect(client.isOpen).toBe(false);
  });
});
