/**
 * Pure event translator for the `anthropic-direct` provider.
 *
 * Converts an Anthropic SDK `RawMessageStreamEvent` async iterable into a stream of
 * {@link TranslateOutput} values. No I/O, no SDK construction, no random IDs.
 * `input_transformations` warnings are delegated to {@link warnOnDroppedThinkingBlocks}.
 *
 * @module agent/providers/anthropic-direct/translate
 */

import type {
  ContentBlockParam,
  RawMessageStreamEvent,
  ToolUseBlock,
  Usage,
} from '@anthropic-ai/sdk/resources';
import type { TranslateCtx, TranslateOutput, TurnResult } from './types.js';
import { env } from '../../../config/env.js';
import { incompleteStreamError, isStreamComplete } from './stream-completeness.js';
import { errorMessage, ensureError} from '../../../utils/errors.js';
import { warnOnDroppedThinkingBlocks } from './input-transformations.js';
import { isMidStreamNetworkTermination } from './loop/network-termination.js';

/**
 * Per-block accumulator. The block kind dictates which fields are populated
 * — text/thinking blocks accumulate strings, tool_use blocks accumulate a
 * partial JSON buffer that is parsed at `content_block_stop`, and
 * redacted_thinking carries an opaque server-encrypted payload delivered
 * whole at `content_block_start` (it has no deltas).
 */
type BlockAcc =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; thinking: string; signature: string }
  | { kind: 'redacted_thinking'; data: string }
  | { kind: 'tool_use'; id: string; name: string; partialJson: string };

// Contract: Preserve per-stream console deduplication while tracing every drop-bearing
// frame, including message_delta fallback reports. Session notice retention and
// shared filtering/tallying live in input-transformations.ts.
function warnDropsDeduped(
  frame: unknown,
  source: 'message_start' | 'message_delta',
  alreadyWarned: boolean,
  ctx: TranslateCtx,
): boolean {
  const transformations = (frame as Record<string, unknown> | undefined)?.['input_transformations'];
  const fired = warnOnDroppedThinkingBlocks(
    transformations, source, ctx.sessionId, ctx.traceWriter, alreadyWarned,
  );
  return alreadyWarned || fired;
}

/**
 * Best-effort parse of an accumulated tool-use input JSON buffer. Returns
 * `{}` when the buffer is empty or unparseable so the dispatcher always
 * receives a structurally valid object.
 */
function parseToolInput(partialJson: string): unknown {
  const trimmed = partialJson.trim();
  if (trimmed.length === 0) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return {};
  }
}

/**
 * Build the final {@link TurnResult} from accumulated per-block state.
 * Sparse slots are filtered.
 *
 * When `hasFinalOutputUsage` is false (a shim never sent `message_delta.usage`),
 * the `output_tokens` from `message_start` is provisional and must NOT be priced
 * as final. We clear it here so `toProviderUsage → validTokenCount` leaves
 * `totalCostUsd` unset, causing persistent mode to stop with `cost_unavailable`
 * rather than pricing a provisional zero as free.
 */
function buildTurnResult(
  blocks: Array<BlockAcc | undefined>,
  stopReason: string | null,
  usage: Usage | null,
  hasFinalOutputUsage: boolean,
): TurnResult {
  if (usage !== null && !hasFinalOutputUsage) {
    // Cast required: the SDK type marks output_tokens as required (number), but
    // we deliberately leave it absent so the pricing guard can detect missing
    // final output counts. This path is only reachable with Anthropic-compatible
    // shims that omit message_delta.usage; the real Anthropic API always sends it.
    (usage as unknown as Record<string, unknown>)['output_tokens'] = undefined;
  }
  const assistantBlocks: ContentBlockParam[] = [];
  const textParts: string[] = [];

  for (const acc of blocks) {
    if (!acc) continue;
    if (acc.kind === 'text') {
      assistantBlocks.push({ type: 'text', text: acc.text });
      textParts.push(acc.text);
    } else if (acc.kind === 'thinking') {
      // API rejects thinking blocks with empty thinking or empty/invalid
      // signature. Drop incomplete blocks (e.g. stream ended mid-thinking
      // before signature_delta arrived).
      if (acc.thinking && acc.signature) {
        assistantBlocks.push({
          type: 'thinking',
          thinking: acc.thinking,
          signature: acc.signature,
        });
      }
    } else if (acc.kind === 'redacted_thinking') {
      // Invariant: redacted_thinking must be preserved VERBATIM in the
      // assistant turn. When extended thinking is enabled and the turn
      // contains tool_use, the Messages API requires the assistant message
      // to LEAD with a thinking/redacted_thinking block; dropping it makes
      // the next (continuation) request 400 — and because that malformed
      // turn persists in the session's reused messages array, every later
      // turn re-fails too (a permanent session wedge). The payload is
      // server-encrypted, has no signature to validate, and is always
      // round-trippable, so it is pushed unconditionally.
      assistantBlocks.push({ type: 'redacted_thinking', data: acc.data });
    } else {
      assistantBlocks.push({
        type: 'tool_use',
        id: acc.id,
        name: acc.name,
        input: parseToolInput(acc.partialJson),
      });
    }
  }

  const isToolUse = (b: ContentBlockParam): b is ToolUseBlock =>
    b.type === 'tool_use';
  const toolUseBlocks: ToolUseBlock[] = assistantBlocks.filter(isToolUse);

  return {
    stopReason,
    assistantBlocks,
    toolUseBlocks,
    usage,
    text: textParts.join(''),
  };
}

/**
 * Merge a `message_delta` usage payload into the running usage accumulator.
 *
 * Contract: always returns a valid {@link Usage} object — when no prior
 * `message_start` usage was captured (`existing` is null) a minimal fallback
 * is synthesised from `delta` alone; otherwise the existing accumulator is updated.
 */
function applyDeltaUsage(
  existing: Usage | null,
  delta: Extract<RawMessageStreamEvent, { type: 'message_delta' }>['usage'],
): Usage {
  if (existing !== null) {
    existing.output_tokens = delta.output_tokens;
    if (delta.cache_creation_input_tokens != null) {
      existing.cache_creation_input_tokens = delta.cache_creation_input_tokens;
    }
    if (delta.cache_read_input_tokens != null) {
      existing.cache_read_input_tokens = delta.cache_read_input_tokens;
    }
    if (delta.input_tokens != null) {
      existing.input_tokens = delta.input_tokens;
    }
    return existing;
  }
  // No message_start usage captured — synthesize a minimal Usage.
  return {
    cache_creation: null,
    cache_creation_input_tokens: delta.cache_creation_input_tokens ?? null,
    cache_read_input_tokens: delta.cache_read_input_tokens ?? null,
    inference_geo: null,
    // Preserve absence: toProviderUsage refuses to price an unknown count.
    input_tokens: delta.input_tokens ?? undefined,
    output_tokens: delta.output_tokens,
    server_tool_use: null,
    service_tier: null,
  } as unknown as Usage;
}

/**
 * Process a `message_delta` event: update stop reason, dedup-warn on drops,
 * and apply final usage. Returns updated state values.
 *
 * Extracted from {@link translateMessageStream} to stay under the 200-line
 * function ceiling. Takes only explicit parameters — no closure captures.
 */
function applyMessageDelta(
  evt: Extract<RawMessageStreamEvent, { type: 'message_delta' }>,
  existingUsage: Usage | null,
  warnedThisStream: boolean,
  ctx: TranslateCtx,
  request: import('../shared/request-trace.js').RequestTrace | undefined,
): { stopReason: string | null; usage: Usage | null; hasFinalOutputUsage: boolean; warnedThisStream: boolean } {
  const stopReason = evt.delta?.stop_reason !== undefined ? evt.delta.stop_reason : null;
  const warned = warnDropsDeduped(evt, 'message_delta', warnedThisStream, ctx);
  if (evt.usage) {
    const u = evt.usage;
    request?.usage(u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens);
    return { stopReason, usage: applyDeltaUsage(existingUsage, evt.usage), hasFinalOutputUsage: true, warnedThisStream: warned };
  }
  return { stopReason, usage: existingUsage, hasFinalOutputUsage: false, warnedThisStream: warned };
}

/**
 * Async generator that translates an Anthropic streaming response into
 * harness-shaped {@link TranslateOutput} items.
 *
 * Contract:
 * - Yields zero or more `{kind: 'event'}` items (delta.text, delta.reasoning,
 *   tool.use) interleaved with stream consumption.
 * - On graceful completion (`message_stop` or stream end), yields exactly one
 *   `{kind: 'turn-result'}` carrying the digested turn state.
 * - On stream throw or inline `error`-typed event, yields a final
 *   `{kind: 'event', event: {type: 'error', ...}}` and returns. Does NOT
 *   re-throw and does NOT emit a turn-result after an error.
 *
 * @param onRawProgress — optional callback invoked for every `content_block_delta`
 *   that this translator consumes WITHOUT yielding anything (`input_json_delta`,
 *   `signature_delta`, `citations_delta`, unknown delta kinds). Those spans are
 *   real provider output but invisible to a consumer watching only the yielded
 *   stream, so a caller enforcing a silence bound needs them; see the invariant
 *   at the `content_block_delta` case below. Deliberately NOT called for pings
 *   or unknown top-level frames — a keep-alive is not progress.
 */
export async function* translateMessageStream(
  events: AsyncIterable<RawMessageStreamEvent>,
  ctx: TranslateCtx,
  onRawProgress?: () => void,
  request?: import('../shared/request-trace.js').RequestTrace,
): AsyncIterable<TranslateOutput> {
  const blocks: Array<BlockAcc | undefined> = [];
  let stopReason: string | null = null;
  let usage: Usage | null = null;
  let stopped = false;
  // True once applyDeltaUsage has fired — guards against pricing the provisional
  // output_tokens from message_start when a shim never sends message_delta.usage.
  let hasFinalOutputUsage = false;
  // Dedup: only count one warn per stream for the process-global warnCount cap.
  // Both message_start and message_delta can carry input_transformations entries,
  // and the server may echo the same drops in both frames. Counting both exhausts
  // the process-global cap (10) at 2× the intended rate — 5 streams instead of 10.
  // Guard: set to true when message_start already had drops; the message_delta
  // path is then a no-op. When message_start had no drops, message_delta still
  // fires normally (server-side fallback path where only delta has drops).
  let warnedThisStream = false;

  // Hoist the flag once — avoids a getter call on every streaming event.
  const traceEnabled = !!env.AFK_TELEGRAM_TRACE;

  try {
    if (traceEnabled) console.log('[translate] starting SDK event iteration');
    for await (const evt of events) {
      if (traceEnabled) console.log('[translate] SDK evt:', evt.type);
      switch (evt.type) {
        case 'message_start': {
          if (evt.message?.usage) {
            usage = { ...evt.message.usage };
            request?.usage(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
          }
          warnedThisStream = warnDropsDeduped(evt.message, 'message_start', warnedThisStream, ctx);
          break;
        }

        case 'content_block_start': {
          const cb = evt.content_block;
          if (cb.type === 'text') {
            blocks[evt.index] = { kind: 'text', text: '' };
          } else if (cb.type === 'thinking') {
            blocks[evt.index] = {
              kind: 'thinking',
              thinking: '',
              signature: '',
            };
          } else if (cb.type === 'redacted_thinking') {
            // Redacted reasoning is delivered whole here (no deltas), so
            // capture `data` at start. Preserved for round-trip; see
            // buildTurnResult. No visible event — the payload is opaque.
            blocks[evt.index] = { kind: 'redacted_thinking', data: cb.data };
          } else if (cb.type === 'tool_use') {
            blocks[evt.index] = {
              kind: 'tool_use',
              id: cb.id,
              name: cb.name,
              partialJson: '',
            };
            yield {
              kind: 'event' as const,
              event: {
                type: 'tool.use.start' as const,
                toolUseId: cb.id,
                toolName: cb.name,
                toolInput: ' …',
                // Arguments stream in after this frame via `input_json_delta`, so
                // `toolInput` above is a placeholder. `dispatchToolCalls` emits the
                // completed twin before execution; persisting consumers skip this one.
                pending: true,
                sessionId: ctx.sessionId,
              },
            };
          }
          break;
        }

        // Invariant: every branch below either YIELDS a translated event or
        // calls `onRawProgress` — never neither. A consumer bounding silence
        // (the post-first-byte stall watchdog, #762/#763) resets its window on
        // observable progress, and a content delta IS progress even when it
        // produces no visible event. `input_json_delta` in particular streams
        // an entire tool-call argument payload while yielding nothing between
        // `tool.use.start` and `tool.use`, so a large argument emission would
        // otherwise read as dead air and be aborted as a stall. Pings and
        // unknown top-level frames stay excluded on purpose: a wedged stream
        // that emits only keep-alives must still fire the watchdog.
        case 'content_block_delta': {
          const acc = blocks[evt.index];
          const delta = evt.delta;
          if (delta.type === 'text_delta') {
            if (acc && acc.kind === 'text') {
              acc.text += delta.text;
            }
            yield {
              kind: 'event',
              event: {
                type: 'delta.text',
                text: delta.text,
                sessionId: ctx.sessionId,
              },
            };
          } else if (delta.type === 'input_json_delta') {
            if (acc && acc.kind === 'tool_use') {
              acc.partialJson += delta.partial_json;
            }
            onRawProgress?.();
          } else if (delta.type === 'thinking_delta') {
            if (acc && acc.kind === 'thinking') {
              acc.thinking += delta.thinking;
            }
            yield {
              kind: 'event',
              event: {
                type: 'delta.reasoning',
                text: delta.thinking,
                sessionId: ctx.sessionId,
              },
            };
          } else if (delta.type === 'signature_delta') {
            if (acc && acc.kind === 'thinking') {
              acc.signature = delta.signature;
            }
            onRawProgress?.();
          } else {
            // citations_delta and unknown delta kinds: no translated event, but
            // still provider output — count it as progress, never as silence.
            onRawProgress?.();
          }
          break;
        }

        case 'content_block_stop': {
          const acc = blocks[evt.index];
          if (acc && acc.kind === 'tool_use') {
            yield {
              kind: 'event',
              event: {
                type: 'tool.use',
                summary: acc.name,
                toolUseIds: [acc.id],
                sessionId: ctx.sessionId,
              },
            };
          }
          break;
        }

        case 'message_delta': {
          // After a server-side model fallback the final message_delta carries
          // the serving model's input_transformations entries (docs: preserved-thinking).
          // Trace every drop-bearing frame; suppress another console notice when
          // message_start already reported drops, or notify on the delta-only path.
          const delta = applyMessageDelta(evt, usage, warnedThisStream, ctx, request);
          if (delta.stopReason !== null) stopReason = delta.stopReason;
          usage = delta.usage;
          if (delta.hasFinalOutputUsage) hasFinalOutputUsage = true;
          warnedThisStream = delta.warnedThisStream;
          break;
        }

        case 'message_stop': {
          stopped = true;
          break;
        }

        default:
          // ping / unknown event types: ignore.
          break;
      }

      if (stopped) break;
    }
    if (traceEnabled) console.log('[translate] SDK iteration ended naturally, stopped=', stopped);
  } catch (err) {
    if (traceEnabled) console.log('[translate] SDK iteration threw:', errorMessage(err));
    // (#2787) Drop after stop_reason = complete; drop before = surface error for re-drive.
    if (!isMidStreamNetworkTermination(err) || stopReason === null) {
      yield { kind: 'event', event: { type: 'error', error: ensureError(err) } };
      return;
    }
    if (traceEnabled) console.log('[translate] (#2787) transport drop after stop_reason, accepting as complete');
  }

  // Incomplete stream (no message_stop AND no stop_reason): report, never
  // silently yield the partial as a finished turn. Predicate, rationale, and
  // the deliberate absence of a cause claim all live in stream-completeness.ts.
  if (!isStreamComplete(stopped, stopReason)) {
    yield { kind: 'event', event: { type: 'error', error: incompleteStreamError() } };
    return;
  }

  if (traceEnabled) console.log('[translate] yielding turn-result');
  yield { kind: 'turn-result', result: buildTurnResult(blocks, stopReason, usage, hasFinalOutputUsage) };
}
