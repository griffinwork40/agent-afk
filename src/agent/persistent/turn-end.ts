/**
 * Persistent-mode branch of the provider turn-end seam. Called by
 * `buildBeforeTurnEnd` only when the Stop-hook chain did NOT ask to continue.
 * Gathers the live facts, asks the pure {@link decideContinuation}, bumps the
 * persistent continuation counter on a nudge, and on an INCOMPLETE stop (or a
 * `persistent_done(blocked)`) records the outcome and shows one notice.
 *
 * @module agent/persistent/turn-end
 */

import { blockedNotice, decideContinuation, incompleteNotice, incompleteOutcome, persistentLimit, type ContinuationStopReason } from './continuation.js';
import { persistentMaxContinuations, persistentMaxUsd, type PersistentModeState, type PersistentTurn } from './state.js';

export interface PersistentTurnEndInput {
  readonly state: PersistentModeState | undefined;
  readonly signal: AbortSignal;
  readonly hasPendingUserMessage: () => boolean;
  /** This user turn's model spend so far (provider-reported); undefined stops unattended work. */
  readonly turnCostUsd: number | undefined;
  /** Context-window fill percent; optional and best-effort. */
  readonly getContextPercent?: (() => Promise<number | undefined>) | undefined;
  readonly now?: () => number;
}

async function contextFill(getContextPercent: PersistentTurnEndInput['getContextPercent']): Promise<number | undefined> {
  try {
    return await getContextPercent?.();
  } catch {
    return undefined;
  }
}

/** A request or tool batch can cross a limit even without a natural turn end. */
export async function shouldStopPersistentRound(input: Omit<PersistentTurnEndInput, 'hasPendingUserMessage'>): Promise<boolean> {
  const { state, signal, turnCostUsd } = input;
  const turn = state?.turn();
  if (!state || !turn) return false;
  const contextPercent = await contextFill(input.getContextPercent);
  if (signal.aborted || state.turn() !== turn) return true;
  const limit = persistentLimit({ nowMs: (input.now ?? Date.now)(), turnCostUsd, maxUsd: persistentMaxUsd(), contextPercent }, turn);
  if (!limit) return false;
  notifyStop(state, turn, turn.done ? 'done' : limit);
  return true;
}

/** Returns the nudge text when the turn should continue, else undefined. */
export async function persistentTurnEnd(input: PersistentTurnEndInput): Promise<string | undefined> {
  const state = input.state;
  const turn = state?.turn();
  if (!state || !turn) return undefined;
  const contextPercent = await contextFill(input.getContextPercent);
  // Recheck ownership, abort and pending input after the context read.
  if (state.turn() !== turn) return undefined;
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
    turn.continuations += 1;
    return decision.text;
  }
  notifyStop(state, turn, decision.reason);
  return undefined;
}

function notifyStop(state: PersistentModeState, turn: PersistentTurn, reason: ContinuationStopReason): void {
  if (turn.notified) return;
  const outcome = incompleteOutcome(reason);
  if (outcome !== undefined) {
    turn.notified = true;
    state.recordOutcome(outcome);
    state.getMessageSink()?.(incompleteNotice(outcome));
  } else if (reason === 'done' && turn.done?.status === 'blocked') {
    turn.notified = true;
    state.getMessageSink()?.(blockedNotice(turn.done.summary));
  }
}
