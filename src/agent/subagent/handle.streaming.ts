/**
 * Extracted streaming and result-construction logic for SubagentHandleImpl.
 *
 * These are standalone functions (not class methods) that take the handle
 * instance as their first parameter. The class methods in handle.ts delegate
 * here, keeping handle.ts under the 350-code-line ceiling without altering any
 * public contract or test-visible behaviour.
 *
 * @module agent/subagent/handle.streaming
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { debugLog } from '../../utils/debug.js';
import { StreamIncompleteError, TimeoutError } from '../../utils/errors.js';
import { isMidStreamNetworkTermination } from '../providers/shared/network-termination.js';
import type { MessageChunk } from '../types/message-types.js';
import type { OutputEvent, SubagentProgressSink } from '../types/session-types.js';
import { getCurrentSink } from '../_lib/skill-sink-channel.js';
import { dispatchSubagentStop } from '../subagent-hooks.js';
import { emitSessionPhase } from '../trace/emit.js';
import type { Message } from '../types.js';
import { IdleWatchdog } from './idle-watchdog.js';
import { billingFromUsageRecord, sumBillingUsage } from '../usage.billing.js';
import { TOOL_USE_LOOP_CAPPED } from '../providers/shared/tool-loop-cap.js';
import { SOFT_DEADLINE_WIND_DOWN } from '../providers/shared/soft-deadline.js';
import {
  buildResultFromMessage,
  buildResultFromError,
  createEmptyTrace,
  STREAM_INCOMPLETE,
  type SubagentResult,
  type SubagentStatus,
} from './result.js';

import { buildEmptyBufferError, synthesizeEmptyBufferPartial, synthesizeTimeoutPartial } from './empty-buffer-partial.js';
import type { SubagentHandleImpl } from './handle.js';
import { CappedHandoffAccumulator } from './capped-handoff.js';
import { settleUnreportedBilling, trackBillingStream, type RunBillingContext } from './handle.billing.js';

/**
 * Consume the streaming message iterator, forward events to progressSink,
 * and reconstruct the final Message from terminal events.
 *
 * @param sinkOverride — per-invocation sink that takes precedence over
 *   `handle._progressSink`. Used by `runInBackground` to tee events to the
 *   caller's `onProgress` without permanently mutating the handle's field.
 *
 * @internal
 */
export function streamToFinalMessage<T>(
  handle: SubagentHandleImpl<T>,
  prompt: string | ContentBlockParam[],
  sinkOverride?: SubagentProgressSink,
  billingContext: RunBillingContext = handle._billingContext,
): Promise<Message> {
  return trackBillingStream(handle._pendingBillingStreams, consumeStream(handle, prompt, sinkOverride, billingContext), handle._billingStreamSink);
}

async function consumeStream<T>(
  handle: SubagentHandleImpl<T>,
  prompt: string | ContentBlockParam[],
  sinkOverride: SubagentProgressSink | undefined,
  billingContext: RunBillingContext,
): Promise<Message> {
  let finalMessage: Message | undefined;
  let streamError: Error | undefined;
  const handoff = new CappedHandoffAccumulator();
  let streamRounds = 0;
  // Snapshot current history length so finish() only walks messages from THIS run,
  // preventing cross-turn leakage when a handle is reused (Finding 1, PR #3176).
  handoff.setHistoryBaseline(handle.session.getHistory?.()?.length ?? 0);

  // Reset partial-content accumulator before each run. Surviving across the
  // throw boundary is the whole point — the local `streamedContent` of the
  // previous version got dropped on the floor when the iterator threw.
  handle._lastStreamedContent = '';
  handle._currentTrace = createEmptyTrace();
  // Track the buffer length at the start of each tool-use round so that a
  // mid-round stream_retry can truncate back to the round boundary, discarding
  // only the failed attempt's text while preserving all prior-round content.
  // Mirrors capped-handoff.ts:33 (`this.roundText = ''` on stream_retry) but
  // operates on the cumulative _lastStreamedContent string rather than a
  // per-round local.
  let roundStartLen = 0;

  const activeSink = sinkOverride ?? handle._progressSink ?? getCurrentSink();

  const _sessionModel = handle.session.getSessionMetadata?.()?.model;
  const meta = {
    subagentId: handle.id,
    ...(handle._parentId !== undefined && { parentId: handle._parentId }),
    ...(handle._agentType !== undefined && { agentType: handle._agentType }),
    // Surface the resolved model so the REPL renderer can color the ◉ glyph
    // by model tier. Read from session metadata (set at initialization by the
    // provider); absent until the session negotiates the model with the API.
    ...(_sessionModel !== undefined && { model: _sessionModel }),
  };

  // Progress-aware idle watchdog: fires when the child stream produces no
  // observable OutputEvent for `idleTimeoutMs`, aborting THIS handle's
  // controller — the same one `withTimeout` targets in run() — with an
  // IdleWatchdogError (extends TimeoutError). Because it reuses the controller,
  // the existing AbortGraph cascade, own-budget-vs-cascade classification, and
  // partial-output preservation all apply unchanged; the classification check
  // in run()'s catch reads it as an OWN-budget timeout → 'failed'. A window of
  // `0` (the default for direct constructor callers; the fork site resolves the
  // real value) disables it entirely. Disposed in the `finally` below on every
  // exit path (completion, break, or throw). On fire it emits the
  // `idle_watchdog_fired` trace phase for observability (fire-and-forget so a
  // slow trace write can never delay the abort).
  const idleWatchdog = new IdleWatchdog(
    handle._controller,
    handle._idleTimeoutMs,
    handle.id,
    (info) => {
      void emitSessionPhase(handle._traceWriter, {
        phase: 'idle_watchdog_fired',
        metadata: {
          idleTimeoutMs: info.idleTimeoutMs,
          elapsedSinceLastProgressMs: info.elapsedSinceLastProgressMs,
          lastEventType: info.lastEventType,
        },
      });
    },
  );

  // Wire the inter-round steering callback into the provider session so that
  // _steeringMessages pushed via steer() are delivered at tool-call boundaries.
  // setBeforeNextRound is optional (only present on providers that support it).
  handle.session.setBeforeNextRound?.(handle._beforeNextRound);
  try {
    for await (const event of handle.session.sendMessageStream(prompt)) {
      // A superseded stream owns billing only; do not mutate the retry's trace,
      // stop reason, pause policy, output buffer, or progress delivery.
      if (handle._billingContext !== billingContext) {
        if (event.type === 'done') { processDoneEvent(handle, event, billingContext); break; }
        continue;
      }
      if (activeSink) {
        activeSink(event, meta);
      }
      // Per-subagent conversation log — tee every event to the JSONL writer.
      handle._logWriter?.write(event);
      // Reset (or extend, on a recognized pause) the idle deadline on every
      // streamed event. This is the ONLY progress signal — a real OutputEvent
      // from the provider loop, never a caller-facing heartbeat.
      //
      // Ordering contract (stream_retry): onEvent must be called BEFORE
      // clearPendingTools() below. When event.type === 'stream_retry',
      // inFlightTools is still non-empty here (the stale tool ids from the
      // abandoned stream); onEvent's size > 0 guard silently skips re-arming,
      // which is correct — clearPendingTools() drains the ids and arms the
      // fresh window in the same if-block below, so the two calls together
      // produce exactly one re-arm. Swapping the order would cause onEvent to
      // re-arm on an already-drained set, then clearPendingTools to arm again —
      // leaving the watchdog armed twice on each retry.
      idleWatchdog.onEvent(event);
      // Feed the SAME stream to the wall-clock ceiling's extension policy.
      // Unlike the idle watchdog it ignores everything except provider pause
      // signals (`paused`/`rate_limit`/`resumed`), so child output and tool
      // activity cannot move the ceiling — see PauseAwareCeiling.
      handle._pauseCeiling?.onEvent(event);

      handoff.onEvent(event);
      streamRounds = countRuntimeRounds(handle, event, streamRounds);
      // On a mid-round provider retry, discard the failed attempt's accumulated
      // text by truncating back to the snapshot taken at the round boundary.
      // Text from all prior completed rounds (roundStartLen) is preserved.
      // Mirrors capped-handoff.ts:33 which resets roundText on stream_retry.
      if (event.type === 'stream_retry') {
        handle._lastStreamedContent = handle._lastStreamedContent.slice(0, roundStartLen);
        // Drain stale in-flight tool ids so the watchdog re-arms for the new
        // stream. The replacement stream assigns new tool-use ids; any id
        // registered during the abandoned attempt is never matched by a
        // tool_result in the retried stream, leaving the watchdog suspended
        // indefinitely without this drain. See IdleWatchdog.clearPendingTools.
        idleWatchdog.clearPendingTools();
      }
      // After each completed round (progress event carries roundsUsed), advance
      // the snapshot so the NEXT retry only discards the current round's text.
      if (event.type === 'progress' && typeof event.progress.roundsUsed === 'number') {
        roundStartLen = handle._lastStreamedContent.length;
      }
      if (event.type === 'chunk') {
        processChunkEvent(handle, event.chunk);
      }

      if (event.type === 'message') {
        finalMessage = event.message;
        // Count the turn as soon as the assistant message is received; this
        // ensures error-path traces (where 'done' is never reached) also
        // reflect completed turns.
        handle._currentTrace.turnCount++;
      } else if (event.type === 'error') {
        streamError = event.error;
        break;
      } else if (event.type === 'done') {
        processDoneEvent(handle, event, billingContext);
        break;
      }
    }
  } finally {
    // Clear the steering callback from the provider session so it cannot fire
    // after the stream ends (e.g. if the session is reused or inspected).
    if (handle._billingContext === billingContext) handle.session.setBeforeNextRound?.(undefined);
    // Idempotent: releases the idle timer on EVERY exit path — normal
    // completion, an `error`/`done` break, or a thrown/aborted iterator.
    // Disposing before the post-loop return/throw logic guarantees a
    // completed run never leaves a live (if `.unref()`'d) timer behind.
    idleWatchdog.dispose();
  }

  // The abandoned caller already rejected. Avoid post-loop fallback writes to
  // the retry's stop reason/trace after delivering the old run's billing.
  if (handle._billingContext !== billingContext) {
    return finalMessage ?? { role: 'assistant', content: '', timestamp: new Date() };
  }
  return resolveStreamResult(handle, handoff, finalMessage, streamError);
}

/**
 * Apply a single `chunk` event's payload to the handle's running trace and
 * streamed-content buffer. Called once per chunk event inside the stream loop.
 *
 * @internal
 */
function processChunkEvent<T>(
  handle: SubagentHandleImpl<T>,
  chunk: MessageChunk,
): void {
  if (chunk.type === 'content') {
    handle._lastStreamedContent += chunk.content;
  } else if (chunk.type === 'tool_use_detail') {
    handle._currentTrace.toolCalls.push({
      id: chunk.toolUseId,
      name: chunk.toolName,
      // Privacy: store byte length only — never raw input content, which
      // routinely contains secrets (tokens, file contents, env vars).
      inputBytes: Buffer.byteLength(chunk.toolInput, 'utf8'),
    });
  } else if (chunk.type === 'tool_result') {
    handle._currentTrace.toolResults.push({
      toolUseId: chunk.toolUseId,
      isError: chunk.isError,
      truncated: chunk.truncated,
      sizeBytes: chunk.sizeBytes,
    });
  } else if (chunk.type === 'thinking') {
    handle._currentTrace.thinkingPresent = true;
  }
}

/**
 * Capture stop-reason and usage from a `done` event into the handle's trace.
 * Called once when the stream loop encounters `event.type === 'done'`.
 *
 * @internal
 */
function processDoneEvent<T>(
  handle: SubagentHandleImpl<T>,
  event: { type: 'done'; metadata?: { stopReason?: unknown; usage?: unknown; totalCostUsd?: unknown } },
  context: RunBillingContext,
): void {
  // Capture the turn's stop reason so the post-loop fallback can tell a
  // tool-use-cap termination (which yields a `done` with no assistant
  // message) apart from a genuinely empty stream — and so `runToResult`
  // can surface it on the SubagentResult (persisted on the handle).
  const current = handle._billingContext === context;
  if (current && typeof event.metadata?.stopReason === 'string') {
    handle._lastStopReason = event.metadata.stopReason;
  }
  // Accumulate per-turn USD cost so the success path reports the full run
  // cost rather than just the final drain turn (#3882 case 3).
  if (typeof event.metadata?.totalCostUsd === 'number' && Number.isFinite(event.metadata.totalCostUsd) && event.metadata.totalCostUsd >= 0) {
    context.cumulativeCostUsd = (context.cumulativeCostUsd ?? 0) + event.metadata.totalCostUsd;
  }
  if (typeof event.metadata?.usage === 'object' && event.metadata.usage !== null) {
    const u = event.metadata.usage as Record<string, unknown>;
    // Billing (#3878) accumulates across the run's turns on the handle (the
    // trace is replaced per drain turn). Each `done` carries ONE turn's usage
    // (the provider's per-turn accumulator), so summing is a true total.
    context.total = sumBillingUsage(context.total, billingFromUsageRecord(u));
    const billing = context.total;
    if (current) handle._currentTrace.usage = {
      ...(billing !== undefined ? { billing } : {}),
      inputTokens: typeof u['input_tokens'] === 'number' ? u['input_tokens'] : undefined,
      outputTokens: typeof u['output_tokens'] === 'number' ? u['output_tokens'] : undefined,
      cacheReadTokens:
        typeof u['cache_read_input_tokens'] === 'number'
          ? u['cache_read_input_tokens']
          : undefined,
      cacheCreationTokens:
        typeof u['cache_creation_input_tokens'] === 'number'
          ? u['cache_creation_input_tokens']
          : undefined,
    };
  }
  // Catch arms billing settlement synchronously, before its first await.
  // Status may still be running while the terminal trace write is pending.
  // The amount watermark makes this safe before OR after catch settlement.
  // A live cancelled drain keeps its existing success/catch settlement path.
  // Outside the usage block: a `done` can carry cost without usage.
  if (context.terminalOutcome !== undefined) {
    settleUnreportedBilling(handle, context.terminalOutcome, context);
  }
}

/**
 * Resolve the post-loop stream state to a final Message or throw.
 * Encapsulates all branching after the for-await loop exits — error
 * propagation, cap handoff, buffered-text partial, wind-down synthetic
 * message, cancel/abort throw, and the zero-output StreamIncompleteError.
 *
 * @internal
 */
function resolveStreamResult<T>(
  handle: SubagentHandleImpl<T>,
  handoff: CappedHandoffAccumulator,
  finalMessage: Message | undefined,
  streamError: Error | undefined,
): Message {
  // Improvement 1 (#5498): rescue partial content on mid-stream drop budget
  // exhaustion. When the stream-incomplete retry budget is spent the provider
  // yields an `error` event (not a `turn.completed`), so `streamError` is set
  // and the buffered-partial branch below is never reached. Guard: if the error
  // is a mid-stream cut (StreamIncompleteError from a clean SSE close, or a
  // transport termination like `TypeError: terminated` / ECONNRESET) AND the
  // handle already accumulated assistant text, salvage that text as a
  // STREAM_INCOMPLETE partial instead of throwing. This mirrors the
  // `_lastStreamedContent.length > 0` path below — only the trigger differs
  // (stream error with content vs. clean stream end with no terminal message).
  //
  // Invariant: only mid-stream-cut errors are redirected here. Fatal errors
  // (auth failures, stall timeouts, unrecognised errors) still throw so they
  // surface as `status:'failed'` with the original diagnosis intact. The
  // `_lastStreamedContent` guard ensures a zero-output budget exhaustion still
  // throws and resolves `failed` — there is nothing to salvage.
  if (
    streamError !== undefined &&
    (streamError instanceof StreamIncompleteError || isMidStreamNetworkTermination(streamError)) &&
    handle._lastStreamedContent.length > 0
  ) {
    // Stamp STREAM_INCOMPLETE unconditionally so annotateIfIncomplete fires and
    // the parent model treats the salvaged text as an incomplete partial (not a
    // conclusion). Same rationale as the `_lastStreamedContent` branch below.
    handle._lastStopReason = STREAM_INCOMPLETE;
    return { role: 'assistant', content: handle._lastStreamedContent, timestamp: new Date() };
  }
  if (streamError) throw streamError;
  if (handle._lastStopReason === TOOL_USE_LOOP_CAPPED) {
    return handoff.finish(finalMessage, handle.session);
  }
  if (finalMessage) return finalMessage;
  if (handle._lastStreamedContent.length > 0) {
    // The stream ended with partial assistant text but no terminal `message`
    // event: the child was cut off mid-output (an abort, an early/abnormal
    // provider-stream close, or a provider that ended without a final
    // message). Mark the run non-clean so `runToResult` surfaces it as an
    // incomplete partial (via `stopReason`) instead of a silent success —
    // consumers prepend a parent-visible marker (annotateIfIncomplete).
    //
    // Use unconditional assignment (`=`, not `??=`): a stale tool-stop reason
    // (`tool_use` / `tool_calls`) from the PREVIOUS completed round survives
    // on `_lastStopReason` when an abort lands in the NEXT round before any
    // `done` event is emitted. The `??=` guard preserved that stale reason,
    // causing the run to report `succeeded` and `annotateIfIncomplete` to
    // never fire (#3965). Any genuine terminal reason (end_turn / max_tokens /
    // wind-down) that arrived would have produced a `message` event and exited
    // via the `if (finalMessage) return finalMessage` branch above, so nothing
    // worth preserving can reach here.
    handle._lastStopReason = STREAM_INCOMPLETE;
    return { role: 'assistant', content: handle._lastStreamedContent, timestamp: new Date() };
  }
  // Invariant: both wind-down triggers return incomplete partials, never opaque
  // failures. Round caps use the salvage branch above; the textless wall-clock
  // wind-down retains its existing synthetic marker here.
  if (handle._lastStopReason === SOFT_DEADLINE_WIND_DOWN) {
    const budget = 'wall-clock budget';
    return {
      role: 'assistant',
      content:
        `[subagent ${handle.id} reached its ${budget} before producing a ` +
        `final message; returning a partial result]`,
      timestamp: new Date(),
    };
  }
  // Invariant: a cancelled subagent must NEVER resolve as a succeeded partial.
  // Reaching here means no terminal message, no buffered text, no stream
  // error, and not the tool-use cap — two sub-cases, split by whether the run
  // was cancelled/aborted (mirroring run()'s own catch classification):
  //   - CANCELLED/ABORTED (explicit cancel() sets currentStatus 'cancelled';
  //     an ancestor cascade sets controller.signal.aborted): preserve the
  //     throw so run()'s catch classifies the termination as 'cancelled' —
  //     not a success, not a plain failure.
  //   - Otherwise (an abnormal provider-stream close, or a mid-loop cutoff
  //     with an empty buffer — e.g. the first-token/TTFB timeout guillotines a
  //     connection stalled in the provider SDK's internal 429/503/529
  //     retry-backoff, or an unbounded read-only agent tool-loops without ever
  //     emitting a final turn): throw a distinct StreamIncompleteError (below)
  //     so run()'s catch classifies the termination as 'failed' — NOT a
  //     succeeded-partial. See the History note below.
  if (handle._controller.signal.aborted || handle._currentStatus === 'cancelled') {
    throw new Error(`Subagent ${handle.id} produced no terminal message`);
  }
  // History: this ZERO-OUTPUT branch previously stamped STREAM_INCOMPLETE and
  // RETURNED a synthetic "[… ended without producing a final message …]"
  // placeholder assistant message. Because it RETURNED (not threw), run()'s
  // success path set currentStatus 'succeeded' and runToResult built a
  // status:'succeeded' result — a zero-output timeout reported as a SUCCESS.
  // That false success fooled every consumer whose only gate is
  // `status === 'succeeded'` (it bit the forge skill and mint's phases); the
  // sole thing protecting core consumers was the opt-in annotateIfIncomplete
  // helper. Fix: THROW a distinct, non-opaque StreamIncompleteError. run()'s
  // catch (signal NOT aborted here, status still 'running') takes its
  // non-cascade `else` branch → currentStatus 'failed', and runToResult →
  // buildResultFromError carries this error's message + the preserved
  // stopReason. A consumer's natural `status !== 'succeeded'` check now catches
  // the zero-output run, while describeFailure(result) still reads sensibly.
  //
  // Invariant: stamp STREAM_INCOMPLETE UNCONDITIONALLY (`=`) before the throw
  // so buildResultFromError surfaces stopReason:'stream_incomplete' on the
  // failed result (letting callers distinguish a stream-incomplete failure from
  // an ordinary error). Nothing worth preserving can reach HERE — the cap case
  // returned at the tool_use_loop_capped branch, and cancel/abort threw just
  // above. Any stopReason still set is a clean terminal one (end_turn /
  // max_tokens / interrupted) reached via an empty-text turn the stream
  // consumer drops before emitting a `message` event (see stream-consumer
  // 'assistant.message': `if (event.text)`); none of those describe this
  // zero-output cutoff, so overwrite it unconditionally.
  //
  // Do NOT downgrade this to a returned placeholder to "keep return, don't
  // throw" — throwing is precisely what makes the run classify 'failed'. The
  // original authors' concern (an OPAQUE failure the parent can't act on) is
  // met by StreamIncompleteError's informative, actionable message, not by
  // masking the failure as a success.
  handle._lastStopReason = STREAM_INCOMPLETE;
  throw buildEmptyBufferError(handle.id, handle._currentTrace.toolResults);
}

/**
 * Run the child session and return a {@link SubagentResult}, honoring the
 * output schema if one was provided at construction. Thin wrapper around
 * `run()` that absorbs the throw and builds structured result objects.
 *
 * @internal
 */
export async function runToResult<T>(
  handle: SubagentHandleImpl<T>,
  prompt: string | ContentBlockParam[],
  sinkOverride?: SubagentProgressSink,
): Promise<SubagentResult<T>> {
  try {
    const message = await handle.run(prompt, sinkOverride);
    return buildResultFromMessage(
      handle.id,
      handle._currentStatus,
      message,
      handle._outputSchema,
      handle._currentTrace,
      handle._lastStopReason,
    );
  } catch (err) {
    const result = buildResultFromError<T>(
      handle.id,
      handle._currentStatus,
      err,
      handle._currentTrace,
      handle._lastStopReason,
    );
    // Preserve any assistant text streamed before the failure so the parent
    // receives partial findings rather than just an opaque error. The
    // raw string fragment is the best we have when a structured parse
    // never got a chance to run. `partialOutput` is typed as `T | string`
    // on `SubagentResult` so this assignment is honest — no cast needed.
    if (handle._lastStreamedContent.length > 0) {
      // Streamed text takes precedence; synthesizeTimeoutPartial only fires
      // when the text buffer is empty — so the TimeoutError branch below is
      // unreachable when _lastStreamedContent is non-empty.
      result.partialOutput = handle._lastStreamedContent;
    } else if (err instanceof StreamIncompleteError) {
      // Empty text buffer: synthesize partial from accumulated tool results.
      const p = synthesizeEmptyBufferPartial(handle.id, handle._currentTrace.toolResults);
      if (p !== undefined) result.partialOutput = p;
    } else if (err instanceof TimeoutError && result.status === 'failed') {
      // OWN hard budget fired (a cascaded ancestor timeout classifies as
      // 'cancelled' and is left unchanged): tell the parent how much evidence
      // the incomplete run gathered instead of a bare timeout message.
      const p = synthesizeTimeoutPartial(
        handle.id,
        handle._currentTrace.toolCalls,
        handle._currentTrace.toolResults,
      );
      if (p !== undefined) result.partialOutput = p;
    }
    return result;
  }
}

/**
 * Fire-and-forget run with optional completion callback and per-event progress
 * hook. Rejection is swallowed (logged) so unhandled-rejection events cannot
 * escape into the daemon process.
 *
 * @internal
 */
export function runInBackground<T>(
  handle: SubagentHandleImpl<T>,
  prompt: string,
  onResult?: (result: SubagentResult<T>) => void,
  onProgress?: (event: OutputEvent) => void,
): void {
  let sinkOverride: SubagentProgressSink | undefined;
  if (onProgress) {
    // Build a tee sink that is local to this invocation. We capture the
    // existing sink now and forward to both without touching handle._progressSink,
    // so foreground callers (run / runToResult) are unaffected and repeated
    // runInBackground calls don't accumulate nested wrappers on the field.
    const baseSink = handle._progressSink ?? getCurrentSink();
    sinkOverride = (event, meta) => {
      onProgress(event);
      baseSink?.(event, meta);
    };
  }
  // R1: .catch() is required — if onResult throws, or if a bug allows an
  // error to escape runToResult's own try/catch, the unhandled rejection
  // would leak into the daemon and leave the handle stuck in 'running'.
  // External constraint: Node process-level 'unhandledRejection' — any
  // naked void promise that rejects terminates the process in strict mode.
  void handle.runToResult(prompt, sinkOverride).then((result) => {
    onResult?.(result);
  }).catch((err: unknown) => {
    debugLog('runInBackground: unexpected rejection after runToResult', err);
    console.error('Subagent runInBackground failed unexpectedly:', err);
  });
}

/**
 * Dispatch `SubagentStop` and release the handle from the manager's active
 * map. Shared by `cancel()` and `teardown()` — the only difference between
 * those is pre-work (abort-graph notification, currentStatus mutation).
 * Guarded by `stopDispatched` so concurrent paths fire the hook exactly once.
 *
 * @param options.deferInjectContextToCaller — see {@link SubagentHandle.teardown}.
 *   When true, a produced (non-suppressed) `injectContext` is recorded on
 *   `handle._lastStopInjectContext` for the caller to deliver in-turn INSTEAD
 *   of pushing it to the parent's input-stream/queue channel.
 *
 * @internal
 */
export async function dispatchStopAndRelease<T>(
  handle: SubagentHandleImpl<T>,
  reportedStatus: SubagentStatus,
  options?: { deferInjectContextToCaller?: boolean },
): Promise<void> {
  if (handle._stopDispatched) {
    // The other path already fired the hook. onTerminal() is idempotent on
    // the manager's active-map delete, so calling it again is safe — but we
    // do NOT re-dispatch the hook.
    handle._onTerminal();
    return;
  }
  handle._stopDispatched = true;

  const decision = await dispatchSubagentStop(
    handle._hookRegistry,
    {
      event: 'SubagentStop',
      subagentId: handle.id,
      status: reportedStatus,
      lastMessage: handle._lastMessage,
      agentType: handle._agentType,
      durationMs: handle._lastDurationMs,
      // Always emit the trace, even when empty. SubagentResult.trace is always
      // populated; emitting undefined here created an inconsistent contract
      // where tool-free subagents looked traceless to hook consumers.
      trace: handle._currentTrace,
    },
    handle._traceWriter ? { traceWriter: handle._traceWriter } : {},
  );

  // Invariant: SubagentStop.injectContext is a framework-generated note, not
  // the foreground subagent result and not human-authored text. The final
  // subagent answer has already returned through the `agent` tool result;
  // this side-channel carries only supplemental hook context for the parent.
  //
  // Delivery MUST reach the parent through EXACTLY ONE channel and MUST be
  // gated by abort precedence — a single ordered decision, checked here in
  // strict order so the two channels can never both fire and never both drop:
  //
  //   1. No injectContext produced        → nothing to deliver.
  //   2. Parent is aborting                → suppress (both channels). The
  //        parent's query loop unwinds before it could consume the note;
  //        queuing OR recording it would be a dead letter. Matches the
  //        abort-graph.ts "abort-signal check is unconditional" invariant.
  //   3. deferInjectContextToCaller = true → record on lastStopInjectContext
  //        for the CALLER to deliver in-turn (foreground agent/skill append
  //        it to the returned tool_result). SKIP the queue push — this is the
  //        suppression half of exactly-once. No parentInputStreamRef needed:
  //        the caller owns delivery.
  //   4. Otherwise (queue channel)         → ride along with the parent's
  //        next real user message (queueFrameworkContext). Never a standalone
  //        input-stream message: the provider consumes exactly one
  //        input-stream message per turn, so a pushed message that lands after
  //        the parent's turn ends displaces the user's next real message by
  //        one queue position — every later send is then answered by the
  //        message before it, and the injected text never appears in the
  //        ledger. `pushUserMessage` remains only as a fallback for narrow
  //        parent refs that predate the queue channel.
  // Injection failures are logged, not propagated.
  if (decision.injectContext) {
    if (handle._parentAbortSignal?.aborted) {
      debugLog(
        `Skipping SubagentStop injectContext for ${handle.id}: parent is aborted`,
      );
    } else if (options?.deferInjectContextToCaller) {
      // In-turn delivery: hand the note to the caller (tool_result append)
      // and deliberately do NOT push to the queue — exactly-once.
      handle._lastStopInjectContext = decision.injectContext;
    } else if (handle._parentInputStreamRef) {
      try {
        const ref = handle._parentInputStreamRef;
        if (ref.queueFrameworkContext) {
          ref.queueFrameworkContext(decision.injectContext);
        } else {
          ref.pushUserMessage(decision.injectContext);
        }
      } catch (err) {
        debugLog(`Failed to inject context from SubagentStop handler: ${String(err)}`);
      }
    }
  }

  // Cleanup: remove this child's subscriptions from the workspace store so
  // the store does not hold references to the departed handle's ring buffer.
  // Idempotent — unsubscribeAll is a map iteration and is safe to call even
  // when no subscriptions were registered. Fire synchronously before onTerminal()
  // so the store is clean before the active-map entry is evicted.
  if (handle._workspaceStore !== undefined) {
    try {
      handle._workspaceStore.unsubscribeAll(handle.id);
    } catch {
      // Subscription cleanup is best-effort — never block teardown.
    }
  }

  handle._onTerminal();
}

/**
 * Advance `handle._runtimeRoundsUsed` from this stream's `progress.roundsUsed`
 * values and return the new baseline (the last value seen).
 *
 * Invariant (provider contract): within one stream, `roundsUsed` rises by
 * exactly 1 per progress event inside a segment, and a new segment restarts
 * at 1. No provider re-emits an equal value:
 * - anthropic-direct yields one progress per `turn.iterations += 1`
 *   (loop/tool-round.ts); the TurnAccumulator is shared by retry-tier
 *   replays and Stop-hook continuations (loop.ts `turnState`), and a replay
 *   resumes after the last completed round, so values keep rising.
 * - openai-compatible yields one progress per `round += 1` and resets `round`
 *   to 0 per Stop-hook segment (query/turn-driver.ts); its 401 replay runs
 *   only when no tool was dispatched, i.e. before any progress event.
 * So a value above the baseline adds the delta, and a value at or below it
 * starts a new segment and adds the whole value. Examples: 1,2,3 then 1,2
 * counts 5; 1 then 1 counts 2.
 * @internal exported for tests.
 */
export function countRuntimeRounds<T>(handle: Pick<SubagentHandleImpl<T>, '_runtimeRoundsUsed'>, event: OutputEvent, last: number): number {
  if (event.type !== 'progress' || typeof event.progress.roundsUsed !== 'number') return last;
  const r = event.progress.roundsUsed;
  handle._runtimeRoundsUsed += r > last ? r - last : Math.max(0, r);
  return r;
}
