/**
 * In-process signal for "this session is waiting on a human prompt".
 *
 * The elicitation router already writes `blockedSince` to the presence file
 * around every human-facing prompt; it also calls {@link emitBlocked} so an
 * in-process observer (the REPL attach server) can flip its `blocked` state
 * without polling the file. Listeners must filter by session id: one process
 * can host several top-level sessions (Telegram).
 *
 * Never throws: a misbehaving listener must not affect the elicitation path.
 *
 * @module agent/attach/blocked-signal
 */

export type BlockedListener = (sessionId: string, blocked: boolean) => void;

const listeners = new Set<BlockedListener>();

/** Subscribe; returns the unsubscribe function. */
export function onBlockedChange(listener: BlockedListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Notify every listener. Best-effort; listener errors are swallowed. */
export function emitBlocked(sessionId: string, blocked: boolean): void {
  for (const listener of listeners) {
    try { listener(sessionId, blocked); } catch { /* best-effort */ }
  }
}
