/**
 * OpenAI-compatible history compaction: the `CompactionOps<OpenAIMessage>`
 * implementation plus a thin handler that routes through the provider-neutral
 * {@link runCompactionCore}.
 *
 * This is the OpenAI counterpart to `anthropic-direct/compact.ts`. All the
 * orchestration, guardrails, prompt, and generic algorithms live in
 * `shared/compaction.ts`; this file supplies only the OpenAI message
 * representation and wires the session's own one-shot completion as the
 * summarizer.
 *
 * # Boundary invariant (OpenAI tool-round shape)
 *
 * OpenAI stores a tool round as `assistant{ tool_calls[] }` followed by one or
 * more `role:'tool'` result messages (each carrying a `tool_call_id` that MUST
 * match an id on the preceding assistant turn, or the API rejects the next
 * request with HTTP 400 — see `query/dispatch-append.ts`). A "fresh user turn"
 * is therefore simply `role:'user'` — tool results are `role:'tool'`, distinct.
 * Landing the kept tail on a `role:'user'` message guarantees the tail never
 * *starts* with an orphaned `role:'tool'` (its assistant turn would have been
 * summarized away), so the 400 is structurally impossible. A vision
 * image-followup (a synthetic `role:'user'` pushed after tool results) can make
 * a boundary mildly suboptimal but never invalid.
 *
 * @module agent/providers/openai-compatible/compact
 */
import { env } from '../../../config/env.js';
import type { ProviderCompactResult } from '../../provider.js';
import { emitCompaction } from '../../trace/emit.js';
import { traceTransientRetry, traceExhaustedRetry } from '../shared/transient-retry.trace.js';
import { DEFAULT_TRANSIENT_MAX_RETRIES } from '../shared/transient-retry.js';
import type { TraceSink } from '../../trace/index.js';
import type { CompactionTrigger } from '../../trace/types.compaction.js';
import {
  COMPACT_ACK_TEXT,
  COMPACT_SUMMARY_HEADER,
  TOOL_ARGS_EXCERPT_CHARS,
  TOOL_RESULT_EXCERPT_CHARS,
  byteLengthOf,
  excerptHeadTail,
  isMicrocompactPlaceholder,
  microcompactToolResults as sharedMicrocompactToolResults,
  readKeepLastN,
  readShrinkFraction,
  resolveMicrocompactOptions,
  runCompactionCore,
  type CompactionOps,
  type MicrocompactOps,
  type MicrocompactOptions,
  type MicrocompactResult,
  type ToolResultRef,
} from '../shared/compaction.js';

// Re-export for callers (e.g. query.ts) that still import from this module.
export { readShrinkFraction };
import type { OpenAIMessage } from './messages.js';

/** Read the `tool_calls` array off an assistant message, or return `undefined`. */
function toolCallsOf(msg: OpenAIMessage): OpenAIMessage['tool_calls'] {
  return Array.isArray(msg.tool_calls) ? msg.tool_calls : undefined;
}


/** True for real user input. Tool results are `role:'tool'`, not `'user'`. */
export function isFreshUserTurn(msg: OpenAIMessage): boolean {
  return msg.role === 'user';
}

/** Render one OpenAI message as a transcript block (speaker + flattened content). */
function renderMessage(msg: OpenAIMessage): string {
  const speaker =
    msg.role === 'user'
      ? 'User'
      : msg.role === 'assistant'
        ? 'Assistant'
        : msg.role === 'tool'
          ? 'Tool result'
          : 'System';
  const lines: string[] = [speaker + ':'];

  // Tool-result content is excerpted head-and-tail (errors and final results
  // sit at the end); user/assistant prose is rendered whole.
  // For tool messages with array content, join all text parts first and excerpt
  // the joined string once — matching the Anthropic renderer's behaviour and
  // ensuring a multi-part result is bounded to TOOL_RESULT_EXCERPT_CHARS total,
  // not N × TOOL_RESULT_EXCERPT_CHARS.
  if (typeof msg.content === 'string') {
    if (msg.content.length > 0) {
      const text = msg.role === 'tool' ? excerptHeadTail(msg.content, TOOL_RESULT_EXCERPT_CHARS) : msg.content;
      lines.push(text);
    }
  } else if (Array.isArray(msg.content)) {
    if (msg.role === 'tool') {
      // Collect all text parts, join with newline to preserve part boundaries,
      // then excerpt once — matching the Anthropic renderer and bounding the
      // total to TOOL_RESULT_EXCERPT_CHARS regardless of part count.
      const joined = msg.content
        .filter((p) => p.type === 'text')
        .map((p) => (p as { type: 'text'; text: string }).text)
        .join('\n');
      if (joined.length > 0) lines.push(excerptHeadTail(joined, TOOL_RESULT_EXCERPT_CHARS));
      // Retain a placeholder for image parts so image-only or mixed arrays
      // don't silently render as an empty body.
      for (const p of msg.content) {
        if (p.type === 'image_url') lines.push('[image]');
      }
    } else {
      for (const part of msg.content) {
        if (part.type === 'text') lines.push((part as { type: 'text'; text: string }).text);
        else if (part.type === 'image_url') lines.push('[image]');
      }
    }
  }

  const toolCalls = toolCallsOf(msg);
  if (toolCalls) {
    for (const tc of toolCalls) {
      const name = tc.function.name;
      const args = excerptHeadTail(tc.function.arguments, TOOL_ARGS_EXCERPT_CHARS);
      lines.push(`[tool call: ${name} ${args}]`);
    }
  }
  return lines.join('\n');
}

/** Approximate content-character count for one message (saved-tokens estimate). */
function countChars(msg: OpenAIMessage): number {
  let total = 0;
  if (typeof msg.content === 'string') {
    total += msg.content.length;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part.type === 'text') total += part.text.length;
    }
  }
  const toolCalls = toolCallsOf(msg);
  if (toolCalls) {
    for (const tc of toolCalls) {
      total += tc.function.name.length + tc.function.arguments.length;
    }
  }
  return total;
}

/**
 * Byte length of an OpenAI `role:'tool'` message's content: a string is measured
 * directly; a content-part array sums its `text` parts (image parts ignored —
 * they are not the byte hogs and clearing them is out of scope).
 */
function toolMessageContentBytes(content: OpenAIMessage['content']): number {
  if (typeof content === 'string') return byteLengthOf(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (part.type === 'text') total += byteLengthOf(part.text);
    }
    return total;
  }
  return 0;
}

/** True when a tool message's content already carries the placeholder sentinel. */
function isToolMessagePlaceholder(content: OpenAIMessage['content']): boolean {
  if (typeof content === 'string') return isMicrocompactPlaceholder(content);
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === 'text') return isMicrocompactPlaceholder(part.text);
    }
  }
  return false;
}

/**
 * OpenAI microcompaction primitives. Each `role:'tool'` message is one tool
 * result; `clear()` swaps its `content` for a plain-string placeholder in place,
 * preserving the message and its `tool_call_id` so the assistant `tool_calls` →
 * `role:'tool'` pairing the API enforces (HTTP 400 otherwise) is never disturbed.
 */
export const openaiMicrocompactOps: MicrocompactOps<OpenAIMessage> = {
  listToolResults(messages: ReadonlyArray<OpenAIMessage>): ToolResultRef[] {
    // Build a map from tool_call_id -> tool name by scanning assistant messages.
    // This lets microcompaction apply a higher threshold to delegation tools
    // (agent/compose/skill) whose results carry pre-compressed subagent findings.
    const toolNameById = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role !== 'assistant') continue;
      const calls = toolCallsOf(msg);
      if (!calls) continue;
      for (const tc of calls) {
        if (tc.id && tc.function.name) {
          toolNameById.set(tc.id, tc.function.name);
        }
      }
    }

    const refs: ToolResultRef[] = [];
    for (const [messageIndex, msg] of messages.entries()) {
      if (msg.role !== 'tool') continue;
      refs.push({
        messageIndex,
        byteLength: toolMessageContentBytes(msg.content),
        isPlaceholder: isToolMessagePlaceholder(msg.content),
        toolName: msg.tool_call_id !== undefined ? toolNameById.get(msg.tool_call_id) : undefined,
        clear(placeholder: string): void {
          // Only the content payload changes; role:'tool' and tool_call_id stay.
          msg.content = placeholder;
        },
      });
    }
    return refs;
  },
};

/**
 * Deterministic tool-result microcompaction for OpenAI history. Thin adapter
 * over the shared {@link sharedMicrocompactToolResults} bound to
 * {@link openaiMicrocompactOps}. Mutates `messages` in place; returns the
 * reclaimed block/byte counts. See shared docs for algorithm + invariants.
 */
export function microcompactToolResults(
  messages: ReadonlyArray<OpenAIMessage>,
  opts?: MicrocompactOptions,
): MicrocompactResult {
  return sharedMicrocompactToolResults(messages, openaiMicrocompactOps, opts ?? {});
}

/** OpenAI message-representation primitives for the shared compaction core. */
export const openaiCompactionOps: CompactionOps<OpenAIMessage> = {
  isFreshUserTurn,
  renderMessage,
  buildPreamble(summaryText: string): [OpenAIMessage, OpenAIMessage] {
    return [
      { role: 'user', content: COMPACT_SUMMARY_HEADER + '\n\n' + summaryText },
      { role: 'assistant', content: COMPACT_ACK_TEXT },
    ];
  },
  countChars,
};

/** Injected collaborators for {@link compactOpenAIHistory}. */
export interface CompactOpenAIHistoryDeps {
  /** The query's mutable running history — mutated in place on success. */
  priorTurns: OpenAIMessage[];
  /**
   * Turn a rendered transcript into a summary using the session's own client.
   * Receives the abort signal for the compaction scope so an `interrupt()`
   * cancels the summarization request cleanly.
   */
  summarize: (transcript: string, signal: AbortSignal) => Promise<string>;
  /** Session is closed — no compaction. */
  isClosed: boolean;
  /** No turn currently in flight (abort slot free). */
  isIdle: boolean;
  /** Open a fresh abort scope for the summarization request. */
  beginAbort: () => AbortController;
  /** Release the abort scope once the summarization settles. */
  clearAbort: (controller: AbortController) => void;
  /**
   * What initiated this compaction, for the witness trace. `'manual'` (REPL
   * /compact, Telegram, router) or `'token_threshold'` (the turn-boundary
   * auto-compaction trigger). Defaults to `'manual'`.
   */
  trigger?: CompactionTrigger;
  traceWriter?: TraceSink;
  /**
   * Context-window fullness fraction (0–1) at compaction time. Enables the
   * adaptive keep-window so a short-but-full session can still be compacted.
   * See `shared/compaction.ts:findCompactionBoundaryAdaptive`. Defaults to `0`
   * (unknown → no shrink) when omitted.
   */
  usedFraction?: number;
  /** Fullness fraction at/above which the keep-window may shrink. */
  shrinkAtFraction?: number;
  /** Character cap on the summarizer transcript (see runCompactionCore). */
  summarizerInputMaxChars?: number;
}

/**
 * Run one compaction pass over an OpenAI session's history. Mirrors
 * `anthropic-direct/query/compact-handler.ts`: bail with a typed reason when
 * closed or a turn is in flight, otherwise open an abort scope and delegate the
 * boundary → summarize → splice sequence (with guardrails) to
 * {@link runCompactionCore}. Mutates `priorTurns` in place only on success.
 */
export async function compactOpenAIHistory(
  deps: CompactOpenAIHistoryDeps,
): Promise<ProviderCompactResult> {
  const messagesBefore = deps.priorTurns.length;
  if (deps.isClosed) {
    return { compacted: false, reason: 'session-closed', messagesBefore, messagesAfter: messagesBefore };
  }
  if (!deps.isIdle) {
    return { compacted: false, reason: 'turn-in-flight', messagesBefore, messagesAfter: messagesBefore };
  }

  const controller = deps.beginAbort();
  let result: ProviderCompactResult;
  try {
    result = await runCompactionCore<OpenAIMessage>({
      messages: deps.priorTurns,
      ops: openaiCompactionOps,
      keepLastN: readKeepLastN(),
      usedFraction: deps.usedFraction,
      shrinkAtFraction: deps.shrinkAtFraction,
      ...(deps.summarizerInputMaxChars !== undefined ? { summarizerInputMaxChars: deps.summarizerInputMaxChars } : {}),
      summarize: async (transcript) => {
        const summary = await deps.summarize(transcript, controller.signal);
        // An SDK can resolve despite interruption. Never splice a cancelled summary.
        controller.signal.throwIfAborted();
        return summary;
      },
      isAborted: () => controller.signal.aborted,
      abortInFlight: () => controller.abort(),
      onSuccess: (info) => {
        // Fire-and-forget; emitCompaction swallows writer errors internally.
        void emitCompaction(deps.traceWriter, {
          trigger: deps.trigger ?? 'manual',
          preCompactionMessages: info.olderSlice,
          summary: info.summary,
          keptTailCount: info.keptTailCount,
          keepLastNConfig: info.keepLastN,
          messagesBefore: info.messagesBefore,
          messagesAfter: info.messagesAfter,
          tokensSavedEstimate: info.tokensSavedEstimate,
          summarizerInputCharsDropped: info.summarizerInputCharsDropped,
        });
      },
      onRetry: traceTransientRetry(deps.traceWriter, 'compaction', DEFAULT_TRANSIENT_MAX_RETRIES),
      onExhausted: traceExhaustedRetry(deps.traceWriter, 'compaction', DEFAULT_TRANSIENT_MAX_RETRIES),
      signal: controller.signal,
    });
  } finally {
    deps.clearAbort(controller);
  }

  // Cancellation must not mutate history or be masked by a microcompaction result.
  if (result.reason === 'aborted') return result;

  // Deterministic microcompaction: after any non-cancelled attempt, clear large/old
  // tool_result CONTENT in place. The sentinel guard inside microcompactToolResults
  // (`isMicrocompactPlaceholder`) prevents double-clearing blocks that were already
  // replaced in a prior pass. This runs unconditionally so a single large tool result
  // in the kept tail is never immune — even when turn-granular compaction succeeded.
  const opts = resolveMicrocompactOptions(
    env.AFK_MICROCOMPACT_TOOL_RESULT_BYTES,
    env.AFK_MICROCOMPACT_KEEP_LAST,
    env.AFK_MICROCOMPACT_DELEGATION_BYTES,
  );
  const { blocksCleared, bytesReclaimed, firstClearedIndex } = microcompactToolResults(deps.priorTurns, opts);
  if (blocksCleared === 0) return result;
  const microcompaction = { blocksCleared, bytesReclaimed, ...(firstClearedIndex !== undefined ? { firstClearedIndex } : {}) };
  // A successful summary keeps its own result; the cleared counts ride along.
  if (result.compacted) return { ...result, microcompaction };
  return {
    compacted: false,
    reason: 'microcompacted',
    messagesBefore,
    messagesAfter: deps.priorTurns.length,
    microcompaction,
  };
}
