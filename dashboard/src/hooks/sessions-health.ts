/**
 * Session-list poll health, kept apart from use-sessions.ts so tests that
 * mock that hook module still get a working (idle) store.
 */
import { useSyncExternalStore } from 'react';
import type { StreamFailure } from './stream-health';

/**
 * Health of the session-list poll, published for the connection banner and
 * the session pane (which must tell "list still loading" from "loaded and the
 * selected id is absent").
 *
 * Contract: `startedSeq` counts list requests at the moment they START;
 * `shownSeq` is the sequence number of the response currently shown. A view
 * that selected an id when `startedSeq` was N may only call the id missing
 * once `shownSeq > N`, i.e. from a list requested after the selection.
 */
export interface SessionsHealth {
  loaded: boolean;
  shownSeq: number;
  failure: StreamFailure | null;
  /** Epoch ms of the first failed poll in the current outage. */
  downSince: number | null;
  /** Consecutive failed polls. */
  attempt: number;
  nextRetryAt: number | null;
  refresh: () => void;
}

export const IDLE_SESSIONS_HEALTH: SessionsHealth = {
  loaded: false, shownSeq: 0, failure: null, downSince: null, attempt: 0, nextRetryAt: null, refresh: () => undefined,
};
let healthSnapshot: SessionsHealth = IDLE_SESSIONS_HEALTH;
let startedSeq = 0;
const listeners = new Set<() => void>();

export function publishSessionsHealth(next: SessionsHealth): void {
  healthSnapshot = next;
  for (const listener of listeners) listener();
}

/** Start a list request: returns its sequence number. */
export function nextSessionsSeq(): number {
  return ++startedSeq;
}

/** Sequence number of the most recently STARTED list request. */
export function getStartedSessionsSeq(): number {
  return startedSeq;
}

/** Delay before the second look after a stream ends (see refreshSessionsNow). */
export const END_FOLLOW_UP_MS = 1_500;
let followUpTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Ask the session-list poll to run now, and once more shortly after (no-op
 * before the list hook mounts). The event stream calls this when a session's
 * stream ends.
 *
 * Contract: a clean end frame is also what a graceful server shutdown looks
 * like, and only the list poll can tell "this session finished" from "the
 * server is gone". One look is not enough: a server that is shutting down
 * still answers requests for a moment after it has closed its sessions
 * (observed: 200 at +144 ms, connection refused after), so the immediate
 * poll succeeds and the outage would wait for the regular 10 s poll.
 */
export function refreshSessionsNow(): void {
  healthSnapshot.refresh();
  clearTimeout(followUpTimer);
  followUpTimer = setTimeout(() => healthSnapshot.refresh(), END_FOLLOW_UP_MS);
}

/**
 * Cancel the pending follow-up timer. Call in useSessions cleanup so the
 * module-level timer does not outlive the hook and leak across tests.
 */
export function cancelSessionsFollowUp(): void {
  clearTimeout(followUpTimer);
  followUpTimer = undefined;
}

export function useSessionsHealth(): SessionsHealth {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => healthSnapshot, () => healthSnapshot,
  );
}

