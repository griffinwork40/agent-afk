/**
 * openai-compatible wiring for the shared truncation-recovery rule (#5905).
 *
 * Extracted from `turn-driver.ts` (350-code-line / 200-line-function ceilings).
 * The policy (when to recover, the bound, the message text, the trace row)
 * lives in `providers/shared/truncation-recovery.ts`; this file only applies it
 * to this provider's history shape.
 *
 * History invariant: the truncated tool call is NEVER written to history. Only
 * `dispatchAndAppend` builds an assistant `tool_calls` message, and a truncated
 * round never reaches it, so the recovery appends at most a plain-text
 * assistant message (the partial text, kept so the model sees what it already
 * said) followed by the synthetic user message. No `tool_calls` entry is left
 * without a matching `role:'tool'` result, so the next request stays valid.
 *
 * @module agent/providers/openai-compatible/query/turn-driver.truncation-recovery
 */

import type { TraceSink } from '../../../trace/writer.js';
import type { OpenAIMessage } from '../messages.js';
import type { OpenAIJournalWiring } from './journal-wiring.js';
import { finalizedToolCalls, type StreamState } from '../translate.js';
import { isTruncationStopReason } from '../../shared/truncation.js';
import {
  emitTruncationRecovery,
  shouldRecoverTruncatedToolCall,
  truncationRecoveryMessage,
} from '../../shared/truncation-recovery.js';

/** The slice of the turn-driver context the recovery touches. */
export interface TruncationRecoveryContext {
  readonly priorTurns: OpenAIMessage[];
  readonly journal: OpenAIJournalWiring;
  readonly traceWriter: TraceSink | undefined;
  readonly opts: { readonly config: { readonly maxOutputTokens?: number } };
  /** Tools advertised on this round's request; no tools means no hidden tool call. */
  activeOpenAITools(): readonly unknown[] | undefined;
}

/**
 * Consecutive-recovery counter for one user turn. It lives across Stop-hook
 * segments and is reset by any non-truncated reply.
 */
export interface TruncationRecoveryState {
  consecutive: number;
}

/**
 * Names of the tool calls a truncated round cut off (never dispatched). Empty
 * when the round was not truncated.
 */
export function truncatedToolNames(state: StreamState): string[] {
  return isTruncationStopReason(state.finishReason)
    ? finalizedToolCalls(state).map((c) => c.name)
    : [];
}

/**
 * Apply one recovery when the rule allows it: keep the partial text in
 * history, append the synthetic user message, commit the journal, and emit the
 * `truncation_recovery` trace row. Returns `true` when the caller should run
 * another model round instead of ending the turn; `false` leaves history
 * untouched so the caller's existing terminal path runs unchanged.
 */
/** Share of the reply's output tokens that must be unaccounted for (see below). */
const HIDDEN_OUTPUT_MIN_SHARE = 0.5;

/**
 * True when a truncated reply spent most of its output on something the server
 * never streamed, which in a tool-calling turn means a tool call.
 *
 * External constraint: some OpenAI-compatible servers buffer a tool call until
 * it is complete. A call cut off by the cap then leaves NO `tool_calls` delta:
 * only a short lead-in text and a `completion_tokens` count at the cap.
 * Observed on oMLX: 2,000 output tokens used, about 30 visible, zero tool-call
 * deltas, so `truncatedToolNames` is empty and the turn ended.
 *
 * The test is deliberately strict. Visible characters are counted as one token
 * each (an over-estimate for every script), reasoning tokens the server
 * reports are not counted as hidden, and at least half the output must be
 * unaccounted for. A truncated plain-text answer never qualifies, and nothing
 * qualifies when no tools were advertised (the model could not have been
 * writing a tool call). On the Responses wire, hidden reasoning arrives as
 * `output_tokens_details.reasoning_tokens` and is mapped onto
 * `completion_tokens_details.reasoning_tokens` by `applyResponsesUsage`.
 */
export function hiddenToolCallWasCut(state: StreamState, toolsAdvertised: boolean): boolean {
  if (!toolsAdvertised) return false;
  if (!isTruncationStopReason(state.finishReason)) return false;
  if (finalizedToolCalls(state).length > 0) return false;
  const usage = state.usage;
  const used = (usage?.completion_tokens ?? 0) - (usage?.completion_tokens_details?.reasoning_tokens ?? 0);
  if (used <= 0) return false;
  const visibleUpperBound = state.assistantText.length + state.reasoningText.length;
  return visibleUpperBound < used * HIDDEN_OUTPUT_MIN_SHARE;
}

export function recoverTruncatedToolCall(
  ctx: TruncationRecoveryContext,
  state: StreamState,
  droppedToolNames: string[],
  recovery: TruncationRecoveryState,
): boolean {
  const toolsAdvertised = (ctx.activeOpenAITools()?.length ?? 0) > 0;
  const hidden = droppedToolNames.length === 0 && hiddenToolCallWasCut(state, toolsAdvertised);
  if (!shouldRecoverTruncatedToolCall(state.finishReason, droppedToolNames, recovery.consecutive, hidden)) {
    return false;
  }
  recovery.consecutive += 1;
  if (state.assistantText.length > 0) {
    const partial: OpenAIMessage = { role: 'assistant', content: state.assistantText };
    // Echo reasoning under the wire field it arrived in (same rule as the
    // terminal push in turn-driver.ts) so thinking-mode servers accept it.
    if (state.reasoningText.length > 0) partial[state.reasoningField] = state.reasoningText;
    ctx.priorTurns.push(partial);
  }
  const limit = ctx.opts.config.maxOutputTokens ?? state.usage?.completion_tokens ?? undefined;
  ctx.priorTurns.push({ role: 'user', content: truncationRecoveryMessage(droppedToolNames, limit) });
  ctx.journal.sync(ctx.priorTurns);
  emitTruncationRecovery(ctx.traceWriter, {
    provider: 'openai-compatible',
    attempt: recovery.consecutive,
    toolNames: hidden ? ['(not reported by the server)'] : droppedToolNames,
    stopReason: state.finishReason,
  });
  return true;
}
