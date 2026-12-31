import { describe, it, expect, vi } from 'vitest';
import { BackgroundChatConnection } from './background-connection.js';
import type { ChatClient, ChatClientEvents, ChatIdentity } from './client-types.js';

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

  it('open() creates the client, calls connect(), and returns it', () => {
    const { client } = makeClient();
    const conn = new BackgroundChatConnection({ createClient: () => client });
    const { client: c } = conn.open(ME);
    expect(c).toBe(client);
    expect(client.connect).toHaveBeenCalledOnce();
    conn.dispose();
  });

  it('open() reuses the same client on the second call', () => {
    const { client } = makeClient();
    const factory = vi.fn(() => client);
    const conn = new BackgroundChatConnection({ createClient: factory });
    conn.open(ME);
    conn.open(ME);
    expect(factory).toHaveBeenCalledOnce();
    expect(client.connect).toHaveBeenCalledOnce();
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

  it('subscribeUnread before open() returns a no-op unsubscribe', () => {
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
