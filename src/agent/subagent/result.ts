/**
 * Subagent result types and structured output extraction.
 *
 * Handles validation of assistant messages against optional Zod schemas,
 * populating `output` on success or `schemaError` on mismatch.
 *
 * @module agent/subagent/result
 */

import type { ZodError, ZodType } from 'zod';
import type { Message } from '../types.js';
import type { BillingUsage } from '../provider.js';
import { cappedHandoffFields, type CappedHandoff } from './capped-handoff.js';
import { extractStructuredOutput } from '../output-extractor.js';
import { parseSignal, type Signal } from '../signal-block.js';
import { parseTerminalState } from '../outcomes/terminal-state.js';
import { detectBlocked, messageText, type SubagentBlocked } from './result.blocked.js';
import { TOOL_USE_LOOP_CAPPED } from '../providers/shared/tool-loop-cap.js';
import { SOFT_DEADLINE_WIND_DOWN } from '../providers/shared/soft-deadline.js';
import { CONTEXT_PRESSURE_WIND_DOWN } from '../providers/shared/context-pressure.js';
import { OVERLOAD_EXHAUSTED } from '../providers/shared/overload-sentinel.js';
import { isTruncationStopReason } from '../providers/shared/truncation.js';
import { ensureError } from '../../utils/errors.js';

export type SubagentStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/**
 * Synthetic `stopReason` set by {@link SubagentHandle} when a run ends with NO
 * terminal `message` event — the child was cut off mid-output (an abort, an
 * early/abnormal provider-stream close, or a provider that ended the stream
 * without a final message). Distinct from {@link TOOL_USE_LOOP_CAPPED} (the
 * tool-use iteration cap).
 *
 * It surfaces on the result in TWO distinct shapes, split by whether any text
 * was streamed before the cutoff:
 *
 *   - BUFFERED PARTIAL (`status: 'succeeded'`): the child streamed real
 *     assistant text before being cut off. The partial work is salvaged and the
 *     result stays succeeded; consumers prepend a parent-visible marker via
 *     {@link annotateIfIncomplete} so the model treats it as an incomplete
 *     intermediate finding rather than a final answer.
 *   - ZERO OUTPUT (`status: 'failed'`): the stream ended with an EMPTY buffer
 *     (no terminal message, no streamed text) and the run was NOT
 *     cancelled/cascade-aborted — e.g. a first-token/TTFB timeout guillotines a
 *     connection stalled in the provider SDK's retry-backoff. There is nothing
 *     to salvage, so the run resolves FAILED (via a thrown
 *     {@link import('../../utils/errors.js').StreamIncompleteError}) with this
 *     stopReason preserved. A consumer's `status !== 'succeeded'` check catches
 *     it; {@link describeFailure} reads the actionable error message.
 *
 * Kept a distinct sentinel (not a provider stop reason) so callers can
 * recognise it: a clean turn always sets a real terminal message, so this value
 * only ever appears on a genuinely truncated run.
 */
export const STREAM_INCOMPLETE = 'stream_incomplete';

/**
 * True when `stopReason` represents a genuine terminal reason — i.e. the child
 * reached a real final-answer stop (not a tool stop, not a budget cap, not an
 * incomplete-stream sentinel). Used by the buffered-partial branch in
 * `handle.streaming.ts` to decide whether a pre-existing `_lastStopReason`
 * from a previous tool round should be preserved or overwritten.
 *
 * A tool-stop reason (`'tool_use'`, `'tool_calls'`) is explicitly NOT terminal:
 * it means "the provider stopped to run tools" and must never be kept as the
 * final stop reason when the NEXT round is aborted mid-stream. Budget-cap and
 * wind-down sentinels ({@link TOOL_USE_LOOP_CAPPED}, {@link SOFT_DEADLINE_WIND_DOWN},
 * {@link CONTEXT_PRESSURE_WIND_DOWN}, {@link OVERLOAD_EXHAUSTED}) are also not
 * terminal in this sense — they should be overwritten with
 * {@link STREAM_INCOMPLETE} on an abort. Only canonical "the model finished
 * speaking" reasons count as terminal here.
 *
 * `'interrupted'` (set by `stampInterrupted` on ESC) IS terminal: the user
 * explicitly stopped the run, so preserving that intent over
 * {@link STREAM_INCOMPLETE} is correct.
 *
 * Output-token truncation reasons (`'max_tokens'`, `'length'`,
 * `'max_output_tokens'`) are also terminal for this guard: a prior round was
 * capped at the token limit, and if the NEXT round aborts, the truncation
 * reason from the completed round is more informative than
 * {@link STREAM_INCOMPLETE}. Uses {@link isTruncationStopReason} as the single
 * source of truth rather than duplicating the literal set.
 *
 * The empty-`_lastStopReason` case (`undefined`) is treated as non-terminal so
 * that a handle that has never been stamped by `processDoneEvent` also gets
 * {@link STREAM_INCOMPLETE} written — same as before.
 */
export function isTerminalStopReason(s: string | undefined): boolean {
  return (
    s === 'end_turn' ||
    s === 'stop' ||
    s === 'stop_sequence' ||
    s === 'pause_turn' ||
    s === 'interrupted' ||
    isTruncationStopReason(s)
  );
}

/**
 * True when `stopReason` indicates the subagent did NOT reach a clean final
 * answer — it was capped by the tool-use budget ({@link TOOL_USE_LOOP_CAPPED})
 * or cut off mid-stream ({@link STREAM_INCOMPLETE}). Applies to a
 * `status: 'succeeded'` result whose content is a partial that consumers must
 * NOT present to the parent model as a complete answer. Note: the ZERO-OUTPUT
 * {@link STREAM_INCOMPLETE} case resolves `status: 'failed'` (nothing to
 * salvage) and so is surfaced through the failure path — not annotated here.
 *
 * {@link OVERLOAD_EXHAUSTED} is included for the same reason (#762/#764): an
 * exhausted mid-stream 529 now ends the child's turn CLEANLY, so
 * `handle.ts`'s `if (finalMessage) return finalMessage` short-circuits every
 * salvage guard and the run resolves `succeeded` with the operator-facing
 * overload notice as its only content. Without this arm, mint's phase guards
 * accept that notice as a real spec/plan/research artifact.
 *
 * {@link SOFT_DEADLINE_WIND_DOWN} is included for exactly the same reason as
 * {@link TOOL_USE_LOOP_CAPPED}, and the two must never be classified
 * differently: they are the SAME mechanism (one tools-stripped synthesis round)
 * fired by different budgets — rounds spent vs. wall-clock nearly spent. A
 * wind-down answer is by construction "here is what I established and what
 * remains unresolved", so omitting this arm would hand a parent model an
 * explicitly-unfinished report as though it were a conclusion.
 *
 * {@link CONTEXT_PRESSURE_WIND_DOWN} is the same mechanism fired by a third
 * budget (projected context near the route limit); its synthesis round is told
 * to return partial findings, so it must be labelled exactly like the other two.
 *
 * A truncation stop reason (`'max_tokens'` / `'length'`, via
 * {@link isTruncationStopReason}) is included for the same reason (#952): a
 * child cut off at the output-token cap streamed real text and reached a
 * terminal message, so `handle.ts` resolves it `succeeded` — but that text ends
 * mid-thought, so a parent must treat it as an incomplete partial, not a
 * conclusion. Without this arm a truncated child got no `[PARTIAL RESULT]`
 * banner while the tool-loop-cap case did.
 *
 * `'refusal'` and `'content_filter'` are included for content-safety stops
 * (#5548 L3-04): when the model declined after emitting some text the run
 * resolves `succeeded` but the text ends at the safety boundary — the parent
 * must not treat it as a complete answer. Without these arms a partial-text
 * refusal silently resolved as a clean success with no banner.
 */
export function isIncompleteStopReason(stopReason: string | undefined): boolean {
  return (
    stopReason === TOOL_USE_LOOP_CAPPED ||
    stopReason === SOFT_DEADLINE_WIND_DOWN ||
    stopReason === CONTEXT_PRESSURE_WIND_DOWN ||
    stopReason === STREAM_INCOMPLETE ||
    stopReason === OVERLOAD_EXHAUSTED ||
    stopReason === 'refusal' ||
    stopReason === 'content_filter' ||
    isTruncationStopReason(stopReason)
  );
}

function incompleteCause(stopReason: string | undefined): string {
  if (stopReason === TOOL_USE_LOOP_CAPPED) return 'hit its tool-use iteration cap before finishing';
  if (stopReason === SOFT_DEADLINE_WIND_DOWN) return 'ran out of wall-clock budget and was asked to summarize early';
  if (stopReason === CONTEXT_PRESSURE_WIND_DOWN) {
    return 'neared its context-window limit and was asked to summarize early (full tool outputs are journaled)';
  }
  if (stopReason === OVERLOAD_EXHAUSTED) return 'was stopped by a sustained upstream overload (HTTP 529) before finishing';
  if (stopReason === 'refusal') return 'was stopped by a content-safety refusal before finishing (the text below is what it had produced up to the refusal point)';
  if (stopReason === 'content_filter') return 'was stopped by a content-filter refusal before finishing (the text below is what it had produced up to the filter point)';
  if (isTruncationStopReason(stopReason)) return 'was cut off at the output-token limit before finishing';
  return 'was cut off before finishing (its stream ended without a final message)';
}

/**
 * When a succeeded subagent result is actually an incomplete partial (see
 * {@link isIncompleteStopReason}), prepend a parent-visible marker so the model
 * consuming the tool result treats the text as a truncated intermediate finding
 * rather than a conclusion. No-op for clean completions — returns `content`
 * unchanged. This is the consumption-boundary fix for the "subagent returns a
 * partial result reported as success" class (the buffered-partial case). The
 * zero-output {@link STREAM_INCOMPLETE} case resolves `status: 'failed'` and is
 * handled by each caller's failure path, not by this annotate helper.
 */
export function annotateIfIncomplete(content: string, stopReason: string | undefined): string {
  if (!isIncompleteStopReason(stopReason)) return content;
  const why = incompleteCause(stopReason);
  return (
    `[⚠ PARTIAL RESULT — the subagent ${why}. The text below is an incomplete ` +
    `intermediate finding, NOT a final answer; treat it as such.]\n\n${content}`
  );
}

/**
 * Structured counterpart to {@link annotateIfIncomplete}'s prose banner —
 * fields to spread onto a `ToolResult` (see `agent/providers/anthropic-direct/
 * types.js`) so non-model consumers (trace readers, hooks, calling code) can
 * branch on the same fact without substring-matching the banner text.
 * Deliberately named `incomplete`, not `truncated` — `ToolResult.truncated`
 * already means tool-OUTPUT truncation (bash/grep/web-scrape byte caps) and
 * is orthogonal to a subagent returning a capped/stream-cut partial.
 *
 * Derived from {@link isIncompleteStopReason} — the single source of truth
 * for the partial-vs-clean classification; this helper does not duplicate
 * that predicate. Returns `{}` (both fields omitted) for a clean completion,
 * so `{ content, ...incompleteToolResultFields(stopReason) }` never writes an
 * explicit `false`/`undefined`.
 */
export function incompleteToolResultFields(
  stopReason: string | undefined,
): { incomplete?: true; incompleteReason?: string } {
  if (!isIncompleteStopReason(stopReason)) return {};
  // Safe: isIncompleteStopReason(stopReason) === true implies stopReason is
  // one of the three string sentinels above, never undefined.
  return { incomplete: true, incompleteReason: stopReason as string };
}

export interface SubagentToolCall {
  id: string;
  name: string;
  /**
   * Byte length of the tool's serialized input. Content is intentionally omitted
   * to avoid leaking secrets (tokens, file contents, env vars) through the trace,
   * which flows to hook handlers that may log or persist it. Callers needing the
   * actual input should read provider message history.
   */
  inputBytes?: number;
}

export interface SubagentToolResult {
  toolUseId: string;
  isError?: boolean;
  /**
   * `true` when the tool handler reduced its output to fit the model budget
   * (e.g. bash/grep output larger than ~100KB returned as a head+tail slice,
   * or a runaway killed at the multi-MB hard cap). Reflects the structured
   * `ToolResult.truncated` flag set by the handler — not the cosmetic 80-char
   * display preview clip. Parent agents use this to detect truncated tool
   * output without substring-scanning for a sentinel.
   */
  truncated?: boolean;
  sizeBytes?: number;
}

export interface SubagentTrace {
  toolCalls: SubagentToolCall[];
  toolResults: SubagentToolResult[];
  thinkingPresent: boolean;
  turnCount: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    /**
     * Billing-normalized counts SUMMED across every turn of this run (#3878).
     * The legacy fields above reflect the latest turn only (each `done`
     * overwrites them) and are kept unchanged for existing consumers.
     */
    billing?: BillingUsage;
    /**
     * Set on billing-only reports from a child that did NOT succeed (#3878).
     * When present, `onSubagentSucceeded` is firing for accounting purposes
     * only — the legacy success counters (`subagentCompletedCount`, running
     * tokens/cost) are NOT incremented. Consumers MUST check this field before
     * treating the callback as a success signal.
     */
    outcome?: 'failed' | 'cancelled';
  };
}

export function createEmptyTrace(): SubagentTrace {
  return { toolCalls: [], toolResults: [], thinkingPresent: false, turnCount: 0 };
}

export interface SubagentResult<T = unknown> extends Partial<CappedHandoff> {
  id: string;
  status: SubagentStatus;
  message?: Message;
  /** Parsed structured output (populated when `outputSchema` is provided and parse succeeds). */
  output?: T;
  /**
   * Failure cause. Set when `status === 'failed'` — either the runtime exception
   * thrown during execution, or a synthesized error describing a schema parse
   * failure (with the original ZodError attached as `cause` and surfaced via
   * `schemaError`).
   */
  error?: Error;
  /** Structured Zod parse failure, set alongside `error` on schema validation failures. */
  schemaError?: ZodError;
  /**
   * Partial output captured before a failure, timeout, or cancellation.
   * Populated opportunistically when the subagent could not finish but had produced
   * intermediate work worth surfacing. Parent agents may use this to recover, retry
   * with narrower scope, or route to a fallback.
   *
   * On the success path with a schema-typed subagent, this will be `T` (or absent).
   * On the failure path the value is always a raw `string` fragment — whatever
   * the assistant had streamed before the error interrupted execution. Typed as
   * `T | string` so consumers are not misled into treating the failure-path value
   * as a schema-validated `T`.
   */
  partialOutput?: T | string;
  /**
   * Fraction of work completed at the time of termination, in [0, 1].
   * Only meaningful when the subagent reports progress; absent otherwise.
   */
  completionPercent?: number;
  /** Execution trace: tool calls, tool results, thinking presence, and usage. */
  trace?: SubagentTrace;
  /**
   * Passive SIGNAL block parsed from the subagent's final message, when present
   * and well-formed. Non-authoritative v0 metadata — callers MUST NOT use this
   * to gate finalization, block tools, or alter control flow. Only set when the
   * message contained a valid SIGNAL block; absent otherwise.
   */
  signal?: Signal;
  /**
   * The provider's terminal stop reason for the subagent's final turn, when
   * known (e.g. `'end_turn'`, `'max_tokens'`). In particular,
   * `'tool_use_loop_capped'` means the tool-use iteration cap fired before the
   * child produced a final message — `message` may then be a synthetic
   * capped-partial marker rather than a real answer, so callers can use this
   * field to distinguish a capped partial from a genuine completion. Absent
   * when the provider reported no stop reason.
   */
  stopReason?: string;
  /**
   * D6 continuation chain metadata, stamped by the `agent` tool's chain wiring
   * on results delivered through the background registry (background and
   * promoted runs), so `join()` / registry readers see the chain id
   * structurally. Absent for runs dispatched without a continuation registry.
   */
  continuation?: {
    chainId: string;
    roundsCharged: number;
    maxRounds: number;
    continuations: number;
    maxContinuations: number;
    continuable: boolean;
  };
  /**
   * Human-readable notice describing a worktree setup step that failed or was
   * skipped for this node (e.g. a repo-declared setup script that exited
   * non-zero). Set by `dispatchDagNode` when the node ran with
   * `isolation:"worktree"` and `describeWorktreeSetupFailure` returned a
   * non-empty string. Surfaced here as a dedicated field so callers can act on
   * it regardless of whether `message.content` is a plain string — the
   * previous approach of prepending the notice to `content` silently dropped it
   * for `outputSchema` nodes and failed/cancelled nodes (#3660).
   */
  setupNotice?: string;
  /**
   * Set when the child ended its turn with an **Asking** terminal state,
   * yielding a question to the parent instead of completing. The parent should
   * answer and either continue the chain (via `continuation_chain_id`) or
   * re-dispatch a fresh agent with the child's summary and the answer.
   */
  needsInput?: {
    question: string;
    summary?: string;
    assumption?: string;
    onceAnswered?: string;
  };
  /**
   * Set when the child's final message reports it could NOT do the task — a
   * `Blocked` terminal state, or research-agent's
   * `scope_check: "requires implementation: …"` refusal — even though the run
   * settled `succeeded`. Consumers must not treat such a result as a completed
   * answer; see {@link annotateIfBlocked} in `result.blocked.ts`.
   */
  blocked?: SubagentBlocked;
}

/**
 * Parse the Asking terminal-state block from message content, if present.
 * Returns a `needsInput` value or `undefined`. Pure helper; exported for tests.
 */
export function detectNeedsInput(
  content: string,
): SubagentResult['needsInput'] | undefined {
  const ts = parseTerminalState(content);
  if (ts?.kind !== 'asking') return undefined;
  // SEC-2: require a parsed Question bullet. rawBody is child-controlled free
  // text (~8 KB) that would be injected into the parent's tool_result as an
  // authoritative question. Treat a missing Question bullet as a malformed
  // yield — return undefined so the caller sees no yield (#4297).
  if (ts.question === undefined) return undefined;
  return {
    question: ts.question,
    ...(ts.assumption !== undefined && { assumption: ts.assumption }),
    ...(ts.followup !== undefined && { onceAnswered: ts.followup }),
  };
}

/**
 * Build a SubagentResult from a successful message.
 * If an outputSchema is provided, attempts extraction and parsing.
 * When the message ends with an Asking terminal-state block the result is
 * tagged with `needsInput` and schema validation is bypassed (a yielding child
 * cannot also satisfy a schema).
 */
export function buildResultFromMessage<T>(
  id: string,
  status: SubagentStatus,
  message: Message,
  outputSchema: ZodType<T> | undefined,
  trace?: SubagentTrace,
  stopReason?: string,
): SubagentResult<T> {
  const sig = parseSignal(message.content);
  const signal = sig.ok ? sig.signal : undefined;

  // Detect Asking terminal state before schema validation: a yielding child
  // cannot satisfy an outputSchema, so skip validation when needsInput is set.
  // Invariant: extract text blocks rather than JSON.stringify — parseTerminalState
  // splits on '\n', and JSON.stringify produces single-line JSON that collapses
  // every block into one line, silently breaking detection for extended-thinking
  // models whose content is ContentBlock[] (#4297 SEC-1/F-C3).
  const contentStr = messageText(message.content);
  const needsInput = detectNeedsInput(contentStr);
  // A blocked child is tagged on every branch below. Unlike needsInput it does
  // NOT bypass schema validation: a refusal that fails the schema still fails
  // the run (as before), now with the blocked reason attached.
  const blocked = needsInput === undefined ? detectBlocked(contentStr) : undefined;
  const blockedField = blocked !== undefined ? { blocked } : {};

  if (!outputSchema || needsInput !== undefined) {
    return {
      id,
      status,
      message,
      ...cappedHandoffFields(message, stopReason),
      trace,
      ...(signal !== undefined && { signal }),
      ...(stopReason !== undefined && { stopReason }),
      ...(needsInput !== undefined && { needsInput }),
      ...blockedField,
    };
  }

  const candidate = extractStructuredOutput(message.content);
  const parsed = outputSchema.safeParse(candidate);
  if (parsed.success) {
    return {
      id,
      status,
      message,
      output: parsed.data,
      ...cappedHandoffFields(message, stopReason),
      trace,
      ...(signal !== undefined && { signal }),
      ...(stopReason !== undefined && { stopReason }),
      ...blockedField,
    };
  }

  return {
    id,
    status: 'failed',
    message,
    error: new Error(`structured output did not match schema: ${parsed.error.message}`, {
      cause: parsed.error,
    }),
    schemaError: parsed.error,
    ...cappedHandoffFields(message, stopReason),
    trace,
    ...(signal !== undefined && { signal }),
    ...(stopReason !== undefined && { stopReason }),
    ...blockedField,
  };
}

/**
 * Build a SubagentResult from a caught error.
 */
export function buildResultFromError<T>(
  id: string,
  status: SubagentStatus,
  err: unknown,
  trace?: SubagentTrace,
  stopReason?: string,
): SubagentResult<T> {
  const error = ensureError(err);
  return { id, status, error, trace, ...(stopReason !== undefined && { stopReason }) };
}

/**
 * Format a failed SubagentResult's status and error for inclusion in a thrown
 * error or log message. Returns the status string, optionally suffixed with
 * `: <error.message>` when a failure cause is attached.
 */
export function describeFailure(result: Pick<SubagentResult, 'status' | 'error'>): string {
  return `${result.status}${result.error ? `: ${result.error.message}` : ''}`;
}

/**
 * Error decorated with partial findings + subagent identity. Used by callers
 * that throw on subagent failure (e.g. `runSubagentDAG`) so downstream
 * surfaces — compose's `formatDAGResult`, error renderers — can extract the
 * partial output that would otherwise be dropped on the throw boundary.
 *
 * Mutates and returns the passed error so existing message / cause / stack
 * are preserved.
 */
export interface SubagentExecutionError extends Error {
  partialOutput?: unknown;
  subagentId?: string;
  /** Propagated from {@link SubagentResult.setupNotice} so compose's failure formatter can surface it. */
  setupNotice?: string;
}

export function attachSubagentContext(
  err: Error,
  context: { partialOutput?: unknown; subagentId?: string; setupNotice?: string },
): SubagentExecutionError {
  const wrapped = err as SubagentExecutionError;
  if (context.partialOutput !== undefined && context.partialOutput !== null) {
    wrapped.partialOutput = context.partialOutput;
  }
  if (context.subagentId !== undefined) {
    wrapped.subagentId = context.subagentId;
  }
  if (context.setupNotice !== undefined) {
    wrapped.setupNotice = context.setupNotice;
  }
  return wrapped;
}
