/**
 * Keeps the global chat connection alive between `/global` view opens.
 *
 * Lifecycle:
 *   1. `open(identity)` — called by the `/global` command on each view open.
 *      On the first call: creates the client, connects it, and wires the unread
 *      counter. On subsequent calls the existing client is reused. The counter
 *      is always reset to zero (the user is opening the view) and then paused
 *      (messages received while the view is open are not double-counted).
 *   2. `closeView()` — called when the view closes (Esc / Ctrl+C). The
 *      connection stays alive so messages received while the view is closed
 *      increment the unread counter.
 *   3. `dispose()` — called at session exit (registered with `registerCleanup`).
 *      Closes the connection and the counter. Never reopens after this.
 *
 * Constraints:
 *   - Never connects before `open()` is called: connecting reveals presence to
 *     a public relay, so we wait for the user's first explicit `/global` open.
 *   - Received text is delivered only to the `UnreadChatCounter`; it never
 *     enters model context and never writes to the terminal while the view is
 *     closed.
 *   - Reconnects are bounded by `ChatTransport`'s own exponential back-off
 *     (1 s → 30 s cap). No new retry logic is added here.
 *   - After `dispose()` the object is permanently inert.
 *
 * @module global-chat/background-connection
 */

import type { ChatClient, ChatIdentity } from './client-types.js';
import { UnreadChatCounter } from './unread-counter.js';

export interface BackgroundConnectionFactory {
  /** Create a new ChatClient. Called exactly once; subsequent opens reuse it. */
  createClient: () => ChatClient;
}

export class BackgroundChatConnection {
  readonly #factory: BackgroundConnectionFactory;
  #client: ChatClient | null = null;
  #counter: UnreadChatCounter | null = null;
  #disposed = false;

  constructor(factory: BackgroundConnectionFactory) {
    this.#factory = factory;
  }

  /**
   * Called by the `/global` command when the view opens.
   *
   * First call: creates the client, initiates the connection, and arms the
   * unread counter. Subsequent calls reuse the live client.
   *
   * Always resets the unread counter to zero (the user is about to read
   * messages) and pauses counting (messages received during the view session
   * are not counted — the user is reading them live).
   *
   * Returns the live `ChatClient` for the view to subscribe to.
   */
  open(_identity: ChatIdentity): { client: ChatClient; counter: UnreadChatCounter } {
    if (this.#disposed) throw new Error('BackgroundChatConnection has been disposed');
    if (!this.#client) {
      this.#client = this.#factory.createClient();
      this.#counter = new UnreadChatCounter(this.#client);
      this.#client.connect().catch(() => { /* transport retries; errors surface via onStatus */ });
    }
    // Reset before pausing: viewer is opening now, so the slate is clean.
    this.#counter!.reset();
    this.#counter!.pause();
    return { client: this.#client, counter: this.#counter! };
  }

  /**
   * Called when the chat view closes. Resumes the unread counter so messages
   * received while the view is closed are counted for the badge.
   * No-op before the first `open()` call or after `dispose()`.
   */
  closeView(): void {
    if (this.#disposed || !this.#counter) return;
    this.#counter.resume();
  }

  /**
   * Subscribe to unread count changes (e.g. for a REPL footer badge).
   * Returns an unsubscribe function. No-op before the first `open()` or after
   * `dispose()` — returns an empty unsubscribe in that case.
   */
  subscribeUnread(listener: (count: number) => void): () => void {
    if (this.#disposed || !this.#counter) return () => { /* not yet connected */ };
    return this.#counter.subscribe(listener);
  }

  /** Current unread count (0 before first open or after dispose). */
  get unreadCount(): number {
    return this.#counter?.count ?? 0;
  }

  /**
   * Permanently close the connection and counter. Called at session exit via
   * `registerCleanup`. Idempotent.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try { this.#counter?.dispose(); } catch { /* best effort */ }
    try { this.#client?.close(); } catch { /* best effort */ }
    this.#client = null;
    this.#counter = null;
  }
}
