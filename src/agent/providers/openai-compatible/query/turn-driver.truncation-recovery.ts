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
}

/** Consecutive-recovery counter for one turn segment. */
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
export function recoverTruncatedToolCall(
  ctx: TruncationRecoveryContext,
  state: StreamState,
  droppedToolNames: string[],
  recovery: TruncationRecoveryState,
): boolean {
  if (!shouldRecoverTruncatedToolCall(state.finishReason, droppedToolNames, recovery.consecutive)) {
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
    toolNames: droppedToolNames,
    stopReason: state.finishReason,
  });
  return true;
}
