import { afterEach, describe, expect, it } from 'vitest';
import { AttachManager } from './attach-manager.js';
import { LiveBroker } from './live-broker.js';
import type { LiveSsePayload } from './shared/live-wire.js';
import type { AttachStatePayload } from './shared/attach-wire.js';
import type { WireOutputEvent } from '../agent/attach/protocol.js';
import { startFakeAttachServer, tempAttachSocketPath, type FakeAttachServer } from '../__test-utils__/fake-attach-server.js';
import { waitFor } from '../__test-utils__/wait-for.js';

const text = (content: string): WireOutputEvent => ({ type: 'chunk', chunk: { type: 'content', content } });
const tool: WireOutputEvent = { type: 'chunk', chunk: { type: 'tool_use_detail', toolUseId: 't', toolName: 'bash', toolInput: '' } } as WireOutputEvent;

let server: FakeAttachServer | undefined;
let manager: AttachManager | undefined;
afterEach(async () => {
  manager?.stop();
  manager = undefined;
  await server?.close();
  server = undefined;
});

async function setup(presence: () => boolean = () => true): Promise<{ broker: LiveBroker; frames: LiveSsePayload[]; srv: FakeAttachServer; mgr: AttachManager }> {
  const srv = await startFakeAttachServer('s1');
  server = srv;
  const broker = new LiveBroker(0);
  const frames: LiveSsePayload[] = [];
  broker.subscribe('s1', (f) => frames.push(f));
  const mgr = new AttachManager(broker, {
    listPresence: async () => (presence() ? [{ sessionId: 's1', attachSocket: srv.socketPath, attachToken: srv.token }] : []),
    presenceTtlMs: 0,
    reconnectMs: 5,
  });
  manager = mgr;
  return { broker, frames, srv, mgr };
}

describe('AttachManager', () => {
  it('is a no-op for sessions without an attach socket', async () => {
    const { mgr } = await setup();
    await expect(mgr.ensure('other')).resolves.toBeUndefined();
    await expect(mgr.send('other', 'x')).rejects.toThrow('not reachable');
  });

  it('refuses a presence record whose attachSocket is outside the attach dir', async () => {
    const srv = await startFakeAttachServer('s1', tempAttachSocketPath());
    server = srv;
    const outside = process.platform === 'win32' ? '\\\\.\\pipe\\not-afk' : '/tmp/not-afk-attach.sock';
    const mgr = new AttachManager(new LiveBroker(0), {
      listPresence: async () => [
        { sessionId: 'evil', attachSocket: outside, attachToken: srv.token },
        { sessionId: 's1', attachSocket: srv.socketPath, attachToken: srv.token },
      ],
      presenceTtlMs: 0,
    });
    manager = mgr;
    await expect(mgr.resolve('evil')).resolves.toBeUndefined();
    await expect(mgr.ensure('evil')).resolves.toBeUndefined();
    await expect(mgr.resolve('s1')).resolves.toBe(srv.socketPath);
  });

  it('mid-turn join: replays silently, snapshots only the open segment, then streams with matching seg numbers', async () => {
    const { frames, srv, mgr, broker } = await setup();
    srv.welcome = { t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: [] },
      turn: { seq: 7, events: [text('AB'), tool, text('CD')] } };
    await mgr.ensure('s1');
    // seg 0 ('AB') is sealed, so it is a durable ledger record already: no live copy.
    expect(frames).toEqual([{ type: 'live_snapshot', turn: 1, seg: 1, part: 'text', text: 'CD' }]);
    expect(broker.snapshot('s1')).toEqual([{ type: 'live_snapshot', turn: 1, seg: 1, part: 'text', text: 'CD' }]);
    srv.broadcast({ t: 'event', seq: 7, event: text('E') });
    srv.broadcast({ t: 'turn_end', seq: 7, reason: 'done' });
    srv.broadcast({ t: 'turn_begin', seq: 8 });
    srv.broadcast({ t: 'event', seq: 8, event: text('next') });
    await waitFor(() => expect(frames.at(-1)).toEqual({ type: 'live_delta', turn: 2, seg: 0, part: 'text', offset: 0, text: 'next' }));
    expect(frames).toContainEqual({ type: 'live_delta', turn: 1, seg: 1, part: 'text', offset: 2, text: 'E' });
    expect(frames).toContainEqual({ type: 'live_end', turn: 1, reason: 'done' });
  });

  it('forwards send (with queued ack) and interrupt, and publishes state changes', async () => {
    const { srv, mgr } = await setup();
    srv.onSend = () => ({ ok: true, queued: true });
    const states: AttachStatePayload[] = [];
    mgr.subscribeState('s1', (s) => states.push(s));
    await expect(mgr.send('s1', '/compact')).resolves.toEqual({ queued: true });
    await mgr.interrupt('s1');
    srv.broadcast({ t: 'state', state: { turnState: 'busy', queued: ['/compact'] } });
    await waitFor(() => expect(states.at(-1)).toEqual({ type: 'attach_state', connected: true, turnState: 'busy', queued: ['/compact'] }));
    expect(srv.received.filter((m) => m.t !== 'hello')).toMatchObject([{ t: 'send', text: '/compact' }, { t: 'interrupt' }]);
  });

  it('reconnects while presence is alive and resumes the same turn under the same turn number', async () => {
    const { frames, srv, mgr } = await setup();
    srv.welcome = { t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: [] }, turn: { seq: 2, events: [text('A')] } };
    await mgr.ensure('s1');
    srv.welcome = { t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: [] }, turn: { seq: 2, events: [text('ABC')] } };
    srv.dropClients();
    await waitFor(() => expect(srv.connections).toBe(2));
    await waitFor(() => expect(frames.at(-1)).toEqual({ type: 'live_snapshot', turn: 1, seg: 0, part: 'text', text: 'ABC' }));
    expect(frames.some((f) => f.type === 'live_end')).toBe(false);
    expect(mgr.statePayload('s1').connected).toBe(true);
  });

  it('a reconnect that finds a different turn ends the old one and numbers the new one next', async () => {
    const { frames, srv, mgr } = await setup();
    srv.welcome = { t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: [] }, turn: { seq: 2, events: [text('A')] } };
    await mgr.ensure('s1');
    srv.welcome = { t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: [] }, turn: { seq: 3, events: [text('Z')] } };
    srv.dropClients();
    await waitFor(() => expect(frames.at(-1)).toEqual({ type: 'live_snapshot', turn: 2, seg: 0, part: 'text', text: 'Z' }));
    expect(frames).toContainEqual({ type: 'live_end', turn: 1, reason: 'done' });
  });

  it('bye (or vanished presence) stops reconnecting and ends an open draft as aborted', async () => {
    let alive = true;
    const { frames, srv, mgr } = await setup(() => alive);
    srv.welcome = { t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: [] }, turn: { seq: 1, events: [text('A')] } };
    await mgr.ensure('s1');
    alive = false;
    srv.broadcast({ t: 'bye', reason: 'exit' });
    await waitFor(() => expect(frames.at(-1)).toEqual({ type: 'live_end', turn: 1, reason: 'aborted' }));
    expect(srv.connections).toBe(1);
    expect(mgr.statePayload('s1')).toEqual({ type: 'attach_state', connected: false, turnState: 'idle', queued: [] });
  });

  it('a truncated welcome replay streams no drafts for that turn', async () => {
    const { frames, srv, mgr } = await setup();
    srv.welcome = { t: 'welcome', v: 1, sessionId: 's1', state: { turnState: 'busy', queued: [] }, turn: { seq: 4, events: [], truncated: true } };
    await mgr.ensure('s1');
    srv.broadcast({ t: 'event', seq: 4, event: text('late') });
    srv.broadcast({ t: 'turn_begin', seq: 5 });
    srv.broadcast({ t: 'event', seq: 5, event: text('ok') });
    await waitFor(() => expect(frames.at(-1)).toEqual({ type: 'live_delta', turn: 1, seg: 0, part: 'text', offset: 0, text: 'ok' }));
    expect(frames).toHaveLength(1);
  });

  it('stop closes connections and never reconnects', async () => {
    const { srv, mgr } = await setup();
    await mgr.ensure('s1');
    mgr.stop();
    await waitFor(() => expect(mgr.statePayload('s1').connected).toBe(false));
    await expect(mgr.ensure('s1')).resolves.toBeUndefined();
    expect(srv.connections).toBe(1);
  });
});
