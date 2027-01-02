/**
 * Provider-neutral history compaction — the orchestration, prompt, and pure
 * transcript algorithms shared by every provider that can summarize its own
 * message history.
 *
 * # Why this lives in shared/
 *
 * Compaction decomposes into three concerns that separate cleanly:
 *
 *   1. Orchestration — bail-checks, boundary selection, summarize, splice,
 *      emit. Provider-agnostic; lives here in {@link runCompactionCore}.
 *   2. Representation — how a provider's message type flattens to text, which
 *      messages are "fresh user turns", how the synthetic preamble is shaped.
 *      Provider-specific; supplied via {@link CompactionOps}.
 *   3. The model call — turning a transcript into a summary. Already exists as
 *      each provider's one-shot completion primitive (`oneshot.ts`); injected
 *      as the `summarize` closure so no bespoke per-provider summarizer method
 *      is needed.
 *
 * Previously all three lived inside `anthropic-direct/compact.ts`, which is why
 * compaction was Anthropic-only. Lifting concerns (1) and the generic form of
 * the (2) algorithms here — parameterized over a provider `CompactionOps<M>` —
 * lets any provider gain compaction by implementing a small ops object and
 * passing its existing one-shot as `summarize`. Mirrors the earlier lift of
 * threshold logic into `shared/auto-compact.ts`.
 *
 * Invariant: a cut never splits a tool round (a `tool_use`/`tool_call` and its
 * matching result travel together), and the tail it keeps can follow the
 * synthetic `[user_summary, assistant_ack]` preamble. `compaction.boundary.ts`
 * enforces this by cutting only at a fresh user message or, inside a turn, at
 * an assistant message with that turn's user messages carried in between.
 *
 * @module agent/providers/shared/compaction
 */

import { env } from '../../../config/env.js';
import type { ProviderCompactResult } from '../../provider.js';
import { errorMessage } from '../../../utils/errors.js';
import { withTransientRetry, type RetryInfo } from './transient-retry.js';
import { capTranscriptForSummarizer } from './compaction.summarizer-input.js';
import { DEFAULT_COMPACT_SHRINK_THRESHOLD, planCompactionCut } from './compaction.boundary.js';

// Where a pass cuts history lives in a sibling module; re-exported so existing
// importers resolve unchanged.
export {
  DEFAULT_COMPACT_SHRINK_THRESHOLD,
  IMAGE_SIZE_CHARS,
  findCompactionBoundary,
  findCompactionBoundaryAdaptive,
  planCompactionCut,
} from './compaction.boundary.js';

// The summarizer prompt, wrapper, output budget, excerpt helper, and input cap
// live in a sibling module; re-exported so existing importers resolve unchanged.
export {
  COMPACT_SUMMARY_MAX_TOKENS,
  COMPACT_SYSTEM_PROMPT,
  TOOL_ARGS_EXCERPT_CHARS,
  TOOL_RESULT_EXCERPT_CHARS,
  capTranscriptForSummarizer,
  excerptHeadTail,
  summarizerInputCharBudget,
  wrapTranscriptForSummary,
} from './compaction.summarizer-input.js';

/** Default header the summary message uses to flag itself in history. */
export const COMPACT_SUMMARY_HEADER = '[Compacted summary of earlier conversation]';

/** Default acknowledgement the synthetic assistant turn returns. */
export const COMPACT_ACK_TEXT = 'Acknowledged. Continuing from the summary above.';

/**
 * Appended to the summary when it covers part of the turn whose user messages
 * follow it, so the model does not take them for a new request.
 */
export const COMPACT_IN_TURN_NOTE =
  '[The user messages that follow were already being worked on. The summary above includes that work: '
  + 'continue from it, and do not repeat actions it reports as done.]';

/** Replaces {@link COMPACT_IN_TURN_NOTE} once the user rewinds past those messages. */
export const COMPACT_WITHDRAWN_NOTE =
  '[The user withdrew the request that the latest work above belongs to, and will send another. '
  + 'That work may already have taken effect. Do not continue it unless asked.]';

/** Replaces {@link COMPACT_IN_TURN_NOTE} when the user rewinds past only the later ones. */
export const COMPACT_PARTLY_WITHDRAWN_NOTE =
  '[The user messages that follow were already being worked on, but the user withdrew what they sent after them. '
  + 'The summary above may include those withdrawn instructions and work done for them, which may already have '
  + 'taken effect. Do not follow or continue them unless asked.]';

/** Wall-clock ceiling for a single summarization call (guardrail). */
export const DEFAULT_COMPACT_TIMEOUT_MS = 60_000;

/** Default number of trailing fresh-user turns kept uncompacted. */
export const DEFAULT_COMPACT_KEEP_LAST_TURNS = 2;

/**
 * How many trailing fresh user turns to keep uncompacted.
 * `AFK_COMPACT_KEEP_LAST_TURNS` overrides the default.
 */
export function readKeepLastN(): number {
  const raw = env.AFK_COMPACT_KEEP_LAST_TURNS;
  if (raw !== undefined && raw.length > 0) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_COMPACT_KEEP_LAST_TURNS;
}

/**
 * Fullness fraction at/above which the keep-window may shrink so a
 * short-but-full session can still be compacted. `AFK_COMPACT_SHRINK_FRACTION`
 * overrides it; values outside (0, 1) exclusive fall back to `fallback`.
 */
export function readShrinkFraction(fallback: number = DEFAULT_COMPACT_SHRINK_THRESHOLD): number {
  const raw = env.AFK_COMPACT_SHRINK_FRACTION;
  if (raw !== undefined && raw.length > 0) {
    const n = Number.parseFloat(raw);
    if (Number.isFinite(n) && n > 0 && n < 1) return n;
  }
  return fallback;
}

/**
 * Default byte threshold (content length) at/above which a `tool_result` block
 * becomes a microcompaction candidate. Small results (a short shell exit line, a
 * one-line file edit ack) are cheap to keep and carry high signal, so they are
 * left intact; only fat payloads (a 40 KB file read, a giant grep dump) are worth
 * clearing. Overridable via `AFK_MICROCOMPACT_TOOL_RESULT_BYTES`.
 */
export const DEFAULT_MICROCOMPACT_TOOL_RESULT_BYTES = 2_048;

/**
 * Default number of most-recent `tool_result` blocks microcompaction keeps
 * intact regardless of size. The agent is usually reasoning over the freshest
 * few tool outputs, so clearing those would erase the context it is actively
 * using. Older results are the safe ones to trim. Overridable via
 * `AFK_MICROCOMPACT_KEEP_LAST`.
 */
export const DEFAULT_MICROCOMPACT_KEEP_LAST = 4;

/**
 * Tool names whose results carry pre-compressed subagent findings and should
 * be cleared at a higher byte threshold than ordinary tool results. These
 * tools return synthesized, already-distilled output from child agents --
 * clearing them destroys irreplaceable knowledge that cannot be re-derived
 * without re-dispatching.
 */
export const DELEGATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'agent', 'compose', 'skill',
]);

/**
 * Default byte threshold for delegation tool results (agent/compose/skill).
 * Set at 16KB (vs 2KB for ordinary tool results) because delegation results
 * are already compressed by the child agent's handoff contract, carry high
 * information density, and are expensive to re-derive. Overridable via
 * `AFK_MICROCOMPACT_DELEGATION_BYTES`.
 */
export const DEFAULT_MICROCOMPACT_DELEGATION_BYTES = 16_384;

/**
 * Sentinel that marks a `tool_result` whose content microcompaction already
 * cleared. Detection of this exact prefix is what makes the pass IDEMPOTENT: a
 * second run skips any block whose content already starts with it, so bytes are
 * never double-counted and an already-cleared block is never re-cleared.
 */
export const MICROCOMPACT_PLACEHOLDER_SENTINEL = '[tool result cleared to reclaim context';

/**
 * Build the placeholder string that replaces a cleared `tool_result`'s content.
 * Carries a hint of how many bytes were reclaimed so a human reading the
 * transcript understands what happened. Always begins with
 * {@link MICROCOMPACT_PLACEHOLDER_SENTINEL} so {@link isMicrocompactPlaceholder}
 * can recognise it on a later pass.
 */
export function buildMicrocompactPlaceholder(bytes: number): string {
  return `${MICROCOMPACT_PLACEHOLDER_SENTINEL} — was ${bytes} bytes]`;
}

/** True when `text` is (or begins with) a microcompaction placeholder. */
export function isMicrocompactPlaceholder(text: string): boolean {
  return text.startsWith(MICROCOMPACT_PLACEHOLDER_SENTINEL);
}

/**
 * Provider-neutral handle to one `tool_result` unit inside a message array. The
 * shape of a tool result differs per provider — an Anthropic `tool_result`
 * content block nested in a `role:'user'` message vs. a whole OpenAI
 * `role:'tool'` message — so {@link microcompactToolResults} never touches the
 * raw structure directly; it walks these handles instead. `clear()` is the ONLY
 * mutation and it replaces content in place, preserving the block/message and
 * its id so the tool_use/tool_result pairing the Messages API requires is never
 * disturbed.
 */
export interface ToolResultRef {
  /** Current content length in bytes (UTF-8) — the selection/threshold metric. */
  byteLength: number;
  /** True when this result's content is already a microcompaction placeholder. */
  isPlaceholder: boolean;
  /**
   * Replace this result's content in place with `placeholder`. Must NOT remove
   * the block/message or alter its id — only swap the content payload.
   */
  clear(placeholder: string): void;
  /**
   * Name of the tool that produced this result. Set by the provider's
   * {@link MicrocompactOps.listToolResults} when it can correlate the
   * tool_result to its originating tool_use/tool_call. Used by
   * {@link microcompactToolResults} to apply a higher clearing threshold
   * to delegation tool results (agent, compose, skill) whose content carries
   * pre-compressed subagent findings that are expensive to re-derive.
   * Absent when the correlation cannot be established (defensive).
   */
  toolName?: string;
  /**
   * Index of the message holding this result in the array passed to
   * {@link MicrocompactOps.listToolResults}. Lets
   * {@link microcompactToolResults} report `firstClearedIndex` so the message
   * journal can re-sync the in-place edits (docs/message-journal.md).
   */
  messageIndex?: number;
}

/**
 * Provider primitive for microcompaction: enumerate the `tool_result` units in a
 * message array in transcript order (oldest first). Each returned
 * {@link ToolResultRef} exposes its byte size, whether it is already a
 * placeholder, and an in-place `clear()` mutator. Pure w.r.t. iteration — reading
 * the list has no side effects; only `ref.clear()` mutates.
 */
export interface MicrocompactOps<M> {
  listToolResults(messages: ReadonlyArray<M>): ToolResultRef[];
}

/** Options for {@link microcompactToolResults}. */
export interface MicrocompactOptions {
  /** Byte threshold; results with `byteLength < thresholdBytes` are never cleared. */
  thresholdBytes?: number;
  /** Keep this many of the most-recent tool_result blocks intact regardless of size. */
  keepLast?: number;
  /**
   * Byte threshold for delegation tool results (agent/compose/skill). These
   * results carry pre-compressed subagent findings that are expensive to
   * re-derive. A ref whose {@link ToolResultRef.toolName} is in
   * {@link DELEGATION_TOOL_NAMES} uses this threshold instead of
   * {@link thresholdBytes}. Defaults to
   * {@link DEFAULT_MICROCOMPACT_DELEGATION_BYTES} (16KB).
   */
  delegationThresholdBytes?: number;
}

/** Outcome of one {@link microcompactToolResults} pass. */
export interface MicrocompactResult {
  /** Number of `tool_result` blocks whose content was replaced by a placeholder. */
  blocksCleared: number;
  /** Total content bytes reclaimed (sum of pre-clear byte lengths minus placeholders). */
  bytesReclaimed: number;
  /** Total `tool_result` blocks seen (cleared, kept-recent, already-placeholder, or below threshold). */
  blocksScanned: number;
  /**
   * Message index of the earliest block cleared in THIS pass (from
   * {@link ToolResultRef.messageIndex}); absent when nothing was cleared or
   * the provider did not supply indices.
   */
  firstClearedIndex?: number;
}

/**
 * Deterministically reclaim context by clearing large/old `tool_result` block
 * CONTENT in place — no LLM call, no message removal. This is the pass that lets
 * a single-turn-but-full session (all its tool exchanges inside the one kept
 * turn, where turn-granular summarization cannot reach) still shed the bytes that
 * filled the window.
 *
 * Algorithm:
 *   1. Enumerate every `tool_result` unit via `ops.listToolResults` (oldest
 *      first).
 *   2. Protect the most-recent `keepLast` blocks — the agent is usually
 *      reasoning over the freshest tool outputs, so those stay intact.
 *   3. Among the remaining (older) blocks, clear those whose content is at/above
 *      `thresholdBytes`, LARGEST FIRST, replacing content with a short
 *      placeholder that records the reclaimed byte count.
 *   4. Skip any block already carrying the placeholder sentinel — this is what
 *      makes a second pass a no-op (IDEMPOTENT).
 *
 * Invariants (a violation breaks the Anthropic/OpenAI Messages API contract):
 *   - Never removes a `tool_use` or a `tool_result`; only swaps a result's
 *     CONTENT for a placeholder. Every tool_use keeps its matching tool_result
 *     at the same position/id.
 *   - No model call — a pure array/content transform.
 *   - Selection does NOT depend on the fresh-user-turn boundary, so it works at
 *     any turn count including one.
 *
 * Mutates the underlying messages in place through `ref.clear()`. Returns the
 * counts for the caller's UX/telemetry. When nothing qualifies, returns
 * `blocksCleared: 0, bytesReclaimed: 0` and mutates nothing.
 */
export function microcompactToolResults<M>(
  messages: ReadonlyArray<M>,
  ops: MicrocompactOps<M>,
  opts: MicrocompactOptions = {},
): MicrocompactResult {
  const thresholdBytes = opts.thresholdBytes ?? DEFAULT_MICROCOMPACT_TOOL_RESULT_BYTES;
  const delegationThresholdBytes = opts.delegationThresholdBytes ?? DEFAULT_MICROCOMPACT_DELEGATION_BYTES;
  const keepLast = Math.max(0, opts.keepLast ?? DEFAULT_MICROCOMPACT_KEEP_LAST);

  const refs = ops.listToolResults(messages);
  const blocksScanned = refs.length;
  if (blocksScanned === 0) {
    return { blocksCleared: 0, bytesReclaimed: 0, blocksScanned };
  }

  // Protect the most-recent `keepLast` results: everything at index
  // >= (length - keepLast) is off-limits. The rest (older) are candidates.
  const protectedFrom = Math.max(0, refs.length - keepLast);
  // Delegation tool results (agent/compose/skill) carry pre-compressed
  // subagent findings that are expensive to re-derive. Apply a higher byte
  // threshold to these so they survive microcompaction longer than ordinary
  // tool results (file reads, shell output, grep dumps).
  const candidates = refs
    .slice(0, protectedFrom)
    .filter((ref) => {
      if (ref.isPlaceholder) return false;
      const isDelegation = ref.toolName !== undefined && DELEGATION_TOOL_NAMES.has(ref.toolName);
      const effectiveThreshold = isDelegation ? delegationThresholdBytes : thresholdBytes;
      return ref.byteLength >= effectiveThreshold;
    });

  // Largest first so the biggest window-fillers are reclaimed with priority;
  // tie-break is irrelevant since every candidate is cleared in a single pass.
  candidates.sort((a, b) => b.byteLength - a.byteLength);

  let blocksCleared = 0;
  let bytesReclaimed = 0;
  let firstClearedIndex: number | undefined;
  for (const ref of candidates) {
    if (ref.messageIndex !== undefined && (firstClearedIndex === undefined || ref.messageIndex < firstClearedIndex)) {
      firstClearedIndex = ref.messageIndex;
    }
    const placeholder = buildMicrocompactPlaceholder(ref.byteLength);
    const before = ref.byteLength;
    ref.clear(placeholder);
    // Net reclaim = original content bytes minus the placeholder we wrote back.
    bytesReclaimed += Math.max(0, before - byteLengthOf(placeholder));
    blocksCleared += 1;
  }

  return { blocksCleared, bytesReclaimed, blocksScanned, ...(firstClearedIndex !== undefined ? { firstClearedIndex } : {}) };
}

/** UTF-8 byte length of a string — the metric microcompaction thresholds on. */
export function byteLengthOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Parse the microcompaction env strings into a validated
 * {@link MicrocompactOptions}. Pure (no `process.env` read) so it unit-tests
 * without touching the environment — each provider handler reads
 * `AFK_MICROCOMPACT_TOOL_RESULT_BYTES` / `AFK_MICROCOMPACT_KEEP_LAST` /
 * `AFK_MICROCOMPACT_DELEGATION_BYTES` through `config/env.ts` and passes
 * the raw strings here.
 *
 *   - `rawBytes`: a finite integer `>= 1` overrides the threshold; anything else
 *     falls back to {@link DEFAULT_MICROCOMPACT_TOOL_RESULT_BYTES}.
 *   - `rawKeepLast`: a finite integer `>= 0` overrides keepLast (0 = protect
 *     nothing); anything else falls back to {@link DEFAULT_MICROCOMPACT_KEEP_LAST}.
 *   - `rawDelegationBytes`: a finite integer `>= 1` overrides the delegation
 *     threshold; anything else falls back to
 *     {@link DEFAULT_MICROCOMPACT_DELEGATION_BYTES}.
 */
export function resolveMicrocompactOptions(
  rawBytes: string | undefined,
  rawKeepLast: string | undefined,
  rawDelegationBytes?: string | undefined,
): Required<MicrocompactOptions> {
  let thresholdBytes = DEFAULT_MICROCOMPACT_TOOL_RESULT_BYTES;
  if (rawBytes !== undefined && rawBytes.length > 0) {
    const n = Number.parseInt(rawBytes, 10);
    if (Number.isFinite(n) && n >= 1) thresholdBytes = n;
  }
  let keepLast = DEFAULT_MICROCOMPACT_KEEP_LAST;
  if (rawKeepLast !== undefined && rawKeepLast.length > 0) {
    const n = Number.parseInt(rawKeepLast, 10);
    if (Number.isFinite(n) && n >= 0) keepLast = n;
  }
  let delegationThresholdBytes = DEFAULT_MICROCOMPACT_DELEGATION_BYTES;
  if (rawDelegationBytes !== undefined && rawDelegationBytes.length > 0) {
    const n = Number.parseInt(rawDelegationBytes, 10);
    if (Number.isFinite(n) && n >= 1) delegationThresholdBytes = n;
  }
  return { thresholdBytes, keepLast, delegationThresholdBytes };
}

/**
 * Provider-specific message-representation primitives. Pure — no I/O, no SDK
 * client, no logging — so they unit-test without a network. Everything a
 * provider must supply to participate in compaction lives here; the generic
 * algorithms below are written against this interface.
 */
export interface CompactionOps<M> {
  /**
   * True when `msg` is a real user turn (not a tool-result follow-up the loop
   * synthesized). The boundary walk counts only these.
   */
  isFreshUserTurn(msg: M): boolean;
  /**
   * Render one message as a plain-text transcript block, including its speaker
   * label. Tool calls/results are flattened to compact markers; images and
   * other non-text blocks are elided to short placeholders. Multi-line output
   * is fine — {@link renderTranscript} joins blocks with blank lines.
   */
  renderMessage(msg: M): string;
  /**
   * Build the synthetic preamble spliced in front of the kept tail: a user
   * message carrying the summary and an assistant acknowledgement, in the
   * provider's own message shape.
   */
  buildPreamble(summaryText: string): [userSummary: M, assistantAck: M];
  /** Approximate character count of a message's content (for the saved-tokens estimate). */
  countChars(msg: M): number;
  /**
   * True when `msg` is a real assistant message (not a bridge), i.e. a tool round (or a final
   * answer) starts here. A kept tail may begin at one without orphaning a tool
   * result, because every result follows the assistant message that asked for it.
   */
  isRoundStart(msg: M): boolean;
  /** True for a filler message that history repair put between two messages of one role. */
  isBridge?(msg: M): boolean;
  /**
   * User text stored inside a tool-result message, as its own user message.
   * Omit it when the provider always stores user text separately.
   */
  queuedUserText?(msg: M): M | undefined;
  /** Uncapped size of a message ({@link IMAGE_SIZE_CHARS} per image), for deciding how much a cut frees. */
  sizeChars(msg: M): number;
}

/** Render a slice of messages as a plain-text transcript for the summarizer. */
export function renderTranscript<M>(
  messages: ReadonlyArray<M>,
  ops: CompactionOps<M>,
): string {
  const blocks: string[] = [];
  for (const msg of messages) blocks.push(ops.renderMessage(msg));
  return blocks.join('\n\n').trim();
}

/**
 * Splice in the synthetic preamble. Returns a new array; the caller decides
 * whether to assign it back to the provider's mutable history slot.
 *
 * `pinned` holds the user messages of a turn the boundary cuts through (see
 * {@link planCompactionCut}). They go between the preamble and the tail as the
 * same objects, and the summary says they are already being worked on.
 */
export function applyCompaction<M>(
  messages: ReadonlyArray<M>,
  boundary: number,
  summaryText: string,
  ops: CompactionOps<M>,
  pinned: ReadonlyArray<M> = [],
): M[] {
  const text = pinned.length > 0 ? summaryText + '\n\n' + COMPACT_IN_TURN_NOTE : summaryText;
  const [summary, ack] = ops.buildPreamble(text);
  return [summary, ack, ...pinned, ...messages.slice(boundary)];
}

/**
 * Estimate input tokens saved by replacing `[0, boundary)` with the synthetic
 * preamble. Rough char/4 heuristic — good enough for a UX hint, not billing.
 */
export function estimateTokensSaved<M>(
  before: ReadonlyArray<M>,
  boundary: number,
  summaryText: string,
  ops: CompactionOps<M>,
): number {
  let droppedChars = 0;
  for (const msg of before.slice(0, boundary)) droppedChars += ops.countChars(msg);
  const addedChars = COMPACT_SUMMARY_HEADER.length + 2 + summaryText.length + COMPACT_ACK_TEXT.length;
  const delta = Math.max(0, droppedChars - addedChars);
  return Math.round(delta / 4);
}

/** Success payload handed to {@link CompactionCoreDeps.onSuccess} for witness emit. */
export interface CompactionSuccess<M> {
  /** Messages `[0, boundary)` that were summarized away (pre-splice). */
  olderSlice: M[];
  /** The generated summary text. */
  summary: string;
  /** Count of kept-tail messages (messagesBefore - boundary). */
  keptTailCount: number;
  /** The keepLastN config that produced this boundary. */
  keepLastN: number;
  messagesBefore: number;
  messagesAfter: number;
  tokensSavedEstimate: number;
  /** UTF-16 code units omitted by the transcript cap (not per-tool excerpts). */
  summarizerInputCharsDropped: number;
}

/** Injected collaborators for {@link runCompactionCore}. */
export interface CompactionCoreDeps<M> {
  /** The provider's mutable running-history array. Mutated in place on success. */
  messages: M[];
  ops: CompactionOps<M>;
  keepLastN: number;
  /**
   * Context-window fullness fraction (0–1) at compaction time. When the
   * turn-count keep-window yields nothing to summarize but this is at/above
   * {@link CompactionCoreDeps.shrinkAtFraction}, the keep-window is relaxed
   * toward 1 turn so a short-but-full session can still be compacted (see
   * {@link findCompactionBoundaryAdaptive}). Defaults to `0` (unknown usage →
   * never shrink, i.e. legacy turn-count-only behavior).
   */
  usedFraction?: number;
  /**
   * Fullness fraction at/above which the keep-window may shrink. Defaults to
   * {@link DEFAULT_COMPACT_SHRINK_THRESHOLD}.
   */
  shrinkAtFraction?: number;
  /**
   * Turn a plain-text transcript into a summary. Backed by the provider's own
   * one-shot completion primitive. Rejection (rate limit, network, abort) is
   * caught by the core and reported as a typed no-op reason.
   */
  summarize(transcript: string): Promise<string>;
  /** True if the surrounding turn/abort scope was cancelled — reclassifies a failure as `aborted`. */
  isAborted(): boolean;
  /** Cancel the in-flight summarize request when the timeout guardrail fires. */
  abortInFlight?(): void;
  /** Guardrail ceiling for the summarize call. Defaults to {@link DEFAULT_COMPACT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Character cap on the transcript string sent to `summarize`, normally
   * {@link summarizerInputCharBudget} of the resolved summarizer model. Over
   * the cap the middle is dropped (with a marker); the opening and the newest
   * text are kept. Never affects the
   * `olderSlice` handed to `onSuccess`. Omitted means no cap.
   */
  summarizerInputMaxChars?: number;
  /** Fired after a successful in-place splice, for witness-layer emit. */
  onSuccess?(info: CompactionSuccess<M>): void;
  /**
   * Called once per transient-retry of the summarize call (after the failed
   * attempt, before the backoff wait). Route to the witness trace as a
   * `connection_retry` session_phase event. Fire-and-forget — errors here are
   * not caught.
   */
  onRetry?(info: RetryInfo): void;
  /**
   * Called once when the retry budget is fully exhausted (all maxRetries
   * attempts have been made and the last error is about to be rethrown). Route
   * to the witness trace as a `connection_retry_exhausted` session_phase event.
   * Fire-and-forget — errors here are not caught. Not called when the loop
   * exits early due to abort, shouldStop, or a non-transient error.
   */
  onExhausted?(info: RetryInfo): void;
  /**
   * Injected sleep function for tests. When omitted, defaults to the real
   * `sleepWithAbort`. Lets unit tests fast-forward through backoff waits
   * without fake timers.
   */
  retrySleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Abort signal for the surrounding compaction scope. When provided, threads
   * through to `withTransientRetry` so a `sleepWithAbort` backoff wait is
   * interrupted immediately on `session.close()` or `/interrupt` rather than
   * blocking teardown for up to the full backoff duration.
   */
  signal?: AbortSignal;
}

/**
 * Run the provider-agnostic core of one compaction pass: locate the boundary,
 * render + summarize the older slice, and splice the synthetic preamble in
 * place of it. Provider-specific pre-flight (session-closed / turn-in-flight
 * checks, abort-scope setup) stays in the caller; this owns the algorithm and
 * the safety guardrails.
 *
 * Guardrails (never corrupt live history on a bad summary):
 *   - the summarize call is bounded by `timeoutMs`; a timeout cancels the
 *     in-flight request (`abortInFlight`) and returns a typed no-op;
 *   - any rejection is caught and mapped to `aborted` (when `isAborted()`) or
 *     `summarization-failed: <msg>` — history is left untouched;
 *   - an empty/whitespace summary is refused (`empty-summary`) rather than
 *     spliced, so a flaky model can never blank out the conversation.
 *
 * Mutates `messages` in place ONLY on the success path. Every failure path
 * (too-short, nothing-to-summarize, aborted, timeout, failed, empty) leaves
 * `messages` byte-for-byte unchanged.
 */
export async function runCompactionCore<M>(
  deps: CompactionCoreDeps<M>,
): Promise<ProviderCompactResult> {
  const { messages, ops, keepLastN, summarize, isAborted } = deps;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_COMPACT_TIMEOUT_MS;
  const messagesBefore = messages.length;
  const unchanged = { messagesBefore, messagesAfter: messagesBefore } as const;

  const { boundary, pinned } = planCompactionCut(
    messages,
    keepLastN,
    ops,
    deps.usedFraction ?? 0,
    deps.shrinkAtFraction ?? DEFAULT_COMPACT_SHRINK_THRESHOLD,
  );
  if (boundary < 0) {
    return { compacted: false, reason: 'history-too-short', ...unchanged };
  }
  if (boundary === 0) {
    // Kept tail starts at message 0 — the whole history is within the keep
    // window, so there is nothing older to summarize.
    return { compacted: false, reason: 'nothing-to-summarize', ...unchanged };
  }
  if (isAborted()) {
    return { compacted: false, reason: 'aborted', ...unchanged };
  }

  const olderSlice = messages.slice(0, boundary);
  // The cap bounds only the summarizer input; olderSlice stays whole for the
  // witness archive in onSuccess.
  const { transcript, charsDropped } = capTranscriptForSummarizer(renderTranscript(olderSlice, ops), deps.summarizerInputMaxChars);

  // `timedOut` is set when the timeout fires (before `abortInFlight()`) and
  // feeds the retry loop's `shouldStop`, so a retry waiting in backoff never
  // launches another summarize after the core has given up. The catch block's
  // timeout-vs-abort classification is unchanged (CompactionTimeoutError first).
  let timedOut = false;
  let summary: string;
  try {
    // Invariant: the retry loop runs INSIDE withTimeout so backoff shares the
    // 60s compaction budget. `shouldStop` is checked before each wait so neither
    // a timeout nor an abort can launch another attempt after the core gives up.
    const retryingAttempt = () => withTransientRetry(
      () => summarize(transcript),
      {
        shouldStop: () => timedOut || isAborted(),
        onRetry: deps.onRetry,
        onExhausted: deps.onExhausted,
        ...(deps.retrySleep !== undefined ? { sleep: deps.retrySleep } : {}),
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      },
    );
    summary = await withTimeout(retryingAttempt(), timeoutMs, () => {
      timedOut = true;
      deps.abortInFlight?.();
    });
  } catch (err) {
    // A timeout fires abortInFlight() to cancel the request, which in the real
    // provider wiring also trips the shared abort signal — so check the timeout
    // sentinel BEFORE isAborted(), or a genuine timeout would be misreported as
    // a user-initiated 'aborted'.
    //
    // We check `timedOut` BEFORE `instanceof CompactionTimeoutError` because
    // abortInFlight() may cause the in-flight request to throw an AbortError
    // rather than a CompactionTimeoutError — `timedOut` is the authoritative
    // sentinel regardless of the error shape.
    if (timedOut || err instanceof CompactionTimeoutError) {
      const msg = err instanceof CompactionTimeoutError ? err.message : errorMessage(err);
      return { compacted: false, reason: 'summarization-failed: ' + msg, ...unchanged };
    }
    if (isAborted()) {
      return { compacted: false, reason: 'aborted', ...unchanged };
    }
    const msg = errorMessage(err);
    return { compacted: false, reason: 'summarization-failed: ' + msg, ...unchanged };
  }

  if (summary.trim().length === 0) {
    return { compacted: false, reason: 'empty-summary', ...unchanged };
  }

  const removed = pinned.length > 0 ? olderSlice.filter((m) => !pinned.includes(m)) : olderSlice;
  const tokensSavedEstimate = estimateTokensSaved(removed, removed.length, summary, ops);
  const newMessages = applyCompaction(messages, boundary, summary, ops, pinned);
  // Splice in place so the provider's history reference stays stable.
  messages.splice(0, messages.length, ...newMessages);
  const messagesAfter = messages.length;

  deps.onSuccess?.({
    olderSlice,
    summary,
    keptTailCount: messagesBefore - boundary,
    keepLastN,
    messagesBefore,
    messagesAfter,
    tokensSavedEstimate,
    summarizerInputCharsDropped: charsDropped,
  });

  return { compacted: true, messagesBefore, messagesAfter, tokensSavedEstimate };
}

/** Timeout sentinel distinct from any provider/SDK error. */
class CompactionTimeoutError extends Error {
  constructor(ms: number) {
    super(`summarization timed out after ${ms}ms`);
    this.name = 'CompactionTimeoutError';
  }
}

/**
 * Race a promise against a timeout. On timeout, invoke `onTimeout` (to cancel
 * the in-flight request) and reject with {@link CompactionTimeoutError}. The
 * timer is always cleared so the event loop is not held open.
 */
async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout?.();
      } finally {
        reject(new CompactionTimeoutError(ms));
      }
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
