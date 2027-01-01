/**
 * Delivery of the "OS sandbox unavailable" warning to the human.
 *
 * Read-only bash runs inside forked children, whose own `notice` events are not
 * shown to the person. This channel carries the warning from the bash handler to
 * the ROOT session, which shows it as an ordinary `notice` OutputEvent.
 *
 * // Contract: shown successfully once per root session, and never dropped silently:
 * //   1. A surface that can print at any moment (the REPL) registers a listener
 * //      and gets the text immediately, also for background children and for
 * //      slash commands that fork outside a session turn.
 * //   2. Otherwise the text joins the root session's event stream, ahead of the
 * //      next event. It waits for the next turn if this one is over.
 * //   3. With nobody reading a stream (`sendMessage`: one-shot chat, daemon) or
 * //      no session at all, it goes to stderr via console.warn, never stdout.
 * // A stream consumer that fails to show the notice calls
 * // `sandboxNoticeNotDelivered`; the next unconfined command then warns again.
 * // When a session is known it is also recorded, once, in that session's ledger,
 * // which is what the web dashboard and Telegram `/watch` read.
 *
 * @module agent/_lib/sandbox-notice
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { OutputEvent } from '../types/session-types.js';

type NoticeListener = (text: string) => void;

/** Per-root-session state; one object per conversation. */
export interface SandboxNoticeState {
  notified: boolean;
  /** The ledger and observers have it; a repeated warning is not recorded again. */
  recorded: boolean;
  /** Notices waiting for the consumer of the session's event stream. */
  readonly pending: OutputEvent[];
}

export interface SandboxNoticeScope {
  readonly state: SandboxNoticeState;
  /** Records to the ledger and broadcasts to observers. */
  readonly record: (event: OutputEvent) => void;
  /** False when the caller discards stream events (`sendMessage`). */
  readonly streamIsRead: boolean;
}

const scopes = new AsyncLocalStorage<SandboxNoticeScope>();
const listeners = new Set<NoticeListener>();
/** Which session a streamed notice belongs to, for `sandboxNoticeNotDelivered`. */
const owners = new WeakMap<OutputEvent, SandboxNoticeState>();
let unscopedNotified = false;

export function createSandboxNoticeState(): SandboxNoticeState {
  return { notified: false, recorded: false, pending: [] };
}

/** Show warnings immediately on this surface. Returns the unsubscribe function. */
export function onSandboxUnavailable(listener: NoticeListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** @internal Clears the once-per-process latch used outside any session. */
export function _resetSandboxNoticeForTests(): void {
  unscopedNotified = false;
  listeners.clear();
}

function tellListeners(text: string): boolean {
  let told = false;
  for (const listener of listeners) {
    try {
      listener(text);
      told = true;
    } catch {
      // A broken renderer must not fail the command; another route is used.
    }
  }
  return told;
}

/** Called before every unconfined command; shows `text` until it was shown once per root session. */
export function reportSandboxUnavailable(text: string): void {
  const scope = scopes.getStore();
  if (scope === undefined ? unscopedNotified : scope.state.notified) return;
  if (scope === undefined) unscopedNotified = true;
  else scope.state.notified = true;

  const event: OutputEvent = { type: 'notice', kind: 'sandbox-unavailable', text };
  const told = tellListeners(text);
  try {
    if (scope?.state.recorded === false) {
      scope.state.recorded = true;
      scope.record(event);
    }
  } catch {
    // Best effort: a ledger failure must not fail the command.
  }
  if (told) return;
  if (scope?.streamIsRead === true) {
    owners.set(event, scope.state);
    scope.state.pending.push(event);
  } else console.warn(`⚠ ${text}`);
}

/**
 * A stream consumer could not show this notice, so it does not count as shown.
 * Nothing is resent here: the next unconfined command warns again. No-op for
 * any other event.
 */
export function sandboxNoticeNotDelivered(event: OutputEvent): void {
  const state = owners.get(event);
  if (state !== undefined) state.notified = false;
}

/**
 * Run a root session's turn stream inside `scope` and deliver queued notices.
 *
 * Invariant: the scope is re-entered for every pull, because a generator body
 * runs in the async context of whoever calls `next()`. Notices are yielded only
 * between two pulls, so closing this stream never races a pending one.
 */
export async function* withSandboxNotices(
  inner: AsyncIterableIterator<OutputEvent>,
  scope: SandboxNoticeScope,
): AsyncIterableIterator<OutputEvent> {
  let finished = false;
  try {
    for (;;) {
      const next = await scopes.run(scope, () => inner.next());
      if (next.done === true) finished = true;
      if (scope.streamIsRead) {
        for (let queued = scope.state.pending.shift(); queued !== undefined; queued = scope.state.pending.shift()) {
          yield queued;
        }
      }
      if (next.done === true) return;
      yield next.value;
    }
  } finally {
    if (!finished) await inner.return?.();
  }
}
