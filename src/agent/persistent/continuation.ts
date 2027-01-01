/**
 * Pure persistent-mode continuation decision: given the turn's live facts,
 * should the turn-end seam nudge the model to keep working?
 *
 * Contract: every input is injected (no clock, env or session reads), so the
 * function is deterministic and unit-testable. Stop conditions are checked in
 * a fixed order and the FIRST that applies is the reason reported:
 * off → done → aborted → user_message → deadline → continuation_cap →
 * budget (including unavailable pricing) → context. Only limits end
 * the turn without `persistent_done`, i.e. INCOMPLETE (see
 * {@link isIncompleteStop}).
 *
 * @module agent/persistent/continuation
 */

import { formatPersistentSpan, type PersistentOutcome, type PersistentTurn } from './state.js';

/** Context-window fill (percent) at or above which the loop stops. */
export const PERSISTENT_CONTEXT_LIMIT_PERCENT = 85;

/** Framework-text marker: the nudge is harness text, not the human typing. */
export const PERSISTENT_NUDGE_MARKER = '[persistent-mode]';

export type ContinuationStopReason =
  | 'off'
  | 'done'
  | 'aborted'
  | 'user_message'
  | 'deadline'
  | 'continuation_cap'
  | 'budget'
  | 'cost_unavailable'
  | 'context';

export interface ContinuationInputs {
  readonly nowMs: number;
  /** The current persistent turn, or undefined when the mode is off for this turn. */
  readonly turn: PersistentTurn | undefined;
  readonly aborted: boolean;
  readonly hasPendingUserMessage: boolean;
  readonly maxContinuations: number;
  /** Spend of this user turn so far; undefined = unpriceable (stop automatic work). */
  readonly turnCostUsd?: number | undefined;
  readonly maxUsd: number;
  /** Context-window fill percent; undefined = unknown (context cap cannot fire). */
  readonly contextPercent?: number | undefined;
  readonly contextLimitPercent?: number;
}

export type ContinuationDecision =
  | { readonly nudge: true; readonly text: string }
  | { readonly nudge: false; readonly reason: ContinuationStopReason };

/** True for text built by {@link buildPersistentNudge}: harness text, not a user turn. */
export function isPersistentNudge(text: string): boolean {
  return text.startsWith(`${PERSISTENT_NUDGE_MARKER} Now `);
}

/** Build the nudge text (pure). */
export function buildPersistentNudge(nowMs: number, deadlineMs: number): string {
  const left = formatPersistentSpan(Math.max(0, deadlineMs - nowMs));
  return `${PERSISTENT_NUDGE_MARKER} Now ${new Date(nowMs).toISOString()}; deadline ${new Date(deadlineMs).toISOString()} (${left} left). `
    + 'You ended your turn without calling persistent_done. Continue working toward the user\'s request, '
    + 'or call persistent_done (complete|blocked) if you are finished or need the user.';
}

export function decideContinuation(i: ContinuationInputs): ContinuationDecision {
  const stop = (reason: ContinuationStopReason): ContinuationDecision => ({ nudge: false, reason });
  const turn = i.turn;
  if (turn === undefined) return stop('off');
  if (turn.done !== undefined) return stop('done');
  if (i.aborted) return stop('aborted');
  if (i.hasPendingUserMessage) return stop('user_message');
  const limit = persistentLimit(i, turn, i.maxContinuations);
  return limit ? stop(limit) : { nudge: true, text: buildPersistentNudge(i.nowMs, turn.deadlineMs) };
}

/** Unlike billing totals, a partial sum cannot establish remaining budget. */
export function addPersistentCost(total: number | undefined, cost: number | undefined): number | undefined {
  return total !== undefined && cost !== undefined && Number.isFinite(cost) && cost >= 0 ? total + cost : undefined;
}

/** Tool rounds share the hard limits but never consume the nudge allowance. */
export function persistentLimit(
  i: Pick<ContinuationInputs, 'nowMs' | 'turnCostUsd' | 'maxUsd' | 'contextPercent' | 'contextLimitPercent'>,
  turn: PersistentTurn,
  maxContinuations?: number,
): ContinuationStopReason | undefined {
  if (i.nowMs >= turn.deadlineMs) return 'deadline';
  if (maxContinuations !== undefined && turn.continuations >= maxContinuations) return 'continuation_cap';
  if (i.turnCostUsd === undefined || !Number.isFinite(i.turnCostUsd) || i.turnCostUsd < 0) return 'cost_unavailable';
  if (i.turnCostUsd >= i.maxUsd) return 'budget';
  const ctxLimit = i.contextLimitPercent ?? PERSISTENT_CONTEXT_LIMIT_PERCENT;
  if (i.contextPercent !== undefined && i.contextPercent >= ctxLimit) return 'context';
  return undefined;
}

/** Outcome recorded in state for a stop that ends the turn INCOMPLETE; undefined otherwise. */
export function incompleteOutcome(reason: ContinuationStopReason): PersistentOutcome | undefined {
  switch (reason) {
    case 'deadline': return 'deadline';
    case 'continuation_cap': return 'continuation_cap';
    case 'budget': return 'budget';
    case 'cost_unavailable': return 'cost_unavailable';
    case 'context': return 'context_pressure';
    default: return undefined;
  }
}

export function isIncompleteStop(reason: ContinuationStopReason): boolean {
  return incompleteOutcome(reason) !== undefined;
}

const INCOMPLETE_LABEL: Record<string, string> = {
  deadline: 'deadline',
  continuation_cap: 'continuation cap',
  budget: 'budget cap',
  context_pressure: 'context limit',
};

/** User-facing notice text (the surface sink adds the `∞` prefix). */
export function incompleteNotice(outcome: PersistentOutcome): string {
  if (outcome === 'cost_unavailable') return 'persistent: model cost unavailable; cannot enforce the spend cap. Automatic work stopped; the result may be incomplete';
  return `persistent: ${INCOMPLETE_LABEL[outcome] ?? outcome} reached; the result may be incomplete`;
}

export function blockedNotice(summary: string): string {
  const s = summary.trim();
  return `persistent: blocked, waiting on you${s.length > 0 ? `: ${s}` : ''}`;
}
