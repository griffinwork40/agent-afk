/**
 * Bounded same-turn recovery when an output-token truncation cuts off a tool
 * call (#5905).
 *
 * Before this module, a reply that hit the output cap mid tool call dropped the
 * unfinished call (correctly: a half-built call would poison history) and then
 * ENDED THE TURN. An unattended run therefore died with nothing written, even
 * though a person at the REPL would simply have typed "continue". Instead, the
 * loop now appends one synthetic user message that says what happened and asks
 * for smaller steps, then keeps going.
 *
 * Invariants (shared by every provider loop that wires this):
 *   1. Recovery fires ONLY when a tool call was in flight at truncation. A
 *      truncated plain-text reply keeps the pre-#5905 behaviour (turn ends
 *      with the truncation notice). A provider may also report a tool call
 *      it can only infer (`hiddenToolCall`): some servers buffer a call until
 *      it is complete and stream nothing for one that was cut.
 *   2. At most {@link MAX_CONSECUTIVE_TRUNCATION_RECOVERIES} recoveries in a
 *      row; a completed (non-truncated) model reply resets the count. The next
 *      consecutive truncation ends the turn exactly as before.
 *   3. The caller must never put the dangling tool call into history: only
 *      the partial TEXT is kept, so no assistant tool call is left without a
 *      matching tool result (both providers reject that shape).
 *
 * @module agent/providers/shared/truncation-recovery
 */

import { emitSessionPhase } from '../../trace/emit.js';
import type { TraceSink } from '../../trace/writer.js';
import { isTruncationStopReason } from './truncation.js';

/** Recoveries allowed in a row before the turn ends with the truncation notice. */
export const MAX_CONSECUTIVE_TRUNCATION_RECOVERIES = 2;

/**
 * Prefix that every synthetic truncation-recovery user message starts with.
 * Shared so `isFreshUserTurn` (compact.ts) and `isUserAuthoredTurn`
 * (content/user-authored.ts) can exclude these messages without importing
 * any provider SDK.  No model SDK may be imported outside
 * `src/agent/providers/`.
 *
 * The leading U+0002 STX control character is a structural sentinel: it cannot
 * be typed by a human at a keyboard, so a real user message starting with the
 * same text is impossible and there is no false-positive risk.  The
 * `[truncation-recovery]` tag that follows is human-readable in logs.
 */
export const TRUNCATION_RECOVERY_PREFIX = '\x02[truncation-recovery] Your previous reply was cut off at ';

/**
 * True when the loop should recover instead of ending the turn: the reply was
 * truncated, at least one tool call was cut off with it, and the consecutive
 * recovery budget is not spent.
 */
export function shouldRecoverTruncatedToolCall(
  stopReason: string | null | undefined,
  droppedToolNames: readonly string[],
  consecutiveRecoveries: number,
  hiddenToolCall = false,
): boolean {
  return isTruncationStopReason(stopReason)
    && (droppedToolNames.length > 0 || hiddenToolCall)
    && consecutiveRecoveries < MAX_CONSECUTIVE_TRUNCATION_RECOVERIES;
}

/**
 * Clamp a model-produced tool name to the safe identifier character set so it
 * cannot inject unexpected punctuation into the synthetic recovery message.
 * The same model that produced the name will read it back — there is no
 * authority boundary — but keeping names clean makes logs and test snapshots
 * predictable and defends against accidental markdown-breaking characters.
 */
function sanitizeToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, '_');
}

/**
 * The synthetic user message appended to history for one recovery. `limit` is
 * the configured output cap when known, else the output tokens the cut reply
 * actually used; when neither is known the number is omitted.
 *
 * Every message produced by this function starts with
 * {@link TRUNCATION_RECOVERY_PREFIX} so callers can identify and exclude
 * synthetic recovery messages in predicates like `isFreshUserTurn` and
 * `isUserAuthoredTurn`.
 */
export function truncationRecoveryMessage(droppedToolNames: readonly string[], limit?: number): string {
  const names = [...new Set(droppedToolNames)].map(sanitizeToolName).join(', ');
  const cap = limit !== undefined && limit > 0 ? `the output limit of ${limit} tokens` : 'the output limit';
  // No names: the server buffered the call and never reported it (see
  // hiddenToolCallWasCut in the openai-compatible wiring).
  const what = names.length > 0 ? `The unfinished ${names} tool call` : 'The tool call you were writing';
  return (
    `${TRUNCATION_RECOVERY_PREFIX}${cap}. ${what} was not executed. ` +
    'Continue from here with smaller steps: write large files in several parts (write_file for the first ' +
    'part, then edit_file or shell appends), and keep each tool call well under the limit.'
  );
}

/** Fire-and-forget witness row for one recovery (`truncation_recovery`). */
export function emitTruncationRecovery(
  traceWriter: TraceSink | undefined,
  info: { provider: string; attempt: number; toolNames: readonly string[]; stopReason: string | null },
): void {
  void emitSessionPhase(traceWriter, {
    phase: 'truncation_recovery',
    metadata: {
      provider: info.provider,
      attempt: info.attempt,
      toolNames: [...new Set(info.toolNames)].join(','),
      stopReason: info.stopReason ?? 'unknown',
    },
  });
}
