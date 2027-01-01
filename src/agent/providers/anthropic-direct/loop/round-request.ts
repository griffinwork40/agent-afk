/**
 * Outbound request shaping and connection phase for one anthropic-direct round.
 *
 * Owns everything from "we are about to call the model" up to "we hold a live
 * event stream": the wire projection of tool definitions, the prompt-cache
 * breakpoint stamp, the params build, the connection-phase 529/503 retry, and
 * the arming of both stall watchdogs.
 *
 * Invariant: on a successful open, the two watchdog handles are returned LIVE
 * and their disposal becomes the stream consumer's responsibility. Only the
 * failure and TTFB-re-drive paths dispose here — do not add a blanket
 * `finally`, which would disarm the timers the caller still needs.
 *
 * @module agent/providers/anthropic-direct/loop/round-request
 */

import { RequestTrace, recordRequestWait } from '../../shared/request-trace.js';
import type { ProviderEvent } from '../../../provider.js';
import type {
  AnthropicMessagesCreateParams,
  AnthropicToolDef,
  RunTurnInput,
  WireToolDef,
} from '../types.js';
import { annotateFastError } from '../query/turn-request.js';
import { clampBreakpoints, isCacheEnabled, withMessagesBreakpoint } from '../cache-policy.js';
import { resolveRoundCacheTtl } from './round-request.cache.js';
import { repairOrphanToolUses } from '../query/repair-orphan-tool-uses.js';
import { emitSessionPhase } from '../../../trace/emit.js';
import {
  armFirstByteTimeout,
  throttleExtensionMs,
  type FirstByteTimeoutHandle,
} from '../../shared/first-byte-timeout.js';
import { armStreamStallWatchdog, type StreamStallHandle } from '../../shared/stream-stall-timeout.js';
import type { RoundRetryBudget } from './retry-budget.js';
import { connectionRetryMetadata } from './connection-error.js';
import { createWithRetry, ConnectionOverloadExhaustedError, ConnectionDeadlineError, type ConnectionRetryInfo, type ConnectionLifecycleInfo } from './connection-create.js';
import { awaitCreateWithThrottleSignals } from './throttle-signals.js';
import { getEndpointSemaphore } from '../../../../config/endpoint-semaphore.js';
import { dumpThinkingDiagnostic } from './thinking-diagnostic.js';
import { isNonDefaultSamplingForbiddenModel } from '../resolve-params.js';
import { buildSignatureRetryMessages, isInvalidSignatureError } from './signature-retry.js';
import type { TurnAccumulator } from './turn-accumulator.js';
import { applyImageLimitGuard } from './round-request.image-guard.js';

/**
 * Contract: project an internal {@link AnthropicToolDef} to the wire-safe shape
 * the Anthropic Messages API actually accepts.
 *
 * Strips internal classification metadata (`category`, `concurrencySafe`,
 * `riskClass`) that would otherwise trip a 400
 * `tools.0.custom.<field>: Extra inputs are not permitted` on `messages.create`.
 *
 * The wire boundary type (`AnthropicMessagesCreateParams.tools: WireToolDef[]`)
 * forces every call site to go through a projection like this one — keep it
 * that way.
 */
export function toWireTool(tool: AnthropicToolDef): WireToolDef {
  const { name, description, input_schema } = tool;
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    input_schema,
  };
}

export { createWithRetry, ConnectionDeadlineError, type ConnectionRetryInfo } from './connection-create.js';

/**
 * Acquire the per-endpoint semaphore (if configured for this turn's baseUrl),
 * call `createWithRetry`, and return the resolved stream wrapped so the
 * semaphore is held until the stream is fully exhausted, errors, or is aborted.
 *
 * Holding the slot for the FULL stream lifetime (not just the connection phase)
 * is the correct serialisation point for local single-request servers (Ollama,
 * LM Studio, MLX): the bottleneck is the entire generation, not just the HTTP
 * handshake. The wrapped async iterable releases in its generator `finally`
 * block so every exit path — clean completion, error, or abort — is covered.
 *
 * If the semaphore acquire itself is aborted (via `signal`), the promise
 * rejects with an AbortError and no slot is consumed. Part of #3886.
 *
 * @param turnInput - The turn-level input carrying `baseUrl`,
 *   `endpointConcurrency`, and `signal`; used for semaphore key resolution and
 *   abort propagation. Never forwarded to `createWithRetry`.
 */
async function createWithEndpointSemaphore(
  turnInput: RunTurnInput,
  ...args: Parameters<typeof createWithRetry>
): ReturnType<typeof createWithRetry> {
  const sem = getEndpointSemaphore(turnInput.baseUrl, turnInput.endpointConcurrency);
  if (sem === null) return createWithRetry(...args);

  const waitStart = Date.now();
  try { await sem.acquire(turnInput.signal); }
  finally { recordRequestWait('semaphoreMs', waitStart); }
  const waitMs = Date.now() - waitStart;

  // Trace semaphore wait when non-trivial (> 0 ms recorded).
  if (waitMs > 0) {
    void emitSessionPhase(turnInput.traceWriter, {
      phase: 'endpoint_semaphore_wait',
      durationMs: waitMs,
      resolvedModel: turnInput.model,
      metadata: {
        baseUrl: turnInput.baseUrl ?? '',
        activeCount: sem.activeCount,
      },
    });
  }

  // Wrap the stream so the slot is held until the iterable is exhausted or
  // errors — not just until the HTTP connection is accepted.
  // Guard: if createWithRetry rejects before the generator is constructed the
  // acquired slot would leak permanently. Release on throw, then re-throw.
  let rawStream: Awaited<ReturnType<typeof createWithRetry>>;
  try {
    rawStream = await createWithRetry(...args);
  } catch (e) {
    sem.release();
    throw e;
  }
  return (async function* semaphoreHeld() {
    try {
      yield* rawStream;
    } finally {
      sem.release();
    }
  })();
}

function traceConnectionLifecycle(input: RunTurnInput): (info: ConnectionLifecycleInfo) => void {
  return (info) => { void emitSessionPhase(input.traceWriter, { ...info, resolvedModel: input.model }); };
}

/** Trace callback for connection-phase network retries. Fire-and-forget. */
function traceConnectionRetry(input: RunTurnInput): (info: ConnectionRetryInfo) => void {
  return (info) => {
    void emitSessionPhase(input.traceWriter, {
      phase: 'connection_retry',
      durationMs: info.delayMs,
      resolvedModel: input.model,
      metadata: connectionRetryMetadata(info),
    });
  };
}


/** A live model call: the event stream plus the watchdogs guarding it. */
export interface OpenRoundTransport {
  kind: 'opened';
  request: RequestTrace | undefined;
  events: AsyncIterable<unknown>;
  ttfb: FirstByteTimeoutHandle;
  stall: StreamStallHandle;
  /** When `messages.create` was initiated, for the `model_ttfb` duration. */
  requestStartedAt: number;
}

/**
 * Outcome of trying to open one round's model call.
 *
 * - `opened` — a live stream; the caller owns watchdog disposal from here.
 * - `retry-ttfb` — first-byte stall before any content; watchdogs already
 *   disposed, caller should re-drive the round (budget permitting).
 * - `overload-exhausted` — connection-phase 529/503 budget exhausted; the
 *   caller should route to the CLEAN overload terminal rather than the fatal
 *   error path (M6: same structural gap that existed for mid-stream exhaustion
 *   before #762; both should reach the pause machinery).
 * - `terminated` — a terminal event was already yielded; the turn is over.
 */
export type OpenRoundResult =
  | OpenRoundTransport
  | { kind: 'retry-ttfb'; requestStartedAt: number }
  | { kind: 'overload-exhausted' }
  | { kind: 'terminated' };

/**
 * Stall-watchdog callback for one round. Witness layer: reuse the
 * `idle_watchdog_fired` phase, the established vocabulary for "a
 * progress-aware watchdog fired on unexplained silence"
 * (subagent/idle-watchdog.ts). `source` distinguishes this provider-stream
 * fire from a forked sub-agent's. Fire-and-forget; a slow trace write must
 * never delay the abort.
 */
function traceStreamStall(input: RunTurnInput): (info: { elapsedSinceLastProgressMs: number; stallTimeoutMs: number }) => void {
  return (info) => {
    void emitSessionPhase(input.traceWriter, {
      phase: 'idle_watchdog_fired',
      durationMs: info.elapsedSinceLastProgressMs,
      resolvedModel: input.model,
      metadata: {
        source: 'model-stream',
        stallTimeoutMs: info.stallTimeoutMs,
        elapsedSinceLastProgressMs: info.elapsedSinceLastProgressMs,
      },
    });
  };
}

/** Throttle callback: extend the TTFB bound by the provider's retry-after (see the Invariant at the call site). */
function extendOnThrottle(ttfb: { extend(ms: number): void }): (retryAfterMs: number | undefined) => void {
  return (retryAfterMs) => {
    const extension = throttleExtensionMs(retryAfterMs);
    if (extension !== undefined) ttfb.extend(extension);
  };
}

/**
 * One-shot retry for HTTP 400 "invalid signature in thinking block".
 *
 * Contract: called only when `isInvalidSignatureError` already matched. Strips
 * earlier-turn thinking blocks, re-arms watchdogs (the originals were disposed
 * in the `openRound` catch block), and attempts one more `messages.create`.
 * Returns the `OpenRoundTransport` on success, or `null` when there is nothing
 * to strip or the retry also fails — letting the caller surface the original
 * error unchanged.
 *
 * Why (#2464): a provider switch (Anthropic → OpenAI → Anthropic) replays
 * recovered signed thinking, and whether Anthropic still accepts it is
 * unverified. See loop/signature-retry.ts for `buildSignatureRetryMessages`.
 */
async function* attemptSignatureRetry(
  input: RunTurnInput,
  turn: TurnAccumulator,
  ttfbTimeoutMs: number,
  stallTimeoutMs: number,
  requestStartedAt: number,
  request: RequestTrace | undefined,
  messagesTtl: '5m' | '1h',
): AsyncGenerator<ProviderEvent, OpenRoundTransport | null, void> {
  const retryMessages = buildSignatureRetryMessages(input.messages);
  if (retryMessages === null) return null;
  // Invariant: mutate in place so subsequent rounds in this tool loop see stripped
  // history and do not re-fail with the same stale signatures. The journal differ
  // records this as a truncate+re-append, which is acceptable for this rare path.
  input.messages.splice(0, input.messages.length, ...retryMessages);
  const retryParams = buildRoundParams({
    ...input,
    messages: isCacheEnabled({ baseUrl: input.baseUrl })
      ? withMessagesBreakpoint(input.messages, messagesTtl)
      : input.messages,
    // Wind-down rounds keep the SAME tools array so the request prefix stays
    // byte-identical and server-side prefix/prompt caches remain valid.
    // Anthropic's cache prefix order is tools → system → messages, so dropping
    // tools would invalidate every cached block and force a full re-prefill on
    // the one round that is supposed to be cheap. The model is told not to call
    // tools via the wind-down note in the conversation; any tool_use it returns
    // is settled without dispatch in tool-round.ts.
    tools: input.tools,
  });
  const retryTtfb = armFirstByteTimeout(input.signal, ttfbTimeoutMs);
  const retryStall = armStreamStallWatchdog(retryTtfb.signal, stallTimeoutMs, traceStreamStall(input));
  try {
    const retryEvents = yield* awaitCreateWithThrottleSignals(
      RequestTrace.open(request, () => {
        RequestTrace.connectionRetry();
        return createWithEndpointSemaphore(input, input.client, retryParams, input.headers, retryStall.signal, input.signal, traceConnectionRetry(input), traceConnectionLifecycle(input),
          // Persistent-deadline gate: recheck after each backoff sleep inside the
          // signature-retry connection so a re-send past the deadline surfaces
          // 'deadline' cleanly instead of sending a stale request.
          input.beforeTurnEnd?.shouldStopRound
            ? async () => !!(await input.beforeTurnEnd!.shouldStopRound!(turn.turnCostUsd, input.signal))
            : undefined,
        );
      }),
      input,
      extendOnThrottle(retryTtfb),
    );
    return { kind: 'opened', events: retryEvents, ttfb: retryTtfb, stall: retryStall, requestStartedAt, request };
  } catch (err) {
    // Retry also failed — dispose fresh watchdogs and return null so the caller
    // surfaces the original error unchanged.
    retryTtfb.dispose();
    retryStall.dispose();
    // Persistent deadline fired during the retry connection phase: rethrow so
    // handleSignatureRetry can emit turn.completed cleanly (#5815).
    if (err instanceof ConnectionDeadlineError) throw err;
    return null;
  }
}

/** A null result leaves the original signature error for openRound to surface. */
async function* handleSignatureRetry(
  input: RunTurnInput,
  turn: TurnAccumulator,
  ttfbTimeoutMs: number,
  stallTimeoutMs: number,
  requestStartedAt: number,
  request: RequestTrace | undefined,
  messagesTtl: '5m' | '1h',
): AsyncGenerator<ProviderEvent, OpenRoundTransport | { kind: 'terminated' } | null, void> {
  try {
    const hit = yield* attemptSignatureRetry(input, turn, ttfbTimeoutMs, stallTimeoutMs, requestStartedAt, request, messagesTtl);
    if (hit !== null || !input.signal.aborted) return hit;
    request?.end('aborted');
  } catch (err) {
    if (!(err instanceof ConnectionDeadlineError)) throw err;
    request?.end('deadline');
  }
  yield { type: 'turn.completed', usage: turn.terminalUsage(), sessionId: input.ctx.sessionId };
  return { kind: 'terminated' };
}

/** Everything the connection phase needs from the enclosing turn. */
export interface OpenRoundContext {
  input: RunTurnInput;
  turn: TurnAccumulator;
  /** Read-only here: consulted for the counted per-round TTFB allowance. */
  retry: RoundRetryBudget;
  /** Per-ATTEMPT first-byte bound (already divided by TTFB_MAX_ATTEMPTS). */
  ttfbTimeoutMs: number;
  stallTimeoutMs: number;
}

export function buildRoundParams(input: Pick<RunTurnInput, 'model' | 'maxTokens' | 'messages' | 'system' | 'tools' | 'thinking' | 'effort' | 'temperature' | 'thinkingBlockBinding' | 'fastMode'>): AnthropicMessagesCreateParams {
  const wireTools = input.tools !== null && input.tools.length > 0
    ? input.tools.map(toWireTool)
    : undefined;

  // Guard the Anthropic 4-breakpoint limit across the full request before
  // sending. Strips lowest-value breakpoints deterministically when the
  // assembled payload exceeds the limit — never throws. See clampBreakpoints
  // in cache-policy.ts for the removal priority (tools → older messages →
  // earlier system blocks; end-of-system and end-of-messages are kept last).
  // String system prompts carry no cache_control and will not trigger a clamp.
  // clampBreakpoints<WireToolDef> is generic: the output tools type matches the
  // input exactly, so no re-cast is needed at the call site.
  const systemBlocks = Array.isArray(input.system) ? input.system : undefined;
  const clamped = clampBreakpoints({
    system: systemBlocks,
    tools: wireTools,
    messages: input.messages,
  });
  // Use the clamped system array when the original was an array; fall back to
  // the original (string or null) for the other cases so the type contract
  // of AnthropicMessagesCreateParams.system is preserved exactly.
  const resolvedSystem: typeof input.system = Array.isArray(input.system)
    ? ((clamped.system != null ? [...clamped.system] : undefined) ?? input.system)
    : input.system;
  const resolvedTools = clamped.tools;

  return {
    model: input.model, max_tokens: input.maxTokens, messages: [...clamped.messages], stream: true,
    ...(resolvedSystem !== null ? { system: resolvedSystem } : {}),
    ...(resolvedTools !== undefined && resolvedTools.length > 0 ? { tools: [...resolvedTools] } : {}),
    ...(input.thinking !== undefined || input.thinkingBlockBinding !== undefined
      ? {
          thinking: input.thinkingBlockBinding !== undefined
            ? { ...(input.thinking ?? { type: 'adaptive' as const }), block_binding: input.thinkingBlockBinding }
            : input.thinking!,
        }
      : {}),
    ...(input.effort !== undefined ? { output_config: { effort: input.effort } } : {}),
    ...(input.temperature !== undefined && !isNonDefaultSamplingForbiddenModel(input.model) ? { temperature: input.temperature } : {}),
    ...(input.fastMode === true ? { speed: 'fast' as const } : {}),
  };
}

function repairRoundHistory(input: RunTurnInput): void {
  // Invariant: last-resort orphan repair. The primary defense lives in
  // query-turn-driver.ts (repairOrphanToolUses before each new user turn) and
  // tool-round.ts (rollback splice on throw). This third site guards against
  // any corruption path that evades both: a mid-turn abort between the
  // assistant push and the tool_result commit where the rollback did not fire,
  // a retry-layer replay that re-enters runTurn with stale history, or an
  // auto-compaction / microcompaction edge that drops a tool_result without
  // removing its paired tool_use. Runs before every messages.create, which is
  // the only site that surfaces the 400 — so catching it here eliminates the
  // entire class of orphan-induced request failures. The function is a no-op
  // when history is healthy (single linear scan), so the overhead is negligible.
  //
  // Diagnostic (#2136): when repair fires here it means corruption evaded BOTH
  // prior defenses — high-signal event. Capture the report and emit an
  // `orphan_repair` session_phase trace event so the shape of the corruption
  // is preserved for analysis. The emit is fire-and-forget (consistent with
  // other phase events in this file) and never delays the request.
  const orphanRepairReport = repairOrphanToolUses(input.messages);
  if (orphanRepairReport !== null) {
    void emitSessionPhase(input.traceWriter, {
      phase: 'orphan_repair',
      resolvedModel: input.model,
      metadata: {
        hoistedIndices: orphanRepairReport.hoistedMessageIndices.join(','),
        orphanIds: orphanRepairReport.orphanToolUseIds.join(','),
        assistantIndices: orphanRepairReport.orphanAssistantIndices.join(','),
        bridgedIndices: orphanRepairReport.bridgedIndices.join(','),
        messageCount: orphanRepairReport.messageCountBefore,
        shapeBefore: orphanRepairReport.shapeBefore,
      },
    });
  }
}

/**
 * Build this round's request, send it, and hand back a live event stream.
 *
 * Yields any `rate_limit` events surfaced while the create promise is parked.
 */
export async function* openRound({
  input,
  turn,
  retry,
  ttfbTimeoutMs,
  stallTimeoutMs,
}: OpenRoundContext): AsyncGenerator<ProviderEvent, OpenRoundResult, void> {
  repairRoundHistory(input);
  // Per-image size ceilings (pixel: 8 000 px, or 2 000 px when >20 images;
  // bytes: 10 MB of base64): replace oversized images with imageOmitted text
  // so one bad image cannot poison the session with a permanent HTTP 400.
  // Invalidates the journal for the in-place edit and hands back one operator
  // notice for this round. Never throws.
  const imageNotice = applyImageLimitGuard(input);
  if (imageNotice !== null) yield imageNotice;

  // Journal commit point: history is final for this request (orphan repair and
  // image degradation applied, cache marker not yet stamped — the clone below
  // never reaches stored history). Captures the new user turn and the previous
  // round's tool_result turn with its FULL content.
  input.journalSync?.sync(input.messages);

  // Stamp a prompt-cache breakpoint on the last content block of the last
  // message before sending — non-mutating clone-and-stamp so the marker never
  // accumulates back into stored history. Cache lookup walks back over
  // prefix-hash matches up to a 20-block window, so the moving marker still
  // hits prior writes within the tool-use loop and across consecutive turns.
  // The TTL is chosen from the age of the PREVIOUS request's cache write
  // (`turn.lastRequestStartedAt`, read before this request overwrites it), so a
  // slow stream + tool round that outlived the 5m window upgrades to 1h (#5415).
  // See resolveRoundCacheTtl for the retry-ttfb / gap-clock invariant (#6062).
  const cacheOn = isCacheEnabled({ baseUrl: input.baseUrl });
  const messagesTtl = resolveRoundCacheTtl(
    input.subagentId !== undefined,
    turn.lastRequestStartedAt,
    input.traceWriter,
    input.model,
    cacheOn,
  );
  const messagesForRequest = cacheOn
    ? withMessagesBreakpoint(input.messages, messagesTtl)
    : input.messages;

  const params: AnthropicMessagesCreateParams = buildRoundParams({
    ...input,
    messages: messagesForRequest,
    // Wind-down rounds keep the SAME tools array so the request prefix stays
    // byte-identical and server-side prefix/prompt caches remain valid.
    // Anthropic's cache prefix order is tools → system → messages, so dropping
    // tools would invalidate every cached block and force a full re-prefill on
    // the one round that is supposed to be cheap. The model is told not to call
    // tools via the wind-down note in the conversation; any tool_use it returns
    // is settled without dispatch in tool-round.ts.
    tools: input.tools,
  });

  // Witness layer: stamp request-initiation time so the model_ttfb phase can
  // report time-to-first-byte for THIS model API call.
  const requestStartedAt = Date.now();
  const request = input.traceWriter && turn.requests.start(
    input.traceWriter, 'anthropic', input.model, input.subagentId, input.effort, requestStartedAt,
  );
  let handedOff = false;
  // Arm the TTFB stall timer for THIS round. `ttfb.signal` is the request
  // signal (caller's turn signal chained with the stall timer). The stream
  // consumer cancels the timer the instant the first CONTENT token arrives, so
  // a stream that is producing content is never aborted; only a call that fails
  // to stream any content token (text/thinking delta, tool_use, or the
  // end-of-stream turn-result) within the bound trips it. message_start and
  // keep-alive pings yield no translated output, so they do NOT count — a call
  // whose FIRST token is slower than the bound is treated as a stall.
  const ttfb = armFirstByteTimeout(input.signal, ttfbTimeoutMs);
  // Arm the POST-first-byte stall watchdog for THIS round, CHAINED onto
  // `ttfb.signal` so the request signal carries all three abort sources (user
  // interrupt → TTFB stall → mid-stream stall) in one linked signal. It stays
  // DORMANT until the first translated event calls `stall.progress()`, so the
  // pre-first-byte window remains governed solely by the TTFB bound and the two
  // can never both be pending. Every subsequent event re-arms it, so only
  // genuine silence — not slowness — can fire it.
  const stall = armStreamStallWatchdog(ttfb.signal, stallTimeoutMs, traceStreamStall(input));

  try {
    // Race the create await against the out-of-band throttle queue so a
    // 429/503/529 backoff the SDK sleeps out INSIDE this call surfaces as a
    // LIVE `rate_limit` event (see awaitCreateWithThrottleSignals). Without the
    // queue this is a plain `await createWithRetry(...)`. The generator's return
    // value is the resolved stream iterable; a create rejection propagates here
    // exactly as a direct await would.
    const events = yield* awaitCreateWithThrottleSignals(
      RequestTrace.open(request, () => createWithEndpointSemaphore(
        input,
        input.client,
        params,
        input.headers,
        // `stall.signal` is `ttfb.signal` chained with the mid-stream stall
        // watchdog, so the one request signal covers user interrupt + TTFB
        // stall + post-first-byte stall. When either watchdog is disabled its
        // arm() returns the base signal unchanged, so this degrades cleanly.
        stall.signal,
        input.signal,
        traceConnectionRetry(input),
        traceConnectionLifecycle(input),
        // Persistent-mode deadline gate: recheck after each backoff sleep so a
        // connection retry that runs past the deadline surfaces 'deadline' and
        // ends the turn cleanly instead of re-sending the request.
        input.beforeTurnEnd?.shouldStopRound
          ? async () => !!(await input.beforeTurnEnd!.shouldStopRound!(turn.turnCostUsd, input.signal))
          : undefined,
      )),
      input,
      // Invariant: the TTFB bound is armed ABOVE this call, so its window spans
      // connect + every 429/503/529 backoff the SDK sleeps out INSIDE
      // messages.create + prefill — not prefill alone. Under sustained
      // throttling the backoff alone can consume most of the default 180s
      // (throttle-signals.ts documents ~140s for two retries), so the bound
      // fires on a request that was never given a chance to stream and the
      // failure is reported as a first-byte stall. Forgive only EXPLAINED
      // waiting: extend by the provider's own retry-after (plus slack), and
      // leave the bound untouched when no window was communicated, so
      // unexplained silence still trips on schedule. Same policy the forked
      // subagent idle watchdog applies via pause-window.ts.
      extendOnThrottle(ttfb),
    );
    handedOff = true;
    return { kind: 'opened', events, ttfb, stall, requestStartedAt, request };
  } catch (err) {
    // A TTFB timeout aborts before the first byte (connection-phase stall).
    // Distinguish it from a user interrupt (input.signal) and, while the
    // round's counted TTFB budget holds allowance, re-drive instead of
    // erroring.
    if (ttfb.timedOut() && !input.signal.aborted && retry.canRetryTtfb()) {
      ttfb.dispose();
      stall.dispose();
      request?.end('retry', 'ttfb');
      return { kind: 'retry-ttfb', requestStartedAt };
    }
    ttfb.dispose();
    stall.dispose();
    if (input.signal.aborted) {
      request?.end('aborted');
      yield {
        type: 'turn.completed',
        usage: turn.terminalUsage(),
        sessionId: input.ctx.sessionId,
      };
      return { kind: 'terminated' };
    }
    // M6: connection-phase 529/503 budget exhausted. Route to the CLEAN overload
    // terminal (same path as mid-stream exhaustion) so the pause machinery in
    // `overload-pause-tier.ts` can park-and-probe rather than hard-aborting the
    // session. The sentinel type lets us distinguish this from every other error
    // without modifying `isTransientServerError` or the outer type union.
    if (err instanceof ConnectionOverloadExhaustedError) {
      request?.end('overload-exhausted');
      return { kind: 'overload-exhausted' };
    }
    // Persistent-mode deadline crossed during connection-phase backoff: end the
    // turn cleanly (shouldStopRound already recorded the outcome in PersistentModeState).
    if (err instanceof ConnectionDeadlineError) {
      request?.end('deadline');
      yield { type: 'turn.completed', usage: turn.terminalUsage(), sessionId: input.ctx.sessionId };
      return { kind: 'terminated' };
    }
    const e = annotateFastError(err, input.fastMode === true);
    if (isInvalidSignatureError(e)) {
      const result = yield* handleSignatureRetry(input, turn, ttfbTimeoutMs, stallTimeoutMs, requestStartedAt, request, messagesTtl);
      if (result !== null) {
        handedOff = result.kind === 'opened';
        return result;
      }
    }
    if (e.message.includes('thinking')) {
      dumpThinkingDiagnostic(input.messages, e);
    }
    request?.end('error');
    yield { type: 'error', error: e };
    return { kind: 'terminated' };
  } finally {
    if (handedOff) {
      request?.connected();
      // Only a handed-off request wrote (or refreshed) the cache; a failed or
      // re-driven attempt must not reset the gap clock.
      turn.lastRequestStartedAt = requestStartedAt;
    } else request?.end('aborted'); // generator closed while yielding a throttle notice
  }
}
