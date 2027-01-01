/**
 * Owns the global chat connection between `/global` view opens.
 *
 * Contract: this object is the only thing that closes the client. Views get a
 * handle whose `close()` does nothing; they detach by unsubscribing. Nothing
 * connects until a view calls `connect()` on that handle, because connecting
 * reveals presence to a public relay. Received text goes only to the bounded
 * `RetainedRoom` and the unread counter, never to model context or the
 * terminal. Reconnects use `ChatTransport`'s own back-off.
 *
 * @module global-chat/background-connection
 */

import type { ChatClient, ChatIdentity } from './client-types.js';
import { RetainedRoom } from './retained-room.js';
import { UnreadChatCounter } from './unread-counter.js';

export interface BackgroundConnectionFactory {
  /** Create a new, unconnected ChatClient. Called again only if the identity changes. */
  createClient: () => ChatClient;
}

interface Live {
  identity: ChatIdentity;
  client: ChatClient;
  room: RetainedRoom;
  counter: UnreadChatCounter;
  /** What views use: replays the room on subscribe and cannot close the client. */
  handle: ChatClient;
}

export class BackgroundChatConnection {
  readonly #factory: BackgroundConnectionFactory;
  readonly #listeners = new Set<(count: number) => void>();
  #live: Live | null = null;
  #muted: ReadonlySet<string> = new Set();
  #disposed = false;

  constructor(factory: BackgroundConnectionFactory) {
    this.#factory = factory;
  }

  /**
   * Called when the chat view opens. Returns the handle the view subscribes to
   * and connects. The unread count goes to zero and stays there until
   * `closeView()`, since the user is reading.
   *
   * The relay binds a name to a connection when it is made, so a changed
   * identity (after `/global name`) replaces the connection.
   */
  open(identity: ChatIdentity): { client: ChatClient; counter: UnreadChatCounter } {
    if (this.#disposed) throw new Error('BackgroundChatConnection has been disposed');
    const current = this.#live?.identity;
    if (current && (current.pubkey !== identity.pubkey || current.name !== identity.name)) this.#drop();
    const live = this.#live ??= this.#create(identity);
    live.counter.reset();
    live.counter.pause();
    return { client: live.handle, counter: live.counter };
  }

  /**
   * Called when the chat view closes. The connection stays up and messages
   * count as unread again, except those from `muted` public keys.
   * No-op before the first `open()` or after `dispose()`.
   */
  closeView(muted: ReadonlySet<string> = new Set()): void {
    this.#muted = muted;
    this.#live?.counter.resume();
  }

  /** Subscribe to unread count changes. Returns an unsubscribe function. */
  subscribeUnread(listener: (count: number) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Current unread count (0 before first open or after dispose). */
  get unreadCount(): number {
    return this.#live?.counter.count ?? 0;
  }

  /** Permanently close the connection and forget the room. Idempotent. */
  dispose(): void {
    this.#disposed = true;
    this.#drop();
    this.#listeners.clear();
  }

  #create(identity: ChatIdentity): Live {
    const client = this.#factory.createClient();
    const room = new RetainedRoom(client);
    const counter = new UnreadChatCounter(client, {
      counts: (m) => m.pubkey !== identity.pubkey && !this.#muted.has(m.pubkey),
      onChange: (count) => {
        for (const listener of this.#listeners) {
          try { listener(count); } catch { /* a listener must not break the others */ }
        }
      },
    });
    const handle: ChatClient = {
      // A handle that outlives its connection must not dial again.
      connect: async () => { if (this.#live?.client === client) await client.connect(); },
      post: (text) => client.post(text),
      report: (id) => client.report(id),
      admin: (op, arg) => client.admin(op, arg),
      close: () => { /* not the view's to close; see the module contract */ },
      subscribe: (events) => { room.replay(events); return client.subscribe(events); },
    };
    return { identity: { ...identity }, client, room, counter, handle };
  }

  #drop(): void {
    const live = this.#live;
    this.#live = null;
    if (!live) return;
    live.counter.reset(); // tell listeners the count is gone
    live.counter.dispose();
    live.room.dispose();
    try { live.client.close(); } catch { /* best effort */ }
  }
}
