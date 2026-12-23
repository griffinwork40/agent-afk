/**
 * Per-turn agentic loop for the `anthropic-direct` provider.
 *
 * Owns the **multi-step tool-use loop within a single user turn**. This file is
 * the orchestrator only: it holds the round `while` loop and dispatches each
 * phase to a module in `./loop/`. The caller (query.ts) owns the **multi-turn
 * outer loop** across user inputs, the messages array's lifetime, and
 * `session.init` synthesis.
 *
 * Round phases, in execution order:
 *
 * | Module                    | Responsibility                                  |
 * |---------------------------|-------------------------------------------------|
 * | `loop/round-request`      | params build, cache breakpoint, connection retry, watchdog arming |
 * | `loop/throttle-signals`   | live `rate_limit` events while the create is parked |
 * | `loop/stream-consumer`    | drive translate, yield events, classify the round end |
 * | `loop/round-retry`        | backoff + signalling for a re-driven round      |
 * | `loop/turn-terminal`      | the non-`tool_use` exit paths                   |
 * | `loop/tool-round`         | tool dispatch, result commit, rollback, epilogue |
 *
 * State is held in three collaborators with three distinct lifetimes —
 * `TurnAccumulator` (whole turn), `RoundRetryBudget` (released each clean
 * round), `TurnTrace` (spans every phase, torn down in `finally`). Which state
 * survives a `continue` is answerable by reading a type; see each class.
 *
 * Cap semantics: tool-use rounds are capped only when `maxToolUseIterations` is
 * explicitly set to a positive value. The default (0) means "no cap" —
 * terminate naturally when the model stops emitting tool_use blocks. On
 * reaching the cap the loop runs ONE final wind-down round with tools stripped
 * so the model produces a real answer instead of stopping silently.
 *
 * Deadline semantics: `softDeadlineMs` is the TIME sibling of that cap, armed
 * by subagent forks from their wall-clock budget. Once a round boundary falls
 * past it the loop enters the SAME wind-down, so a slow-but-working child
 * synthesizes an answer instead of being killed mid-work by the hard
 * `withTimeout` abort — which stays armed underneath as the backstop for a
 * genuinely wedged one. Both triggers are checked per round; the round cap wins
 * a tie. See providers/shared/soft-deadline.ts.
 *
 * Mutation contract: `runTurn` mutates `input.messages` in place — appending
 * the assistant turn's content blocks and a follow-up user turn carrying
 * `tool_result` blocks for every tool-use round. Callers must read
 * `input.messages` AFTER the generator returns so the next user turn sees the
 * full history.
 *
 * Invariant: every phase that yields a TERMINAL event returns an outcome saying
 * so, and this file returns without yielding again. Emitting a second terminal
 * would strand a consumer that breaks on the first one.
 *
 * History: the retry-class rationale (mid-stream overload, clean-close
 * re-drive, TTFB and stall bounds) and the decomposition record for this module
 * live in docs/anthropic-direct-loop.md.
 *
 * @module agent/providers/anthropic-direct/loop
 */

import type { ProviderEvent } from '../../provider.js';
import type { RunTurnInput } from './types.js';
import { toProviderUsage } from './types.js';
import { overageUsageFields } from './overage-tracker.js';
import { resolveTtfbTimeoutMs } from '../shared/first-byte-timeout.js';
import { resolveStallTimeoutMs } from '../shared/stream-stall-timeout.js';
import { resolveMaxToolIterations } from '../shared/tool-loop-cap.js';
import { isTruncationStopReason } from '../shared/truncation.js';
import {
  RoundRetryBudget,
  ttfbAttemptTimeoutMs,
} from './loop/retry-budget.js';
import { handleRoundRetry, type RoundRetryContext } from './loop/round-retry.js';
import { openRound } from './loop/round-request.js';
import { consumeRoundStream } from './loop/stream-consumer.js';
import { runToolRound } from './loop/tool-round.js';
import {
  emitNonToolUseTerminal,
  emitOverloadExhausted,
  handleStreamTerminals,
} from './loop/turn-terminal.js';
import { TurnAccumulator } from './loop/turn-accumulator.js';
import { TurnTrace } from '../shared/turn-trace.js';
import { applyBeforeNextRound } from './loop/inter-round.js';
import { relieveChildContextPressure } from './loop/context-relief.js';
import { recoverTruncatedToolUse } from './loop/truncation-recovery.js';
import { assertNever } from '../../../utils/type-guards.js';
// ---------------------------------------------------------------------------
// Inter-round helpers: extracted to keep runTurn under the 200-line ceiling
// ---------------------------------------------------------------------------

/**
 * Run all between-round work after a tool round returns 'continue':
 *   1. Child-only context relief — clears old tool results in place if the
 *      projected context crosses the relief threshold (AFK_CONTEXT_RELIEF_PCT).
 *      Must run BEFORE applyBeforeNextRound so it sees the tool_result turn as
 *      the tail of input.messages, before any steering turn is appended.
 *   2. Inter-round steering injection (beforeNextRound + pause notes).
 *
 * All parameters are explicit — no closures over loop-local variables.
 */
function applyInterRound(
  input: RunTurnInput,
  turn: TurnAccumulator,
  trace: TurnTrace,
): void {
  relieveChildContextPressure(input, turn);
  applyBeforeNextRound(input, input.beforeNextRound?.(), trace);
  // Record the wall-clock time at which this tool round completed so the next
  // openRound call can detect a long inter-round gap (> LONG_INTER_ROUND_THRESHOLD_MS)
  // and upgrade the message-history cache TTL from '5m' to '1h', preventing a
  // full context rewrite when a slow tool call has outlived the 5m cache window.
  // See getEffectiveMessagesTtl in cache-policy.ts and issue #5415.
  input.lastRoundCompletedAt = Date.now();
}

// ---------------------------------------------------------------------------
// Stop-hook seam (issue #2714): extracted helper to keep runTurn under 200 lines
// ---------------------------------------------------------------------------

/**
 * Apply the provider-side stop-hook seam on natural turn ends.
 *
 * Returns:
 *  - `{ continueWith }` — a blocking Stop hook fired; the assistant text is
 *                    in history but the nudge is NOT. The caller appends it
 *                    only after the next round passes admission, so a
 *                    persistent stop never leaves an unsent nudge behind.
 *  - `'done'`      — non-blocking (or absent); terminal events already yielded;
 *                    caller should `return`.
 *  - `undefined`   — `beforeTurnEnd` not wired or end was not natural;
 *                    caller should fall through to `emitNonToolUseTerminal`.
 *
 * All parameters are explicit — no closures over loop-local variables.
 */
async function* applyStopHookSeam(
  input: RunTurnInput,
  turnResult: import('./types.js').TurnResult,
  turn: TurnAccumulator,
  stopHookContinuation: number,
): AsyncGenerator<ProviderEvent, { continueWith: string } | 'done' | undefined, void> {
  const isNaturalEnd = !input.signal.aborted
    && turnResult.stopReason !== 'refusal'
    && !isTruncationStopReason(turnResult.stopReason)
    && turn.windDownReason === null;

  if (!isNaturalEnd || input.beforeTurnEnd === undefined) return undefined;

  // Push assistant content BEFORE the seam so Stop hooks can read the turn's
  // final text. Strip tool_use blocks first (orphaned ones would 400 the next
  // API call — same invariant as emitNonToolUseTerminal).
  const safeBlocks = turnResult.assistantBlocks.filter((b) => b.type !== 'tool_use');
  if (safeBlocks.length > 0) {
    input.messages.push({ role: 'assistant', content: safeBlocks });
  }
  // Finding 3: extract the assistant text directly from the turn result so
  // buildStopContext receives fresh data without scanning history.
  const assistantTextForSeam = turnResult.text.length > 0 ? turnResult.text : undefined;
  const seamResult = await input.beforeTurnEnd(stopHookContinuation, assistantTextForSeam, { turnCostUsd: turn.turnCostUsd });
  if (seamResult?.continueWith) return { continueWith: seamResult.continueWith };
  // Non-blocking: emit terminal events with empty assistantBlocks (already pushed above).
  const terminalResult = { ...turnResult, assistantBlocks: [] };
  yield* emitNonToolUseTerminal(terminalResult, input, turn);
  return 'done';
}

/**
 * Recheck abort and persistent limits before a request. A refused round yields
 * the turn's terminal event and returns false; only an admitted round may
 * commit a deferred Stop-hook nudge to history and the journal.
 */
async function* admitRound(
  input: RunTurnInput,
  turn: TurnAccumulator,
  pendingNudge: string | undefined,
): AsyncGenerator<ProviderEvent, boolean, void> {
  const preAdmitted = turn.preAdmitted;
  turn.preAdmitted = false;
  // Recheck abort after the await: an interrupt during the check must not
  // commit a nudge or open another request.
  if (input.signal.aborted || (!preAdmitted && await input.beforeTurnEnd?.shouldStopRound?.(turn.turnCostUsd, input.signal)) || input.signal.aborted) {
    // Commit accepted history (e.g. the answer before a refused nudge) first.
    input.journalSync?.sync(input.messages);
    yield { type: 'turn.completed', usage: turn.terminalUsage(), sessionId: input.ctx.sessionId };
    return false;
  }
  if (pendingNudge !== undefined) {
    input.messages.push({ role: 'user', content: pendingNudge });
    input.journalSync?.sync(input.messages);
  }
  return true;
}

/** Refresh context and spend before either a tool dispatch or the turn-end seam. */
function recordRoundUsage(input: RunTurnInput, result: import('./types.js').TurnResult, turn: TurnAccumulator): void {
  const roundUsage = toProviderUsage(result.usage, result.stopReason, input.model, input.fastMode ? 'fast' : undefined);
  // #4883: attribute the latest unified-header observation to THIS round's cost.
  Object.assign(roundUsage, overageUsageFields(input.overageTracker?.takeForResponse(), roundUsage.totalCostUsd));
  turn.addRoundUsage(roundUsage);
  input.onUsageProgress?.(turn.usage);
}

/**
 * Run one user turn through the model + tool dispatcher loop. Yields
 * `ProviderEvent`s as the model streams; on completion of the turn (the model
 * stops with anything other than `tool_use`, or the iteration cap is hit),
 * yields a final `turn.completed` event with summed usage and returns.
 *
 * The caller is responsible for: (a) appending the new user `MessageParam` to
 * `input.messages` BEFORE calling `runTurn`, and (b) reading the mutated
 * `input.messages` array AFTER `runTurn` returns so the next user turn sees
 * the full history (assistant turn + `tool_result` rounds, if any).
 *
 * Errors from `messages.create` (network, auth) are yielded as `error`
 * events and terminate the turn. Errors from the dispatcher are absorbed
 * into the synthesized `tool_result` block as `is_error: true` so the model
 * can recover. Aborts yield `turn.completed` with accumulated usage so
 * downstream consumers always receive a terminal event.
 */
export async function* runTurn(
  input: RunTurnInput,
): AsyncGenerator<ProviderEvent, void, void> {
  // stop-hook-continuation rule: track the 0-based continuation counter for
  // this turn. Incremented each time a blocking Stop hook causes a same-turn
  // re-entry (PR #2714). Persists across the outer while-true so the cap
  // is evaluated per-turn, not per-round.
  let stopHookContinuation = 0;
  let pendingNudge: string | undefined;
  const truncRecovery = { consecutive: 0 }; // #5905: consecutive truncation recoveries

  const maxIterations = resolveMaxToolIterations(input.maxToolUseIterations);
  // TIME sibling of the round cap: `0`/unset means no soft deadline (the
  // top-level default, where a human owns the turn). Taken RAW, deliberately —
  // this value is already the OUTPUT of `resolveSoftDeadlineMs` at the arming
  // site (subagent.ts / dag-subagent.ts), and that function maps a HARD budget
  // to a soft deadline, so re-applying it here would subtract a second reserve
  // and fire the wind-down early. No sanitizing is needed: `softDeadlineExpired`
  // already treats `<= 0` and NaN as "never fires".
  const softDeadlineMs = input.softDeadlineMs ?? 0;

  // Three collaborators, three lifetimes — see each class for its reset
  // discipline. `turn` survives the whole turn, `retry` is released at every
  // clean round boundary, `trace` outlives both because its abort listener can
  // fire during any phase.
  const turn = input.turnState ?? new TurnAccumulator(); // survives retry-tier replays (RunTurnInput.turnState); fallback is for direct callers/tests only — restarts the clock
  const retry = new RoundRetryBudget();
  // Both TTFB re-drive sites (connection-phase and mid-stream) and both backoff
  // classes share one budget instance — see RoundRetryBudget's contract.
  const retryContext = (requestStartedAt: number): RoundRetryContext => ({
    input,
    turn,
    retry,
    requestStartedAt,
  });

  // Per-ATTEMPT time-to-first-token stall bound (issue #583). A degrading
  // upstream call that never streams a first CONTENT token (text/thinking delta
  // or tool_use — message_start + pings do NOT count) is aborted at this bound
  // and re-driven while the round's counted TTFB budget holds allowance, then
  // surfaces as an error — instead of hanging up to the SDK's ~10-min default.
  // `0` (or AFK_MODEL_TTFB_TIMEOUT_MS=0) disables it.
  //
  // The env var stays the per-ROUND budget; `ttfbAttemptTimeoutMs` divides it
  // into TTFB_MAX_ATTEMPTS shorter attempts so the worst case is bounded by the
  // pre-count regime's (2 × configured) for EVERY configured value — see the
  // arithmetic Invariant in loop/retry-budget.ts.
  const ttfbTimeoutMs = ttfbAttemptTimeoutMs(resolveTtfbTimeoutMs());
  // Per-round POST-first-byte stall bound (issue #762). The TTFB bound above is
  // cleared by the first content token, so before this a stream that stalled
  // mid-flight had NO bound of any kind: two real sessions hung 38.9 and 63.5
  // minutes and sealed `incomplete: true` (the process-exit backstop) with no
  // `loop_end` and no `closure` at all. This watchdog is progress-AWARE — every
  // translated output event re-arms it — so a legitimately long, actively
  // streaming round is never cut off (the invariant loop.ttfb.test.ts pins),
  // while a round that goes silent for the whole window dies loudly with a real
  // terminal error. `0` (or AFK_MODEL_STALL_TIMEOUT_MS=0) disables it.
  const stallTimeoutMs = resolveStallTimeoutMs();

  // Witness layer: brackets the turn with loop_start / loop_end and owns the
  // interrupt→halt latency stamp. loop_end fires from the generator's finally
  // block so all exit paths — abort, error, clean end-of-turn, capped — are
  // covered without per-site annotation.
  const trace = new TurnTrace(input.signal, input.traceWriter, 'anthropic', turn.requests);
  input.toolDispatcher.setTurnTrace?.(trace);

  try {
  while (true) {
    // Recheck after tools (especially clock_sleep) and continuation segments.
    if (!(yield* admitRound(input, turn, pendingNudge))) return;
    pendingNudge = undefined;

    const opened = yield* openRound({ input, turn, retry, ttfbTimeoutMs, stallTimeoutMs });

    // The connection phase already yielded this turn's terminal event.
    if (opened.kind === 'terminated') return;

    if (opened.kind === 'retry-ttfb') {
      // Connection-phase TTFB timeout: re-drive. Shares ONE counted per-round
      // allowance with the mid-stream TTFB path via the same retry handler, so a
      // round that alternates between the two stall shapes still gets exactly
      // TTFB_MAX_ATTEMPTS first-byte attempts in total.
      const redrive = yield* handleRoundRetry('ttfb', retryContext(opened.requestStartedAt));
      if (redrive === 'terminated') return;
      continue;
    }

    // M6: connection-phase 529/503 budget exhausted — treat identically to
    // mid-stream exhaustion so the pause machinery in `overload-pause-tier.ts`
    // can park-and-probe. Fall through to the `overload-exhausted` branch
    // below rather than the generic fatal path (pre-fix the error was thrown
    // from createWithRetry, landed in openRound's catch, and yielded a raw
    // `error` event → sawProviderError → closure {reason:'abort'} with no
    // turn committed).
    if (opened.kind === 'overload-exhausted') {
      yield* emitOverloadExhausted('connection-phase', input.traceWriter, input.ctx.sessionId, turn);
      return;
    }

    const { events, ttfb, stall, requestStartedAt } = opened;

    const outcome = yield* consumeRoundStream({
      events,
      input,
      turn,
      retry,
      ttfb,
      stall,
      stallTimeoutMs,
      request: opened.request,
    });

    // The stream phase already yielded this turn's terminal event.
    if (outcome.kind === 'terminated') return;

    if (outcome.kind === 'retry') {
      const redrive = yield* handleRoundRetry(outcome.reason, retryContext(requestStartedAt));
      if (redrive === 'terminated') return;
      continue;
    }

    // Invariant: this round is past every retry decision, so all three budgets
    // are spent — restore the full allowance for the next tool-use round.
    // Reset here, ABOVE the terminal paths below, so the "each tool-use round
    // starts with a fresh budget" rule holds uniformly. The translator-error
    // and null-result paths return (so the reset is moot for them today), but
    // placing it above them makes the invariant unconditional and survives a
    // future refactor that turns a terminal path into a `continue`. A round
    // only reaches here after a clean first byte, so the TTFB allowance is
    // never released on the failing attempt of the same round. See
    // RoundRetryBudget.reset for the per-field contract.
    retry.reset();

    // Invariant: this branch must come BEFORE the translator-errored /
    // null-result terminals below, and emit exactly ONE terminal event. Ordering
    // is load-bearing: below the retry continues, above the generic terminals.
    // Turn-preservation rationale and contract: see emitOverloadExhausted in
    // loop/turn-terminal.ts and docs/anthropic-direct-loop.md (#762).
    if (outcome.kind === 'overload-exhausted') {
      yield* emitOverloadExhausted('mid-stream', input.traceWriter, input.ctx.sessionId, turn);
      return;
    }

    // After the 'overload-exhausted' guard above, only 'translator-errored' and
    // 'streamed' remain — assertNever gives a compile error if a future
    // RoundOutcome variant reaches here without a handler.
    if (outcome.kind !== 'translator-errored' && outcome.kind !== 'streamed') {
      assertNever(outcome);
    }
    const turnResult = outcome.kind === 'streamed' ? outcome.turnResult : null;
    const terminal = yield* handleStreamTerminals(
      outcome.kind,
      turnResult,
      input.signal,
      input.ctx.sessionId,
      turn,
    );
    if (terminal) return;

    // Non-null: handleStreamTerminals returns true for translator-errored and
    // null-result; reaching here means outcome.kind === 'streamed' and non-null.
    const result = turnResult!;

    recordRoundUsage(input, result, turn);
    if (!isTruncationStopReason(result.stopReason)) truncRecovery.consecutive = 0; // completed reply resets the bound

    if (result.stopReason !== 'tool_use') {
      // #5905: a truncation that cut off a tool call gets a bounded re-prompt.
      pendingNudge = recoverTruncatedToolUse(input, result, turn.windDownReason !== null, truncRecovery);
      if (pendingNudge !== undefined) continue;
      // stop-hook-continuation rule: delegate to the extracted seam helper so
      // runTurn stays under the 200-line ceiling. See applyStopHookSeam above.
      const seamOutcome = yield* applyStopHookSeam(input, result, turn, stopHookContinuation);
      if (typeof seamOutcome === 'object') { stopHookContinuation += 1; pendingNudge = seamOutcome.continueWith; continue; }
      if (seamOutcome === 'done') return;
      // undefined → seam was not active; fall through to normal terminal path.
      yield* emitNonToolUseTerminal(result, input, turn);
      return;
    }

    // Stop before dispatch or history mutation. The non-tool terminal strips
    // unexecuted tool_use blocks so the next turn cannot inherit orphan IDs.
    if (await input.beforeTurnEnd?.shouldStopRound?.(turn.turnCostUsd, input.signal)) {
      yield* emitNonToolUseTerminal(result, input, turn);
      return;
    }
    // stopReason === 'tool_use' — dispatch the tools, commit the results, and
    // decide whether the turn keeps going. The whole history mutation contract
    // (assistant push, rollback on throw, tool_result commit) lives inside.
    const round = yield* runToolRound(result, input, turn, maxIterations, softDeadlineMs);
    if (round === 'terminated') return;
    applyInterRound(input, turn, trace);
  }
  } finally {
    input.toolDispatcher.setTurnTrace?.(undefined);
    trace.finish(turn.elapsedMs());
  }
}
