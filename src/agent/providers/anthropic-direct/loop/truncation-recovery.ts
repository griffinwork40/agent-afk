/**
 * anthropic-direct wiring for the shared truncation-recovery rule (#5905).
 *
 * Extracted from `loop.ts` (200-line function ceiling). Policy, bound, message
 * text, and trace row live in `providers/shared/truncation-recovery.ts`.
 *
 * History invariant: the truncated `tool_use` blocks are stripped before the
 * assistant content is pushed (same filter as `emitNonToolUseTerminal`), so no
 * `tool_use` id is left without a `tool_result`. The synthetic user message is
 * returned as a nudge for `admitRound` to append, so a round refused by abort
 * or a persistent limit never leaves an unsent message in history.
 *
 * @module agent/providers/anthropic-direct/loop/truncation-recovery
 */

import type { RunTurnInput, TurnResult } from '../types.js';
import {
  emitTruncationRecovery,
  shouldRecoverTruncatedToolCall,
  truncationRecoveryMessage,
} from '../../shared/truncation-recovery.js';

/**
 * When the round was truncated mid tool call and the consecutive bound is not
 * spent, push the partial (tool-free) assistant content, emit the trace row,
 * and return the synthetic message for the caller to append on the next
 * admitted round. Returns `undefined` (history untouched) otherwise.
 */
export function recoverTruncatedToolUse(
  input: RunTurnInput,
  result: TurnResult,
  windDownActive: boolean,
  recovery: { consecutive: number },
): string | undefined {
  const names = result.toolUseBlocks.map((b) => b.name);
  if (windDownActive || !shouldRecoverTruncatedToolCall(result.stopReason, names, recovery.consecutive)) {
    return undefined;
  }
  recovery.consecutive += 1;
  const safeBlocks = result.assistantBlocks.filter((b) => b.type !== 'tool_use');
  if (safeBlocks.length > 0) input.messages.push({ role: 'assistant', content: safeBlocks });
  emitTruncationRecovery(input.traceWriter, {
    provider: 'anthropic-direct',
    attempt: recovery.consecutive,
    toolNames: names,
    stopReason: result.stopReason,
  });
  return truncationRecoveryMessage(names, input.maxTokens);
}
