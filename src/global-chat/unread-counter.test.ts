import { describe, it, expect, vi } from 'vitest';
import { UnreadChatCounter } from './unread-counter.js';
import type { ChatClient, ChatClientEvents } from './client-types.js';

/** Minimal fake ChatClient sufficient for the counter tests. */
function makeClient(): { client: ChatClient; emit: <K extends keyof ChatClientEvents>(k: K, arg: Parameters<ChatClientEvents[K]>[0]) => void } {
  const subs: Array<Partial<ChatClientEvents>> = [];
  const client: ChatClient = {
    connect: vi.fn(),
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

function welcome(backlogLen = 0) {
  return {
    online: 1, mode: 'open' as const,
    backlog: Array.from({ length: backlogLen }, (_, i) => ({
      id: i.toString(16).padStart(32, '0'), ts: 1,
      pubkey: 'a'.repeat(64), name: 'alice', text: `msg${i}`, sig: 'f'.repeat(128),
    })),
    you: { pubkey: 'b'.repeat(64), tag: 'bbbb', name: 'me' },
  };
}

describe('UnreadChatCounter', () => {
  it('starts at zero', () => {
    const { client } = makeClient();
    const counter = new UnreadChatCounter(client);
    expect(counter.count).toBe(0);
    counter.dispose();
  });

  it('increments on each onMessage while active', () => {
    const { client, emit } = makeClient();
    const counter = new UnreadChatCounter(client);
    emit('onMessage', { id: '0'.repeat(32), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) });
    emit('onMessage', { id: '1'.repeat(32), ts: 2, pubkey: 'a'.repeat(64), name: 'alice', text: 'hey', sig: 'f'.repeat(128) });
    expect(counter.count).toBe(2);
    counter.dispose();
  });

  it('adds the backlog length on welcome', () => {
    const { client, emit } = makeClient();
    const counter = new UnreadChatCounter(client);
    emit('onWelcome', welcome(5));
    expect(counter.count).toBe(5);
    counter.dispose();
  });

  it('ignores welcome with empty backlog', () => {
    const { client, emit } = makeClient();
    const counter = new UnreadChatCounter(client);
    emit('onWelcome', welcome(0));
    expect(counter.count).toBe(0);
    counter.dispose();
  });

  it('reset() clears the count to zero', () => {
    const { client, emit } = makeClient();
    const counter = new UnreadChatCounter(client);
    emit('onMessage', { id: '0'.repeat(32), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) });
    expect(counter.count).toBe(1);
    counter.reset();
    expect(counter.count).toBe(0);
    counter.dispose();
  });

  it('reset() is a no-op and does not notify when count is already zero', () => {
    const { client } = makeClient();
    const onChange = vi.fn();
    const counter = new UnreadChatCounter(client, { onChange });
    counter.reset();
    expect(onChange).not.toHaveBeenCalled();
    counter.dispose();
  });

  it('does not count messages while paused', () => {
    const { client, emit } = makeClient();
    const counter = new UnreadChatCounter(client);
    counter.pause();
    emit('onMessage', { id: '0'.repeat(32), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) });
    emit('onWelcome', welcome(3));
    expect(counter.count).toBe(0);
    counter.resume();
    emit('onMessage', { id: '1'.repeat(32), ts: 2, pubkey: 'a'.repeat(64), name: 'alice', text: 'hey', sig: 'f'.repeat(128) });
    expect(counter.count).toBe(1);
    counter.dispose();
  });

  it('a deleted unread message lowers the count once; other deletions do nothing', () => {
    const { client, emit } = makeClient();
    const counter = new UnreadChatCounter(client);
    const w = welcome(3);
    emit('onWelcome', w);
    emit('onDeleted', w.backlog[0]!.id);
    emit('onDeleted', w.backlog[0]!.id);
    emit('onDeleted', 'e'.repeat(32));
    expect(counter.count).toBe(2);
    counter.reset();
    emit('onDeleted', w.backlog[1]!.id);
    expect(counter.count).toBe(0);
    counter.dispose();
  });

  it('calls onChange on every count change', () => {
    const { client, emit } = makeClient();
    const onChange = vi.fn();
    const counter = new UnreadChatCounter(client, { onChange });
    emit('onMessage', { id: '0'.repeat(32), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) });
    expect(onChange).toHaveBeenCalledWith(1);
    counter.reset();
    expect(onChange).toHaveBeenCalledWith(0);
    expect(onChange).toHaveBeenCalledTimes(2);
    counter.dispose();
  });

  it('subscribe() / unsubscribe() works correctly', () => {
    const { client, emit } = makeClient();
    const counter = new UnreadChatCounter(client);
    const listener = vi.fn();
    const unsub = counter.subscribe(listener);
    emit('onMessage', { id: '0'.repeat(32), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) });
    expect(listener).toHaveBeenCalledWith(1);
    unsub();
    emit('onMessage', { id: '1'.repeat(32), ts: 2, pubkey: 'a'.repeat(64), name: 'alice', text: 'hey', sig: 'f'.repeat(128) });
    expect(listener).toHaveBeenCalledTimes(1);
    counter.dispose();
  });

  it('dispose() stops counting and removes all listeners', () => {
    const { client, emit } = makeClient();
    const onChange = vi.fn();
    const counter = new UnreadChatCounter(client, { onChange });
    counter.dispose();
    emit('onMessage', { id: '0'.repeat(32), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) });
    expect(counter.count).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a throwing listener does not break other listeners', () => {
    const { client, emit } = makeClient();
    const bad = vi.fn().mockImplementation(() => { throw new Error('boom'); });
    const good = vi.fn();
    const counter = new UnreadChatCounter(client);
    counter.subscribe(bad);
    counter.subscribe(good);
    emit('onMessage', { id: '0'.repeat(32), ts: 1, pubkey: 'a'.repeat(64), name: 'alice', text: 'hi', sig: 'f'.repeat(128) });
    expect(good).toHaveBeenCalledWith(1);
    counter.dispose();
  });
});
