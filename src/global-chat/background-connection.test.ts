import { describe, it, expect, vi } from 'vitest';
import { BackgroundChatConnection } from './background-connection.js';
import { MAX_RETAINED_MESSAGES } from './retained-room.js';
import type { ChatClient, ChatClientEvents, ChatIdentity, ChatWelcome } from './client-types.js';

const ME: ChatIdentity = { pubkey: 'c'.repeat(64), tag: 'abcd', name: 'me' };

function makeClient(): { client: ChatClient; emit: <K extends keyof ChatClientEvents>(k: K, arg: Parameters<ChatClientEvents[K]>[0]) => void } {
  const subs: Array<Partial<ChatClientEvents>> = [];
  const client: ChatClient = {
    connect: vi.fn().mockResolvedValue(undefined),
    post: vi.fn(),
    report: vi.fn(),
    admin: vi.fn(),
    close: vi.fn(),
    subscribe(events) {
      subs.push(events);
      return () => { const i = subs.indexOf(events); if (i !== -1) subs.splice(i, 1); };
    },
  };
  function emit<K extends keyof ChatClientEvents>(k: K, arg: Parameters<ChatClientEvents[K]>[0]): void {
    for (const s of subs) (s[k] as ((a: typeof arg) => void) | undefined)?.(arg);
  }
  return { client, emit };
}

function msg(id = '0') {
  return { id: id.padStart(32, '0'), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) };
}

describe('BackgroundChatConnection', () => {
  it('does not connect before open() is called', () => {
    const { client } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    expect(client.connect).not.toHaveBeenCalled();
    conn.dispose();
  });

  it('open() returns a handle that connects when asked but never closes the client', async () => {
    const { client } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    const { client: handle } = conn.open(ME);
    expect(client.connect).not.toHaveBeenCalled();
    await handle.connect();
    expect(client.connect).toHaveBeenCalledOnce();
    handle.close();
    expect(client.close).not.toHaveBeenCalled();
    conn.dispose();
    await handle.connect(); // a stale handle must not dial again
    expect(client.connect).toHaveBeenCalledOnce();
  });

  it('a new subscriber gets the room so far, capped, without deleted messages', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);
    emit('onStatus', 'open');
    emit('onWelcome', { online: 1, mode: 'open', backlog: [msg('a')], you: { ...ME, badge: 'maintainer' }, notice: 'hi' });
    conn.closeView();
    const extra = 5;
    for (let i = 0; i < MAX_RETAINED_MESSAGES + extra; i++) emit('onMessage', msg(String(i)));
    emit('onDeleted', msg(String(extra)).id);
    emit('onPresence', 9);
    emit('onMode', 'readonly');

    const onWelcome = vi.fn();
    const onStatus = vi.fn();
    conn.open(ME).client.subscribe({ onWelcome, onStatus });
    expect(onStatus).toHaveBeenCalledExactlyOnceWith('open');
    expect(onWelcome).toHaveBeenCalledOnce();
    const welcome = onWelcome.mock.calls[0]![0] as ChatWelcome;
    expect(welcome).toMatchObject({ online: 9, mode: 'readonly', notice: 'hi', you: { ...ME, badge: 'maintainer' } });
    expect(welcome.backlog).toHaveLength(MAX_RETAINED_MESSAGES - 1);
    expect(welcome.backlog[0]!.id).toBe(msg(String(extra + 1)).id);
    conn.dispose();
  });

  it('a changed name replaces the connection', () => {
    const made = [makeClient(), makeClient()];
    let next = 0;
    const conn = new BackgroundChatConnection({ createClient: () => made[next++]!.client });
    conn.open(ME);
    conn.closeView();
    made[0]!.emit('onMessage', msg('1'));
    const counts: number[] = [];
    conn.subscribeUnread((n) => counts.push(n));
    conn.open({ ...ME, name: 'renamed' });
    expect(made[0]!.client.close).toHaveBeenCalledOnce();
    conn.closeView();
    made[1]!.emit('onMessage', msg('2'));
    expect(counts).toEqual([0, 1]);
    expect(made[1]!.client.close).not.toHaveBeenCalled();
    conn.dispose();
  });

  it('own, muted, and deleted messages are not unread', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);
    conn.closeView(new Set(['b'.repeat(64)]));
    emit('onMessage', msg('1'));
    emit('onMessage', { ...msg('2'), pubkey: ME.pubkey });
    emit('onMessage', { ...msg('3'), pubkey: 'b'.repeat(64) });
    expect(conn.unreadCount).toBe(1);
    emit('onDeleted', msg('1').id);
    expect(conn.unreadCount).toBe(0);
    conn.dispose();
  });

  it('open() reuses the same client on the second call', () => {
    const { client } = makeClient();
    const factory = vi.fn(() => client);
    const conn = new BackgroundChatConnection({ createClient: factory });
    conn.open(ME);
    conn.open(ME);
    expect(factory).toHaveBeenCalledOnce();
    conn.dispose();
  });

  it('messages received after closeView() are counted as unread', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);        // pauses counter
    conn.closeView();     // resumes counter
    emit('onMessage', msg('1'));
    emit('onMessage', msg('2'));
    expect(conn.unreadCount).toBe(2);
    conn.dispose();
  });

  it('messages received while the view is open are not counted', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);        // pauses counter
    emit('onMessage', msg('1'));
    expect(conn.unreadCount).toBe(0);
    conn.dispose();
  });

  it('open() resets the unread counter each time the view opens', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);
    conn.closeView();
    emit('onMessage', msg('1'));
    expect(conn.unreadCount).toBe(1);
    // Second open resets to zero.
    conn.open(ME);
    expect(conn.unreadCount).toBe(0);
    conn.dispose();
  });

  it('subscribeUnread notifies on count changes after closeView()', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);
    const listener = vi.fn();
    conn.subscribeUnread(listener);
    conn.closeView();
    emit('onMessage', msg('1'));
    expect(listener).toHaveBeenCalledWith(1);
    conn.dispose();
  });

  it('subscribeUnread before open() does not throw on unsubscribe', () => {
    const { client } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    const unsub = conn.subscribeUnread(vi.fn());
    expect(() => unsub()).not.toThrow();
    conn.dispose();
  });

  it('dispose() closes the client and counter; subsequent messages are ignored', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);
    conn.closeView();
    conn.dispose();
    expect(client.close).toHaveBeenCalledOnce();
    emit('onMessage', msg('1'));
    expect(conn.unreadCount).toBe(0);
  });

  it('dispose() is idempotent', () => {
    const { client } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);
    conn.dispose();
    conn.dispose();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('open() after dispose() throws', () => {
    const { client } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.dispose();
    expect(() => conn.open(ME)).toThrow('disposed');
  });

  it('closeView() before open() is a no-op', () => {
    const { client } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    expect(() => conn.closeView()).not.toThrow();
    expect(client.connect).not.toHaveBeenCalled();
    conn.dispose();
  });

  it('backlog messages on welcome are counted when view is closed', () => {
    const { client, emit } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    conn.open(ME);
    conn.closeView();
    emit('onWelcome', {
      online: 1, mode: 'open' as const,
      backlog: [msg('1'), msg('2'), msg('3')],
      you: { pubkey: 'b'.repeat(64), tag: 'bbbb', name: 'me' },
    });
    expect(conn.unreadCount).toBe(3);
    conn.dispose();
  });
});
