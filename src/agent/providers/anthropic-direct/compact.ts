/**
 * Anthropic-direct compaction: the `CompactionOps<MessageParam>` implementation
 * plus back-compatible wrappers over the provider-neutral core in
 * `shared/compaction.ts`.
 *
 * The generic algorithm (boundary walk, transcript render, preamble splice,
 * saved-tokens estimate) and the summarization prompt now live in shared/ so
 * every provider can reuse them. This file supplies only the Anthropic message
 * representation (`MessageParam`) — how a tool round renders to text, which
 * turns are "fresh user turns", and the shape of the synthetic preamble.
 *
 * Invariant: every `tool_use` block travels with its matching `tool_result`.
 * The boundary rule never splits a tool round because it lands the kept tail on
 * a `role: 'user'` message whose content carries no `tool_result` blocks (via
 * {@link isFreshUserTurn}) or, inside a long turn, on an assistant message.
 *
 * The exported `findCompactionBoundary` / `applyCompaction` / `estimateTokensSaved`
 * / `buildSummarizationRequest` keep their original signatures so existing
 * callers (`query/compact-handler.ts`) and tests resolve unchanged — they are
 * thin adapters binding the shared generics to {@link anthropicCompactionOps}.
 *
 * @module agent/providers/anthropic-direct/compact
 */
import type { ContentBlockParam, MessageParam } from '@anthropic-ai/sdk/resources';
import type { AnthropicMessagesCreateParams } from './types.js';
import {
  COMPACT_ACK_TEXT,
  COMPACT_SUMMARY_HEADER,
  COMPACT_SYSTEM_PROMPT,
  IMAGE_SIZE_CHARS,
  applyCompaction as sharedApplyCompaction,
  byteLengthOf,
  estimateTokensSaved as sharedEstimateTokensSaved,
  excerptHeadTail,
  TOOL_ARGS_EXCERPT_CHARS,
  TOOL_RESULT_EXCERPT_CHARS,
  findCompactionBoundary as sharedFindCompactionBoundary,
  isMicrocompactPlaceholder,
  microcompactToolResults as sharedMicrocompactToolResults,
  renderTranscript as sharedRenderTranscript,
  wrapTranscriptForSummary,
  type CompactionOps,
  type MicrocompactOps,
  type MicrocompactOptions,
  type MicrocompactResult,
  type ToolResultRef,
} from '../shared/compaction.js';
import { TRUNCATION_RECOVERY_PREFIX } from '../shared/truncation-recovery.js';
import { isPersistentNudge } from '../../persistent/continuation.js';
import { queuedUserText } from './compact.queued-text.js';
import { isResumeBridge } from '../shared/resume-bridge.js';
import { isToolImageContent } from '../shared/tool-image-label.js';

// Re-export the shared constants so existing importers (compact-handler.ts,
// compact.test.ts) keep resolving them from this module.
export { COMPACT_ACK_TEXT, COMPACT_SUMMARY_HEADER, COMPACT_SYSTEM_PROMPT };

/**
 * Test whether a `MessageParam` represents a fresh user turn — real user input
 * rather than a tool-result follow-up or synthetic harness message the loop
 * synthesized.
 *
 * Content is fresh unless it is a synthetic truncation-recovery nudge
 * (identified by {@link TRUNCATION_RECOVERY_PREFIX}), persistent-mode nudge or
 * history-repair bridge,
 * whether stored as a string or, after resume, as text blocks. Array content is
 * also not fresh when any block is a `tool_result`, or when it is a tool-image
 * follow-up from a session that started on an OpenAI model.
 */
export function isFreshUserTurn(msg: MessageParam): boolean {
  if (msg.role !== 'user' || isResumeBridge(msg) || isToolImageContent(msg.content)) return false;
  const content = msg.content;
  if (typeof content === 'string') {
    return !isHarnessNudge(content);
  }
  if (!Array.isArray(content)) return false;
  const texts: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; text?: unknown };
    if (b.type === 'tool_result') return false;
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
  }
  // A resumed session stores string content as `[{type:'text'}]`
  // (journal-adapter.ts toJournal), so the recovery nudge can arrive here.
  return !isHarnessNudge(texts.join(''));
}

function isHarnessNudge(text: string): boolean {
  return text.startsWith(TRUNCATION_RECOVERY_PREFIX) || isPersistentNudge(text);
}

/**
 * Render one Anthropic message as a transcript block: a speaker label followed
 * by its content. `tool_use` blocks become `[tool call: NAME args]`;
 * `tool_result` blocks become `[tool result: <text>]`; images/documents become
 * short placeholders. Kept side-effect-free and stable so the summarizer input
 * (and thus summary quality) does not drift.
 */
function renderMessage(msg: MessageParam): string {
  const speaker = msg.role === 'user' ? 'User' : 'Assistant';
  const lines: string[] = [speaker + ':'];
  if (typeof msg.content === 'string') {
    lines.push(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content as ContentBlockParam[]) {
      const t = (block as { type?: string }).type;
      if (t === 'text' && 'text' in block) {
        lines.push((block as { text: string }).text);
      } else if (t === 'tool_use') {
        const name = (block as { name?: string }).name ?? 'unknown';
        const inputJson = excerptHeadTail(safeJson((block as { input?: unknown }).input), TOOL_ARGS_EXCERPT_CHARS);
        lines.push(`[tool call: ${name} ${inputJson}]`);
      } else if (t === 'tool_result') {
        const content = (block as { content?: unknown }).content;
        lines.push(`[tool result: ${excerptHeadTail(stringifyToolResultContent(content), TOOL_RESULT_EXCERPT_CHARS)}]`);
      } else if (t === 'image') {
        lines.push('[image]');
      } else if (t === 'document') {
        lines.push('[document]');
      }
    }
  }
  return lines.join('\n');
}

// The saved-tokens estimate keeps its historical per-block caps so widening the
// summarizer excerpts does not shift the reported estimate.
const ESTIMATE_ARGS_CHARS = 240;
const ESTIMATE_RESULT_CHARS = 320;

/** Approximate content-character count for one message (saved-tokens estimate). */
function countChars(msg: MessageParam): number {
  let total = 0;
  if (typeof msg.content === 'string') {
    total += msg.content.length;
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content as ContentBlockParam[]) {
      const t = (block as { type?: string }).type;
      if (t === 'text' && 'text' in block) {
        total += (block as { text: string }).text.length;
      } else if (t === 'tool_use') {
        total += Math.min(ESTIMATE_ARGS_CHARS, safeJson((block as { input?: unknown }).input).length);
      } else if (t === 'tool_result') {
        total += Math.min(ESTIMATE_RESULT_CHARS, stringifyToolResultContent((block as { content?: unknown }).content).length);
      }
    }
  }
  return total;
}

/** Uncapped text size of one message, including its thinking and a nominal size per image. */
function sizeChars(msg: MessageParam): number {
  if (typeof msg.content === 'string') return msg.content.length;
  let total = 0;
  for (const block of msg.content) {
    if (block.type === 'text') total += block.text.length;
    else if (block.type === 'thinking') total += block.thinking.length;
    else if (block.type === 'tool_use') total += safeJson(block.input).length;
    else if (block.type === 'image') total += IMAGE_SIZE_CHARS;
    else if (block.type === 'tool_result') {
      const images = Array.isArray(block.content) ? block.content.filter((b) => b.type === 'image').length : 0;
      total += toolResultContentBytes(block.content) + images * IMAGE_SIZE_CHARS;
    }
  }
  return total;
}

/** Anthropic message-representation primitives for the shared compaction core. */
export const anthropicCompactionOps: CompactionOps<MessageParam> = {
  isFreshUserTurn,
  renderMessage,
  buildPreamble(summaryText: string): [MessageParam, MessageParam] {
    return [
      { role: 'user', content: COMPACT_SUMMARY_HEADER + '\n\n' + summaryText },
      { role: 'assistant', content: COMPACT_ACK_TEXT },
    ];
  },
  countChars,
  isRoundStart: (msg) => msg.role === 'assistant' && !isResumeBridge(msg),
  isBridge: isResumeBridge,
  queuedUserText,
  sizeChars,
};

/**
 * Byte length of an Anthropic `tool_result` block's content, matching how it
 * counts toward the context window: a string is measured directly; a content
 * array sums the text of its `text` blocks (images/other non-text blocks are
 * ignored — clearing them is out of scope and they are not the byte hogs a file
 * read or grep dump is).
 */
function toolResultContentBytes(content: unknown): number {
  if (typeof content === 'string') return byteLengthOf(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const block of content) {
      const t = (block as { type?: string }).type;
      if (t === 'text' && 'text' in (block as object)) {
        total += byteLengthOf((block as { text: string }).text);
      }
    }
    return total;
  }
  return 0;
}

/** True when a `tool_result` block's content already carries the placeholder. */
function isToolResultPlaceholder(content: unknown): boolean {
  if (typeof content === 'string') return isMicrocompactPlaceholder(content);
  if (Array.isArray(content)) {
    // A cleared block is rewritten to a single text block, so inspect the first
    // text block's payload.
    for (const block of content) {
      const t = (block as { type?: string }).type;
      if (t === 'text' && 'text' in (block as object)) {
        return isMicrocompactPlaceholder((block as { text: string }).text);
      }
    }
  }
  return false;
}

/**
 * Anthropic microcompaction primitives. Walks every `role:'user'` message's
 * content array for `tool_result` blocks (the only place Anthropic puts them)
 * and yields a {@link ToolResultRef} per block. `clear()` swaps the block's
 * `content` for a plain-string placeholder in place — the block object, its
 * `tool_use_id`, and its array position are all preserved, so the
 * tool_use/tool_result pairing the Messages API enforces is untouched.
 */
const anthropicMicrocompactOps: MicrocompactOps<MessageParam> = {
  listToolResults(messages: ReadonlyArray<MessageParam>): ToolResultRef[] {
    // Build a map from tool_use_id -> tool name by scanning assistant messages.
    // This lets microcompaction apply a higher threshold to delegation tools
    // (agent/compose/skill) whose results carry pre-compressed subagent findings.
    const toolNameById = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (const block of msg.content as ContentBlockParam[]) {
        const b = block as { type?: string; id?: string; name?: string };
        if (b.type === 'tool_use' && b.id && b.name) {
          toolNameById.set(b.id, b.name);
        }
      }
    }

    const refs: ToolResultRef[] = [];
    for (const [messageIndex, msg] of messages.entries()) {
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
      const content = msg.content as ContentBlockParam[];
      for (const block of content) {
        if ((block as { type?: string }).type !== 'tool_result') continue;
        const resultBlock = block as { content?: unknown; tool_use_id?: string };
        const toolUseId = resultBlock.tool_use_id;
        refs.push({
          byteLength: toolResultContentBytes(resultBlock.content),
          isPlaceholder: isToolResultPlaceholder(resultBlock.content),
          toolName: toolUseId !== undefined ? toolNameById.get(toolUseId) : undefined,
          messageIndex,
          clear(placeholder: string): void {
            // Replace content in place with a single text-string payload. Keeps
            // the tool_result block (and its tool_use_id) exactly where it was.
            resultBlock.content = placeholder;
          },
        });
      }
    }
    return refs;
  },
};

/**
 * Deterministic tool-result microcompaction for Anthropic history. Thin adapter
 * over the shared {@link sharedMicrocompactToolResults} bound to
 * {@link anthropicMicrocompactOps}. Mutates `messages` in place; returns the
 * reclaimed block/byte counts. See the shared docs for the full algorithm and
 * invariants (pairing preserved, no LLM call, works at any turn count).
 */
export function microcompactToolResults(
  messages: ReadonlyArray<MessageParam>,
  opts?: MicrocompactOptions,
): MicrocompactResult {
  return sharedMicrocompactToolResults(messages, anthropicMicrocompactOps, opts ?? {});
}

/**
 * Find the index in `messages` that marks the start of the kept tail. Thin
 * adapter over the shared generic bound to {@link anthropicCompactionOps}.
 *
 * Returns `-1` when there are fewer than `keepLastN` fresh user turns; an index
 * `>= 0` otherwise (`messages.slice(boundary)` is the kept tail).
 */
export function findCompactionBoundary(
  messages: ReadonlyArray<MessageParam>,
  keepLastN: number,
): number {
  return sharedFindCompactionBoundary(messages, keepLastN, anthropicCompactionOps);
}

/**
 * Build the summarization request body. The older messages travel as a rendered
 * transcript, prefixed by a single user instruction. Non-streaming-safe,
 * tool-less, suitable for a one-shot `messages.create` call.
 */
export function buildSummarizationRequest(
  olderMessages: ReadonlyArray<MessageParam>,
  model: string,
  maxTokens: number,
): AnthropicMessagesCreateParams {
  const transcript = sharedRenderTranscript(olderMessages, anthropicCompactionOps);
  return {
    model,
    max_tokens: maxTokens,
    system: COMPACT_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: wrapTranscriptForSummary(transcript) }],
    stream: true,
  };
}

/**
 * Splice in the synthetic preamble. Thin adapter over the shared generic bound
 * to {@link anthropicCompactionOps}. Returns a new array.
 */
export function applyCompaction(
  messages: ReadonlyArray<MessageParam>,
  boundary: number,
  summaryText: string,
): MessageParam[] {
  return sharedApplyCompaction(messages, boundary, summaryText, anthropicCompactionOps);
}

/**
 * Estimate input tokens saved by replacing `[0, boundary)` with the synthetic
 * preamble. Thin adapter over the shared generic.
 */
export function estimateTokensSaved(
  before: ReadonlyArray<MessageParam>,
  boundary: number,
  summaryText: string,
): number {
  return sharedEstimateTokensSaved(before, boundary, summaryText, anthropicCompactionOps);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '{}';
  } catch {
    return '{}';
  }
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const t = (block as { type?: string }).type;
      if (t === 'text' && 'text' in (block as object)) {
        parts.push((block as { text: string }).text);
      }
    }
    return parts.join(' ');
  }
  return '';
}
