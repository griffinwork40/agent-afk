/**
 * Tracks messages received while the global chat view is closed so callers
 * can display an unread count badge without opening the full view.
 *
 * Usage pattern:
 *   const counter = new UnreadChatCounter(client);
 *   // subscribe to change notifications:
 *   const unsub = counter.subscribe(count => showBadge(count));
 *   // reset when the view opens:
 *   counter.reset();
 *   // stop counting when done:
 *   counter.dispose();
 *
 * The counter is "paused" while the view is open (call `pause()` / `resume()`).
 * Messages received during a pause are not counted — the user is reading them.
 *
 * @module global-chat/unread-counter
 */

import type { ChatClient } from './client-types.js';

export interface UnreadCounterOptions {
  /** Called synchronously whenever the count changes (including resets to 0). */
  onChange?: (count: number) => void;
}

export class UnreadChatCounter {
  #count = 0;
  #paused = false;
  #listeners = new Set<(count: number) => void>();
  #unsubscribe: (() => void) | null = null;

  constructor(client: ChatClient, options: UnreadCounterOptions = {}) {
    if (options.onChange) this.#listeners.add(options.onChange);
    this.#unsubscribe = client.subscribe({
      onMessage: () => {
        if (this.#paused) return;
        this.#count++;
        this.#notify();
      },
      onWelcome: (w) => {
        if (this.#paused) return;
        // Backlog messages on reconnect: add the number of backlog entries.
        if (w.backlog.length > 0) {
          this.#count += w.backlog.length;
          this.#notify();
        }
      },
    });
  }

  /** Current unread count. */
  get count(): number { return this.#count; }

  /**
   * Reset the count to zero (call when the user opens the chat view).
   * Fires onChange(0) if listeners are registered.
   */
  reset(): void {
    if (this.#count === 0) return;
    this.#count = 0;
    this.#notify();
  }

  /**
   * Pause counting (call when the chat view is open — the user is reading).
   * Does not affect the current count.
   */
  pause(): void { this.#paused = true; }

  /**
   * Resume counting (call when the chat view is closed).
   * Does not affect the current count.
   */
  resume(): void { this.#paused = false; }

  /**
   * Subscribe to count changes. Returns an unsubscribe function.
   * The subscriber is called synchronously on each change.
   */
  subscribe(listener: (count: number) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Stop listening to the client. The counter becomes inert. */
  dispose(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#listeners.clear();
  }

  #notify(): void {
    const count = this.#count;
    for (const fn of this.#listeners) {
      try { fn(count); } catch { /* listeners must not break counter logic */ }
    }
  }
}
