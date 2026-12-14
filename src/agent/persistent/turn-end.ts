/**
 * Persistent-mode branch of the provider turn-end seam. Called by
 * `buildBeforeTurnEnd` only when the Stop-hook chain did NOT ask to continue.
 * Gathers the live facts, asks the pure {@link decideContinuation}, bumps the
 * persistent continuation counter on a nudge, and on an INCOMPLETE stop (or a
 * `persistent_done(blocked)`) records the outcome and shows one notice.
 *
 * @module agent/persistent/turn-end
 */

import { blockedNotice, decideContinuation, incompleteNotice, incompleteOutcome } from './continuation.js';
import { persistentMaxContinuations, persistentMaxUsd, type PersistentModeState } from './state.js';

export interface PersistentTurnEndInput {
  readonly state: PersistentModeState | undefined;
  readonly signal: AbortSignal;
  readonly hasPendingUserMessage: () => boolean;
  /** This user turn's model spend so far (provider-reported); undefined leaves the budget cap inert. */
  readonly turnCostUsd: number | undefined;
  /** Context-window fill percent; optional and best-effort. */
  readonly getContextPercent?: (() => Promise<number | undefined>) | undefined;
  readonly now?: () => number;
}

/** Returns the nudge text when the turn should continue, else undefined. */
export async function persistentTurnEnd(input: PersistentTurnEndInput): Promise<string | undefined> {
  const state = input.state;
  if (state === undefined || !state.isActiveTurn()) return undefined;
  let contextPercent: number | undefined;
  try {
    contextPercent = await input.getContextPercent?.();
  } catch {
    contextPercent = undefined;
  }
  // Re-read everything AFTER the await: abort, the turn (persistent_done or
  // /persistent off may have landed meanwhile) and the queue.
  const turn = state.isActiveTurn() ? state.turn() : undefined;
  let pending = false;
  try { pending = input.hasPendingUserMessage(); } catch { pending = false; }
  const decision = decideContinuation({
    nowMs: (input.now ?? Date.now)(),
    turn,
    aborted: input.signal.aborted,
    hasPendingUserMessage: pending,
    maxContinuations: persistentMaxContinuations(),
    turnCostUsd: input.turnCostUsd,
    maxUsd: persistentMaxUsd(),
    contextPercent,
  });
  if (decision.nudge) {
    if (turn !== undefined) turn.continuations += 1;
    return decision.text;
  }
  if (turn === undefined || turn.notified === true) return undefined;
  const outcome = incompleteOutcome(decision.reason);
  if (outcome !== undefined) {
    turn.notified = true;
    state.recordOutcome(outcome);
    state.getMessageSink()?.(incompleteNotice(outcome));
  } else if (decision.reason === 'done' && turn.done?.status === 'blocked') {
    turn.notified = true;
    state.getMessageSink()?.(blockedNotice(turn.done.summary));
  }
  return undefined;
}
