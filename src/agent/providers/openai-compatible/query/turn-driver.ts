/**
 * Per-turn inner loop for the openai-compatible provider.
 *
 * Extracted from `query.ts` (350-code-line ceiling) — see issue #2565.
 * Mirrors the Anthropic provider's `query-turn-driver.ts` split.
 *
 * Context contract:
 *   The caller (OpenAICompatibleQuery) implements `TurnDriverContext` and
 *   passes `this` directly, so every accessor reflects the live instance.
 *   Never pass a plain object literal with getters — `this` inside those
 *   getters would be the literal, not the query instance.
 *
 * @module agent/providers/openai-compatible/query/turn-driver
 */

import type { ProviderEvent, ProviderUsage, ProviderUserTurn } from '../../../provider.js';
import { addPersistentCost } from '../../../persistent/continuation.js';
import { sumProviderUsage } from '../../../usage.js';
import { DenialCircuitBreakerError } from '../../../../utils/errors.js';
import {
  TOOL_USE_LOOP_CAPPED,
  resolveMaxToolIterations,
  shouldWindDown,
  roundDeliveryNotice,
} from '../../shared/tool-loop-cap.js';
import {
  SOFT_DEADLINE_WIND_DOWN,
  softDeadlineExpired,
} from '../../shared/soft-deadline.js';
import { buildRoundProgressEvent } from './turn-driver.progress.js';
import { supportsVision } from '../../../model-capabilities.js';
import { usageFromState, finalizedToolCalls, type StreamState } from '../translate.js';
import { checkContextOverflow } from './context-overflow.js';
import { roundContextWindowTokens } from './turn-driver.context-window.js';
import { windDownForContextPressure, canSynthesizeUnderPressure, relieveChildContextPressure } from './context-pressure.js';
import { CONTEXT_PRESSURE_WIND_DOWN } from '../../shared/context-pressure.js';
import {
  runIteration,
  finishTurn,
  pushUserTurn,
  type IterationContext,
  type FinishTurnContext,
} from './turn-iteration.js';
import { runIterationWithOverloadPause } from './overload-pause-tier.js';
import { runIterationWithQuotaLimitPause } from './usage-limit-tier.js';
import { isModelFallbackArmed } from '../../shared/model-fallback-armed.js';
import type { ToolResult } from '../../anthropic-direct/types.js';
import type { AbortCoordinator } from '../../shared/abort-coordinator.js';
import { dispatchAndAppendToolCalls } from './dispatch-append.js';
import { buildVitalsNote, type VitalsInput } from '../../shared/vitals.js';
import type { ToolDispatcher } from '../../anthropic-direct/tool-dispatcher.js';
import type { TraceSink } from '../../../trace/writer.js';
import type { OpenAIMessage } from '../messages.js';
import type { OpenAIJournalWiring } from './journal-wiring.js';
import type { AgentConfig } from '../../../types/config-types.js';
import type { OpenAIAuthResolution } from '../auth.js';
import { emitSessionPhase } from '../../../trace/emit.js';
import type { TurnTrace } from '../../shared/turn-trace.js';
import { emitTurnTerminal } from './turn-driver.emit-terminal.js';
import { windDownFinalText } from './wind-down-final.js';
import { applyAndSyncSteering } from './turn-driver.steering.js';
import { recoverTruncatedToolCall, truncatedToolNames } from './turn-driver.truncation-recovery.js';

/**
 * Marker text emitted as the final assistant message when context pressure
 * forces an incomplete wind-down (Fix #3963-B).
 * Exported so tests can import the production definition instead of duplicating
 * the literal.
 */
export const INCOMPLETE_MARKER =
  'Context capacity exhausted. Partial tool outputs are journaled; resume from saved work.';

/** Full context the inner turn driver needs from the owning query. */
export interface TurnDriverContext extends IterationContext, FinishTurnContext {
  /** Abort coordinator — shared with the outer turn loop. */
  readonly abort: AbortCoordinator;
  readonly toolDispatcher: ToolDispatcher | undefined;
  /** The active turn's witness bracket; set by the provider for each turn. */
  readonly turnTrace: TurnTrace | undefined;
  readonly traceWriter: TraceSink | undefined;
  /** Options bag — read for config.subagentId, config.maxToolUseIterations, etc. */
  readonly opts: {
    readonly config: AgentConfig;
    readonly auth: OpenAIAuthResolution;
  };
  readonly journal: OpenAIJournalWiring;
  readonly priorTurns: OpenAIMessage[];
  readonly initSessionId: string;
  /** Mutable — must read live; changed by setModel(). */
  readonly currentModel: string;
  /** Mutable — must read live; changed by setPermissionMode(). */
  readonly currentPermissionMode: string;
  /** Mutable — set true by close(). */
  readonly closed: boolean;
  /** Inter-round steering callback; set via setBeforeNextRound(). Read live. */
  readonly beforeNextRound: (() => string | undefined) | undefined;
  /**
   * Provider-side seam: blocking Stop hook → same-turn continuation (issue #2714).
   * Mirrors RunTurnInput.beforeTurnEnd for the anthropic-direct provider.
   * Called once per natural turn end (not wind-down, not abort, not truncation).
   * Returns `{ continueWith: string }` to continue the turn, or undefined to end.
   *
   * Finding 3: optional second arg threads the just-finished assistant text
   * directly so buildStopContext doesn't need to scan stale history.
   */
  readonly beforeTurnEnd: (import('../../../provider.js').BeforeTurnEndFn) | undefined;
}

// Extracted to turn-driver.steering.ts (350-code-line ceiling).
export { applyBeforeNextRound, applyAndSyncSteering } from './turn-driver.steering.js';

/**
 * Build a composited iteration factory: quota-limit park (outer) wrapping
 * overload-pause (inner) wrapping the raw stream iteration.
 *
 * Extracted so `runTurnInner` stays under the 200-line function ceiling.
 * All parameters are explicit — no closure over outer locals.
 */
function makeCompositeIteration(
  ctx: TurnDriverContext,
  controller: AbortController,
  vision: boolean,
  windDownReason: typeof TOOL_USE_LOOP_CAPPED | typeof SOFT_DEADLINE_WIND_DOWN | typeof CONTEXT_PRESSURE_WIND_DOWN | null,
  firstRequestOfTurn: boolean,
  synthesisTurns?: OpenAIMessage[],
  shouldStop?: () => Promise<boolean>,
): ReturnType<typeof runIterationWithQuotaLimitPause> {
  return runIterationWithQuotaLimitPause(
    () => runIterationWithOverloadPause(
      () => runIteration(ctx, controller, vision, windDownReason, synthesisTurns, shouldStop),
      {
        surface: ctx.opts.config.surface,
        traceWriter: ctx.traceWriter,
        signal: controller.signal,
        isClosed: () => ctx.closed,
        sessionId: ctx.initSessionId,
      },
    ),
    {
      autoResumeOnUsageLimit: ctx.opts.config.autoResumeOnUsageLimit ?? true,
      traceWriter: ctx.traceWriter,
      signal: controller.signal,
      isClosed: () => ctx.closed,
      sessionId: ctx.initSessionId,
      // Live read: the router's predicate is consulted only when the tier decides.
      fallback: { firstRequestOfTurn, isArmed: () => isModelFallbackArmed(ctx.opts.config), model: ctx.currentModel },
    },
  );
}

/**
 * Dispatch tool calls, append history, and sync the journal.
 * Extracted helper so `runTurnInner` stays under 200 lines.
 */
async function* dispatchAndAppend(
  ctx: TurnDriverContext,
  state: StreamState,
  signal: AbortSignal,
  vision: boolean,
  vitals: Pick<VitalsInput, 'turnStartedAt' | 'softDeadlineMs' | 'contextTokens'>,
): AsyncGenerator<ProviderEvent, ToolResult | undefined> {
  // Subscription usage stays off here: Codex windows refresh on demand only, so
  // a per-round reading would usually be stale (docs/usage-awareness.md).
  const vitalsNote = buildVitalsNote({ ...vitals, model: ctx.currentModel, subagentId: ctx.opts.config.subagentId });
  const denialTrip = yield* dispatchAndAppendToolCalls({
    state,
    signal,
    vision,
    toolDispatcher: ctx.toolDispatcher,
    traceWriter: ctx.traceWriter,
    priorTurns: ctx.priorTurns,
    sessionId: ctx.initSessionId,
    subagentId: ctx.opts.config.subagentId,
    vitalsNote,
  });
  ctx.journal.sync(ctx.priorTurns); // commit point: tool round (full results) on disk
  return denialTrip;
}

/**
 * Inject a round-cap delivery notice into the last tool-result message so the
 * model sees the budget reminder before its next reply.  Extracted from
 * `runTurnInner` to keep it under the 200-line function ceiling.
 *
 * Every producer of `role:'tool'` messages emits string content (see the
 * invariant on `OpenAIToolResultMessage` in `../loop.ts`), so only the string
 * shape is handled. When no injectable tool message exists, a
 * `round_cap_notice_dropped` trace event is emitted instead of dropping silently.
 */
export function injectRoundCapNotice(
  priorTurns: OpenAIMessage[],
  round: number,
  maxIterations: number,
  traceWriter: TraceSink | undefined,
): void {
  const notice = roundDeliveryNotice(round, maxIterations);
  if (!notice) return;
  const lastTool = [...priorTurns].reverse().find(m => m.role === 'tool');
  if (lastTool && typeof lastTool.content === 'string') {
    lastTool.content += '\n\n' + notice;
    return;
  }
  // No injectable tool message found — emit an observable signal.
  void emitSessionPhase(traceWriter, {
    phase: 'round_cap_notice_dropped',
    metadata: { provider: 'openai-compatible', round },
  });
}

/**
 * Push the final assistant message to history and invoke the stop-hook seam.
 * Returns the `continueWith` string if the hook wants a same-turn continuation,
 * or `undefined` to let the turn end normally.
 *
 * Extracted from `runTurnInner` to keep it under the 200-line function ceiling.
 * All parameters are explicit — no closure over outer locals.
 */
async function pushAssistantAndCheckStopHook(
  ctx: TurnDriverContext,
  finalAssistantText: string,
  finalReasoningText: string,
  finalReasoningField: 'reasoning_content' | 'reasoning',
  finishReason: StreamState['finishReason'],
  windDownReason: typeof TOOL_USE_LOOP_CAPPED | typeof SOFT_DEADLINE_WIND_DOWN | typeof CONTEXT_PRESSURE_WIND_DOWN | null,
  controller: AbortController,
  stopHookContinuation: number,
  turnCostUsd: number | undefined,
): Promise<string | undefined> {
  // Push the final assistant turn to history. Echo reasoning under the same
  // wire field it arrived in (Cerebras uses `reasoning`; DeepSeek uses
  // `reasoning_content`) so the next request is not rejected with HTTP 400.
  if (finalAssistantText.length > 0) {
    const assistantTurn: OpenAIMessage = {
      role: 'assistant',
      content: finalAssistantText,
    };
    if (finalReasoningText.length > 0) {
      assistantTurn[finalReasoningField] = finalReasoningText;
    }
    ctx.priorTurns.push(assistantTurn);
  }

  // stop-hook-continuation rule: call beforeTurnEnd ONLY on natural ends.
  // Guards (same as anthropic-direct/loop.ts):
  //   - abort: signal already fired → skip (hook must not fight the budget)
  //   - only an explicit successful stop qualifies, never failed/filtered/incomplete
  //   - wind-down round: iteration cap / soft-deadline → skip
  const isNaturalEnd = !controller.signal.aborted
    && finishReason === 'stop'
    && windDownReason === null;

  if (isNaturalEnd && ctx.beforeTurnEnd !== undefined) {
    // Finding 3: pass finalAssistantText so buildStopContext gets fresh data
    // directly from the provider rather than scanning stale history.
    const seamResult = await ctx.beforeTurnEnd(stopHookContinuation, finalAssistantText, { turnCostUsd });
    if (seamResult?.continueWith) {
      return seamResult.continueWith;
    }
  }
  return undefined;
}


/** Run the preflight with the live model/auth settings, keeping the driver bounded. */
export function turnContextOverflow(ctx: TurnDriverContext): Error | null {
  return checkContextOverflow(
    ctx.lastUsage,
    ctx.currentModel,
    ctx.opts.config.maxOutputTokens,
    ctx.opts.config.model ?? ctx.currentModel,
    ctx.opts.auth.source === 'chatgpt-oauth',
  );
}

/** Build a request-only relief view without replacing live history or journal slots. */
function pressureSynthesisTurns(ctx: TurnDriverContext, appendedAt: number): OpenAIMessage[] | undefined {
  const turns = ctx.priorTurns.slice();
  return windDownForContextPressure(ctx, appendedAt, turns) ? turns : undefined;
}

/**
 * Build a persistent-deadline gate callback for the connection-phase backoff.
 *
 * Returns a function that calls `shouldStopRound` with the LIVE `turnCostUsd`
 * (read at call time via `getTurnCostUsd`) and signals via `stoppedRef` when
 * it fires, so the caller can emit `finishTurn` on the null-result path.
 * Returns `undefined` when no deadline gate is configured (persistent mode off).
 *
 * Extracted from `runTurnInner` to keep it under the 200-line ceiling.
 * All parameters are explicit — no implicit closure over outer locals.
 */
function buildConnectionShouldStop(
  ctx: TurnDriverContext,
  signal: AbortSignal,
  getTurnCostUsd: () => number | undefined,
  stoppedRef: { value: boolean },
): (() => Promise<boolean>) | undefined {
  if (!ctx.beforeTurnEnd?.shouldStopRound) return undefined;
  return async () => {
    const stop = !!(await ctx.beforeTurnEnd!.shouldStopRound!(getTurnCostUsd(), signal));
    if (stop) stoppedRef.value = true;
    return stop;
  };
}

/**
 * Fold one round's provider usage into the running accumulator and update
 * the context's last-usage snapshot. Extracted from `runTurnInner` to keep
 * it under the 200-line function ceiling.
 */
function accumulateRoundUsage(
  ctx: TurnDriverContext,
  state: StreamState,
  prior: ProviderUsage,
): { accumulated: ProviderUsage; roundUsage: ProviderUsage } {
  const pricedModel = ctx.useOpenAIPricing ? ctx.currentModel : undefined;
  const roundUsage = usageFromState(state, pricedModel, ctx.fastTier.confirmedFast());
  const accumulated = sumProviderUsage(prior, roundUsage);
  // Context-window footprint for this round; carries the last known value
  // forward (never 0) when the round had no usage. See the helper's Contract.
  accumulated.contextWindowTokens = roundContextWindowTokens(roundUsage, ctx.lastUsage);
  ctx.lastUsage = accumulated;
  return { accumulated, roundUsage };
}

/**
 * Drive a single user turn through the model + tool loop.
 *
 * This is the body of `OpenAICompatibleQuery._runTurnInner`, extracted here so
 * query.ts stays under the 350-code-line ceiling and `_runTurnInner` (now a
 * one-line delegate) stays under the 200-line function ceiling.
 *
 * Loop shape:
 *   1. Admit the segment before pushing its user message onto priorTurns.
 *   2. runIteration: one model call → stream → translate.
 *   3. If tools: dispatchAndAppend → GOTO 2.
 *   4. Else: emit assistant.message + turn.completed, exit.
 */
export async function* runTurnInner(
  ctx: TurnDriverContext,
  content: ProviderUserTurn['content'],
  controller: AbortController,
  turnStartTime: number,
  taskId: string,
): AsyncGenerator<ProviderEvent> {
  // Vision is fixed for the turn — model can only change between turns.
  const vision = supportsVision(ctx.currentModel);

  // Context-overflow guard (#962): fail fast before the provider rejects
  // with 400. The outer query owns the abort slot across every segment.
  const overflowErr = turnContextOverflow(ctx);
  if (overflowErr) {
    yield { type: 'error', error: overflowErr };
    return;
  }

  // Count every same-turn re-entry and keep the budget across all segments.
  let stopHookContinuation = 0;
  let turnCostUsd: number | undefined = 0;
  // Mutable content cursor — updated to the continuation message on each
  // blocking Stop hook re-entry instead of recursing.
  let currentContent = content;

  // Fix #3930: hoist the turn-level usage accumulator OUTSIDE the outer loop
  // so usage from earlier segments is carried forward across Stop-hook
  // continuations. Previously this was reset at the top of each iteration,
  // causing earlier segments' tokens to drop out of the billing rollup.
  let turnUsage: ProviderUsage = {
    stopReason: null,
    resultSubtype: 'success',
    isError: false,
  };

  const maxIterations = resolveMaxToolIterations(ctx.opts.config.maxToolUseIterations);
  const softDeadlineMs = ctx.opts.config.softDeadlineMs ?? 0;

  // Outer loop: each iteration is one "mini-turn" (initial + any continuations
  // triggered by a blocking Stop hook). The vast majority of runs execute
  // exactly once; only blocking Stop hooks cause a second iteration.
  for (;;) {
    // Per-segment accumulators — reset each iteration so each segment starts
    // fresh. Segment usage is summed into `turnUsage` (turn scope) at round end.
    let accumulatedUsage: ProviderUsage = {
      stopReason: null,
      resultSubtype: 'success',
      isError: false,
    };
    let synthesisTurns: OpenAIMessage[] | undefined;
    let finishReason: StreamState['finishReason'] = null;
    let finalAssistantText = '';
    let finalReasoningText = '';
    let finalReasoningField: 'reasoning_content' | 'reasoning' = 'reasoning_content';
    let windDownReason: typeof TOOL_USE_LOOP_CAPPED | typeof SOFT_DEADLINE_WIND_DOWN | typeof CONTEXT_PRESSURE_WIND_DOWN | null = null;
    let round = 0;
    let toolCallCount = 0;
    // Invariant: tool calls that were being streamed when the output cap cut the
    // round off. `isToolCallStop` returns false for any truncation finish reason,
    // so a call truncated mid-arguments sets needsToolDispatch=false and is
    // discarded in-memory — it never reaches `dispatchAndAppend`, which is the
    // ONLY site that builds an assistant `tool_calls` message. That silent drop
    // is correct (a half-built call would poison history with an incomplete id).
    // The names are captured here for `emitTurnTerminal`'s truncation notice.
    let droppedToolNames: string[] = [];
    const recovery = { consecutive: 0 };

    // Recheck before every request, including after a slow tool or a nudge.
    for (;;) {
      const stop = controller.signal.aborted || await ctx.beforeTurnEnd?.shouldStopRound?.(turnCostUsd, controller.signal);
      if (stop || controller.signal.aborted || ctx.closed) {
        yield* finishTurn(ctx, sumProviderUsage(turnUsage, accumulatedUsage), turnStartTime);
        return;
      }
      // Only admitted prompts may enter history, checkpoint links or the journal.
      if (round === 0) pushUserTurn(ctx, currentContent, stopHookContinuation === 0);

      // Only the turn's first request may ask for a model fallback: a later
      // round or Stop-hook segment already yielded output the replay would repeat.
      const firstRequest = round === 0 && stopHookContinuation === 0;
      // Persistent deadline gate inside connection-phase backoff (issue #5769).
      const stoppedRef = { value: false };
      const shouldStop = buildConnectionShouldStop(ctx, controller.signal, () => turnCostUsd, stoppedRef);
      const result = yield* makeCompositeIteration(ctx, controller, vision, windDownReason, firstRequest, synthesisTurns, shouldStop);
      if (result === null) {
        if (controller.signal.aborted || ctx.closed || stoppedRef.value) {
          yield* finishTurn(ctx, sumProviderUsage(turnUsage, accumulatedUsage), turnStartTime);
        }
        return;
      }

      const usage = accumulateRoundUsage(ctx, result.state, accumulatedUsage);
      accumulatedUsage = usage.accumulated;
      turnCostUsd = addPersistentCost(turnCostUsd, usage.roundUsage.totalCostUsd);
      finishReason = result.state.finishReason;
      if (result.text.length > 0) finalAssistantText = result.text;
      finalReasoningText = result.state.reasoningText;
      finalReasoningField = result.state.reasoningField;

      if (windDownReason !== null) {
        // Tools stay advertised on wind-down; NEVER dispatch. See wind-down-final.ts.
        // Invariant: windDownFinalText unconditionally overwrites finalAssistantText
        // because wind-down is the terminal round — any earlier planning text
        // ("Let me write the file…") is not the answer; only this round's text is.
        finalAssistantText = windDownFinalText(result.text);
        droppedToolNames = truncatedToolNames(result.state);
        break;
      }

      if (!result.needsToolDispatch) {
        droppedToolNames = truncatedToolNames(result.state);
        // #5905 bounded re-prompt; never re-push the user turn or the cut lead-in (already in history).
        if (!recoverTruncatedToolCall(ctx, result.state, droppedToolNames, recovery)) break;
        finalAssistantText = ''; round += 1; continue;
      }
      recovery.consecutive = 0; // a completed (non-truncated) reply resets the bound

      // Never append an assistant tool_calls message without matching results.
      if (await ctx.beforeTurnEnd?.shouldStopRound?.(turnCostUsd, controller.signal)) {
        yield* finishTurn(ctx, sumProviderUsage(turnUsage, accumulatedUsage), turnStartTime);
        return;
      }
      const appendedAt = ctx.priorTurns.length;
      const vitals = { turnStartedAt: turnStartTime, softDeadlineMs, contextTokens: accumulatedUsage.contextWindowTokens };
      const denialTrip = yield* dispatchAndAppend(ctx, result.state, controller.signal, vision, vitals);
      if (denialTrip) {
        yield { type: 'error', error: new DenialCircuitBreakerError(denialTrip.content) };
        return;
      }
      applyAndSyncSteering(ctx);
      round += 1;

      toolCallCount += finalizedToolCalls(result.state).length;
      yield buildRoundProgressEvent(
        ctx.initSessionId, result.state, taskId, round, maxIterations,
        accumulatedUsage, toolCallCount, turnStartTime,
      );

      if (controller.signal.aborted) {
        yield* finishTurn(ctx, sumProviderUsage(turnUsage, accumulatedUsage), turnStartTime);
        return;
      }

      synthesisTurns = pressureSynthesisTurns(ctx, appendedAt);
      if (synthesisTurns) {
        windDownReason = CONTEXT_PRESSURE_WIND_DOWN;
        if (!canSynthesizeUnderPressure(ctx, appendedAt, synthesisTurns)) {
          // Fix #3963 (B): always overwrite finalAssistantText with the incomplete
          // marker — the ||= would silently pass a stale planning sentence as the
          // answer when an earlier round had text.
          finalAssistantText = INCOMPLETE_MARKER;
          break;
        }
        continue;
      }
      // Child-only relief: results committed by dispatchAndAppend before this point.
      relieveChildContextPressure(ctx, appendedAt);

      injectRoundCapNotice(ctx.priorTurns, round, maxIterations, ctx.traceWriter);
      const roundsSpent = shouldWindDown(round, maxIterations);
      const timeSpent = softDeadlineExpired(turnStartTime, softDeadlineMs);
      if (roundsSpent || timeSpent) {
        windDownReason = roundsSpent ? TOOL_USE_LOOP_CAPPED : SOFT_DEADLINE_WIND_DOWN;
        continue;
      }
    }
    // — end inner tool-use loop —

    // Push assistant turn to history and invoke the stop-hook seam.
    // Returns continueWith string when a blocking Stop hook wants another round.
    const continueWith = await pushAssistantAndCheckStopHook(
      ctx, finalAssistantText, finalReasoningText, finalReasoningField,
      finishReason, windDownReason, controller, stopHookContinuation, turnCostUsd,
    );
    if (continueWith && !controller.signal.aborted) {
      // A blocking Stop hook wants a same-turn continuation. Increment the
      // shared counter (Finding 1: counter is outside this loop so the cap
      // IS reachable), update the content cursor, and loop rather than recurse.
      stopHookContinuation += 1;
      currentContent = continueWith;
      // Fix #3930: fold this segment's usage into the turn accumulator BEFORE
      // looping so the next segment's tokens are added on top, not replacing.
      turnUsage = sumProviderUsage(turnUsage, accumulatedUsage);
      continue; // outer loop — next iteration pushes the continuation message
    }

    // Final segment — fold it into the turn accumulator and emit.
    turnUsage = sumProviderUsage(turnUsage, accumulatedUsage);
    yield* emitTurnTerminal(
      ctx,
      finalAssistantText,
      droppedToolNames,
      turnUsage,
      windDownReason,
      turnStartTime,
    );
    return; // done — exit the outer loop
  }
  // — end outer continuation loop —
}


