import { randomUUID } from 'node:crypto';
import { abortFailureClass } from '../../../abort-reason.js';
import { emitToolCall } from '../../../trace/emit.js';
import type { TraceSink } from '../../../trace/index.js';
import type { ProviderEvent } from '../../../provider.js';
import { extractRawToolInput } from '../../../facets/raw-input.js';
import { classifyBashToolInput } from '../../shared/bash-classify.js';
import type { ToolDispatcher } from '../../anthropic-direct/tool-dispatcher.js';
import type { ToolCall, ToolResult } from '../../anthropic-direct/types.js';
import { DENIAL_BREAKER_FAILURE_CLASS } from '../../../tools/denial-circuit-breaker.js';
import { summarizeToolInput } from '../../shared/tool-input-summary.js';
import { buildToolCallStartedPayload } from '../../shared/tool-call-trace.js';
import { relayWhilePending } from '../../shared/event-relay.js';
import { emitDispatchedToolOutputs } from './dispatch-append.emit.js';
import { dispatchableCalls, mergeUndispatchedResults } from './dispatch-append.parse-errors.js';
import type { OpenAIMessage } from '../messages.js';
import type { StreamState } from '../translate.js';
import { finalizedToolCalls } from '../translate.js';
import {
  accumulatedToolCallsToToolCalls,
  requiredArgToolsOf,
  assistantMessageWithToolCalls,
  toolImageFollowupMessage,
  toolResultsToMessages,
} from '../loop.js';
import { errorMessage } from '../../../../utils/errors.js';
import { VITALS_PREFIX } from '../../shared/vitals.js';

export interface DispatchAndAppendInput {
  state: StreamState;
  signal: AbortSignal;
  vision: boolean;
  toolDispatcher: ToolDispatcher | undefined;
  traceWriter: TraceSink | undefined;
  priorTurns: OpenAIMessage[];
  sessionId: string;
  /**
   * Owning subagent id when this dispatch runs inside a forked child
   * (`AgentConfig.subagentId`). Stamped onto every `tool_call` started/completed
   * event so a fork's tool calls are attributable in the shared parent trace
   * (a child resumes the parent's sessionId). Absent for a top-level session.
   * See issue #612. */
  subagentId?: string | undefined;
  /** Per-round `[vitals]` note (shared/vitals.ts), appended to the last tool message. */
  vitalsNote?: string | undefined;
}

/**
 * After an iteration produced tool calls: emit `tool.use.start` per call,
 * dispatch through the shared dispatcher (which runs PreToolUse hooks +
 * permission checks + the actual handler + PostToolUse hooks), then emit
 * `tool.output` per result, then append the assistant{tool_calls} +
 * tool{result} messages to running history for the next iteration.
 *
 * Returns the tripping {@link ToolResult} when a forked child hit the denial
 * circuit breaker (#546) this round — the caller yields a loud `error` event
 * and ends the turn — or `undefined` otherwise. History is appended before the
 * return either way, so the trip surfaces on a consistent transcript.
 */
export async function* dispatchAndAppendToolCalls({
  state,
  signal,
  vision,
  toolDispatcher,
  traceWriter,
  priorTurns,
  sessionId,
  subagentId,
  vitalsNote,
}: DispatchAndAppendInput): AsyncGenerator<ProviderEvent, ToolResult | undefined> {
  if (!toolDispatcher) {
    // Shouldn't reach here — runIteration won't return needsToolDispatch=true
    // when we have no dispatcher because we don't send `tools[]` — but
    // belt-and-braces against a misbehaving model.
    return undefined;
  }

  const accumulated = finalizedToolCalls(state);
  // Invariant: every dispatched tool call MUST carry a non-empty id, and the
  // SAME id must appear on BOTH the assistant turn's `tool_calls[]` and each
  // matching tool-result message's `tool_call_id` — OpenAI rejects a
  // tool_call_id with no corresponding assistant tool_calls[] entry (HTTP
  // 400). Local OpenAI-shim runners (MLX, llama.cpp) sometimes stream
  // tool_calls with an empty or absent id. Mint one synthetic id HERE, once,
  // so both downstream builders observe the same value:
  // accumulatedToolCallsToToolCalls (→ tool-result tool_call_id) and
  // assistantMessageWithToolCalls (→ assistant tool_calls[].id) below.
  // Generating it independently in each builder would desync the pair and
  // reintroduce the 400.
  for (const c of accumulated) {
    if (c.id.length === 0) c.id = randomUUID();
  }
  const { calls, parseErrors } = accumulatedToolCallsToToolCalls(accumulated, signal, requiredArgToolsOf(toolDispatcher));

  // Witness layer: per-call start timestamps keyed by toolUseId so the
  // completed trace event carries an accurate durationMs. Mirrors
  // anthropic-direct/loop.ts's per-round `startTimes` map. Lives within this
  // dispatchAndAppend invocation only — the next tool-use round starts fresh.
  const startTimes = new Map<string, number>();

  // Emit tool.use.start BEFORE dispatching, matching anthropic-direct.
  // Witness layer: tool_call.started fires here too — BEFORE dispatch so
  // even a crashing tool leaves evidence that it was attempted. Payload
  // built by the shared `buildToolCallStartedPayload` (providers/shared/
  // tool-call-trace.ts) so both providers construct this event identically.
  for (const call of calls) {
    const now = Date.now();
    startTimes.set(call.id, now);
    // Fire-and-forget — emitToolCall swallows writer errors internally.
    void emitToolCall(
      traceWriter,
      buildToolCallStartedPayload({
        toolUseId: call.id,
        name: call.name,
        input: call.input,
        subagentId,
      }),
    );
    const bashFlags = classifyBashToolInput(call.name, call.input);
    yield {
      type: 'tool.use.start',
      toolUseId: call.id,
      toolName: call.name,
      toolInput: summarizeToolInput(call.name, call.input),
      toolInputRaw: call.name.startsWith('cli__') ? undefined : extractRawToolInput(call.input),
      ...bashFlags,
      sessionId,
    };
  }

  // Build results. Parse-error calls get synthetic results in the dispatch branch.
  const results: { call: typeof calls[number]; result: ToolResult }[] = [];

  if (signal.aborted) {
    // Aborted before dispatch — synthesize aborted results and emit outputs.
    const failureClass = abortFailureClass(signal);
    for (const call of calls) {
      const result: ToolResult = {
        content: 'Tool call aborted',
        isError: true,
        failureClass,
      };
      results.push({ call, result });
      yield {
        type: 'tool.output',
        toolUseId: call.id,
        toolName: call.name,
        content: result.content,
        isError: true,
        failureClass,
        sessionId,
      };
    }
  } else {
    // Invariant (#3808): calls with a parse error (lost or unparseable
    // arguments) never reach the dispatcher; they receive a synthetic isError
    // result merged back into batch order below. See dispatch-append.parse-errors.ts.
    const toDispatch = dispatchableCalls(calls, parseErrors);
    // Real dispatch — batch when available, sequential fallback.
    let dispatcherResults: ToolResult[];
    try {
      if (toDispatch.length === 0) {
        dispatcherResults = [];
      } else if (toolDispatcher.executeBatch) {
        // Phase 2 (issue #516 fix): relay `tool.activity` events WHILE
        // executeBatch is still pending, so the TUI badges a parallel wave
        // during execution instead of after it. A plain `await` suspends this
        // generator and can yield nothing until the batch settles — see
        // providers/shared/event-relay.ts for the full rationale. Identical
        // shape to the anthropic-direct path so both providers stay in step.
        //
        // A dispatcher throw propagates out of the relay into the existing
        // catch below, which maps it to isError results for every call.
        dispatcherResults = yield* relayWhilePending<ProviderEvent, ToolResult[]>((emit) =>
          toolDispatcher.executeBatch!(toDispatch, (activeIds) => {
            emit({
              type: 'tool.activity',
              activeCount: activeIds.length,
              activeToolUseIds: [...activeIds],
              sessionId,
            });
          }),
        );
      } else {
        dispatcherResults = [];
        for (const call of toDispatch) {
          if (signal.aborted) {
            dispatcherResults.push({
              content: 'Tool call aborted',
              isError: true,
              failureClass: abortFailureClass(signal),
            });
            continue;
          }
          try {
            dispatcherResults.push(await toolDispatcher.execute(call));
          } catch (err) {
            const message = errorMessage(err);
            dispatcherResults.push({
              content: `Tool execution threw: ${message}`,
              isError: true,
            });
          }
        }
      }
    } catch (err) {
      const message = errorMessage(err);
      dispatcherResults = toDispatch.map(() => ({
        content: `Tool batch execution failed: ${message}`,
        isError: true,
      }));
    }

    yield* emitDispatchedToolOutputs({
      calls,
      dispatcherResults: mergeUndispatchedResults(calls, accumulated, parseErrors, dispatcherResults),
      startTimes,
      traceWriter,
      subagentId,
      sessionId,
      results,
    });
  }

  appendRoundHistory(priorTurns, state, accumulated, results, vision, vitalsNote);

  // Denial circuit breaker (#546): if the dispatcher tripped this round, hand
  // the tripping result back so the caller can surface a loud `error` event and
  // stop — matching anthropic-direct/loop.ts. History is already appended above.
  return results.find((r) => r.result.failureClass === DENIAL_BREAKER_FAILURE_CLASS)?.result;
}

/**
 * Append the assistant{tool_calls} turn, the tool messages (the last one
 * carrying the vitals note, if any), the authenticated queued-user carriers,
 * and the optional image follow-up to running history, in wire order.
 * Extracted so `dispatchAndAppendToolCalls` stays under the 200-line ceiling.
 */
function appendRoundHistory(
  priorTurns: OpenAIMessage[],
  state: StreamState,
  accumulated: ReturnType<typeof finalizedToolCalls>,
  results: readonly { call: ToolCall; result: ToolResult }[],
  vision: boolean,
  vitalsNote: string | undefined,
): void {
  // Append the assistant turn (with tool_calls) and the tool-result
  // messages to running history so the next iteration's request includes
  // them. OpenAI is strict about this order: assistant{tool_calls} must
  // precede the tool{} messages, and each tool{} must reference a
  // tool_call_id that exists in the assistant turn.
  //
  // `state.reasoningText` is threaded in so thinking-mode providers see the
  // reasoning trace echoed back on the assistant turn — omitting it yields a
  // 400 ("The `reasoning_content` in the thinking mode must be passed back to
  // the API" on DeepSeek-R1; "property is unsupported" on Cerebras). Empty
  // text is a no-op for non-thinking providers (the field is omitted entirely).
  // `state.reasoningField` preserves which wire key delivered the reasoning so
  // the echo uses the same key (Cerebras uses `reasoning`; DeepSeek uses
  // `reasoning_content`).
  priorTurns.push(
    assistantMessageWithToolCalls(state.assistantText, accumulated, state.reasoningText, state.reasoningField) as unknown as OpenAIMessage,
  );
  const toolMessages = toolResultsToMessages(results);
  // Security: strip any lines in tool output that start with the vitals prefix
  // before we append the real harness note. A tool could otherwise print a
  // lookalike `[vitals] …` line and have the model treat it as an authoritative
  // harness reading (time, context fill, usage budget). The stripping is applied
  // to every tool message because any of them could carry spoofed lines, and the
  // real note is always appended by the harness below — never by a tool. The
  // check is line-based so partial matches inside longer text are unaffected.
  for (const m of toolMessages) {
    m.content = stripVitalsSpoofLines(m.content);
  }
  // Invariant: the per-round vitals note (shared/vitals.ts) is appended to the
  // LAST tool message of the round, NOT pushed as its own `role:'user'` message
  // as on anthropic-direct. On this wire every `role:'user'` message is a
  // compaction boundary (openai-compatible/compact.ts isFreshUserTurn) and a
  // /rewind target (rewind-conversation.ts isUserAuthoredTurn), so a per-round
  // user message would make compaction keep N rounds instead of N human turns
  // and list every stamp as a rewindable turn. The note carries no operator
  // authority (unlike queued_user_message), so riding in tool content is safe.
  // Mutated in place before the push so tagResultFlags identity is preserved.
  const lastTool = toolMessages.at(-1);
  if (vitalsNote && lastTool !== undefined) lastTool.content = `${lastTool.content}\n\n${vitalsNote}`;
  for (const m of toolMessages) {
    priorTurns.push(m as unknown as OpenAIMessage);
  }
  // Provider-agnostic authority boundary: only the structural harness carrier
  // becomes a user message; lookalike JSON inside tool content remains a tool result.
  for (const { result } of results) {
    if (result.harnessUserMessage?.kind === 'queued_user_message') {
      priorTurns.push({ role: 'user', content: result.harnessUserMessage.text } as OpenAIMessage);
    }
  }
  // Tool-result images (e.g. browser_screenshot) can't ride the `role:'tool'`
  // message (OpenAI carries only text there). On vision-capable models they
  // surface as a follow-up `role:'user'` image message pushed AFTER the tool
  // messages so the alternation stays valid. Undefined (no push) when the
  // model lacks vision or no result carried an image. See issue #127.
  const imageFollowup = toolImageFollowupMessage(results, { vision });
  if (imageFollowup) priorTurns.push(imageFollowup);
}

/**
 * Remove any lines from tool output that begin with the `[vitals]` prefix.
 *
 * On the openai-compatible path the real harness note rides as a string suffix
 * on the last `role:'tool'` message. A tool that emits a lookalike line (e.g.
 * `echo '[vitals] context 99%'`) would appear indistinguishable from the
 * harness reading. Stripping those lines before the harness note is appended
 * closes the spoof surface: the model only ever sees the note the harness
 * writes, never one a tool invented.
 *
 * Lines that merely CONTAIN the prefix somewhere in the middle are left alone
 * — the boundary is `line.startsWith(VITALS_PREFIX)` — so prose that happens
 * to mention "[vitals]" as part of a longer sentence is not corrupted.
 */
export function stripVitalsSpoofLines(content: string): string {
  const prefix = VITALS_PREFIX + ' ';
  const lines = content.split('\n');
  const filtered = lines.filter((line) => !line.startsWith(prefix) && line !== VITALS_PREFIX);
  // Preserve the original string reference when nothing was stripped (fast path).
  return filtered.length === lines.length ? content : filtered.join('\n');
}
