import type { BeforeTurnEndFn, ProviderEvent, ProviderUsage } from '../../provider.js';
import { contextLimitFor } from '../../model-limits.js';
import { contextWindowTokensUsed, guardContextOverflow } from './query/auto-compact.js';
import { ensureError } from '../../../utils/errors.js';
import type { TurnDriverContext } from './query-turn-driver.js';

// Contract: context-overflow guard (#962). Fail fast with a legible error
// BEFORE sending a request the provider would 400, and before the history
// push, so the user message is not left in history on overflow and /compact
// can succeed cleanly from the outer loop. Uses the stale-by-one-round
// `lastUsage.contextWindowTokens` as a lower bound: conservative by design
// (skips the first turn when lastUsage is null, never silently shrinks
// max_tokens). See shared/auto-compact.ts. The caller yields the returned
// error event (rather than throwing) after clearing its abort controller, so
// compact() never sees a stale 'turn-in-flight' slot.
export function contextOverflowEvent(ctx: TurnDriverContext): Extract<ProviderEvent, { type: 'error' }> | undefined {
  const model = ctx.state.requestedModel ?? ctx.state.currentModel;
  try {
    guardContextOverflow(contextWindowTokensUsed(ctx.state.lastUsage ?? {}), ctx.maxTokens, contextLimitFor(model), model);
    return undefined;
  } catch (e) {
    return { type: 'error', error: ensureError(e) };
  }
}

/**
 * Contract: persistent limits gate a prompt BEFORE it is appended to history.
 * A turn stopped here sent no request, so its prompt must not enter history,
 * checkpoints or the journal. Turn cost starts at zero, matching
 * TurnAccumulator's initial value. Returns the terminal event to yield, or
 * undefined when the turn is admitted.
 */
export async function admissionStopEvent(
  beforeTurnEnd: BeforeTurnEndFn | undefined,
  signal: AbortSignal,
  sessionId: string,
): Promise<Extract<ProviderEvent, { type: 'turn.completed' }> | undefined> {
  if (!(await beforeTurnEnd?.shouldStopRound?.(0, signal))) return undefined;
  return { type: 'turn.completed', usage: { stopReason: null }, sessionId };
}

/**
 * Only a terminal that carries a real round footprint may replace the last
 * known context occupancy; a preflight-only or request-less terminal must
 * neither erase nor rebill the previous turn (mirrors OpenAI finishTurn).
 */
export function hasRoundFootprint(usage: ProviderUsage): boolean {
  return usage.contextWindowTokens !== undefined
    || usage.inputTokens !== undefined
    || usage.outputTokens !== undefined;
}
