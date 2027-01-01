/**
 * Success-path helper for SubagentHandleImpl.run: pending-message drain
 * and lifecycle emission after the initial turn completes.
 *
 * Extracted from handle.ts to bring SubagentHandleImpl.run under the
 * 200-line function ceiling (refs #1865).
 *
 * @module agent/subagent/handle.run-success
 */

import type { SubagentProgressSink } from '../types/session-types.js';
import type { Message } from '../types.js';
import { emitSuccessfulHandoff } from './capped-handoff.js';
import { settleUnreportedBilling, takeUnreportedBilling, takeUnreportedCost, type RunBillingContext } from './handle.billing.js';
import { streamToFinalMessage } from './handle.streaming.js';
import type { SubagentHandleImpl } from './handle.js';
import { withTimeout } from '../timeout.js';

/**
 * Drain any pending user messages queued via sendMessage(), emit the
 * succeeded lifecycle event, propagate usage/cost to the parent, call
 * _onTerminal(), and return the final message.
 *
 * Ordering invariants preserved (must match the inline code they replace):
 *   1. Drain loop runs with _drainingMessages=true so sendMessage() accepts
 *      pushes while status is already 'succeeded'.
 *   2. emitSuccessfulHandoff is awaited BEFORE _onTerminal() to guarantee the
 *      succeeded trace event is persisted before any writer.seal() can run.
 *   3. onSubagentSucceeded fires synchronously before _onTerminal() so the
 *      session_sealed rollup always captures this subagent's contribution.
 *
 * @param deadlineMs - absolute epoch-ms wall-clock deadline for all drain
 *   turns combined, derived from `startTime + timeoutMs` in the caller.
 *   `0` or negative means no timeout applies (matches the `withTimeout`
 *   contract: a non-positive value is a no-op pass-through).
 */
export async function drainAndEmitSuccess(
  handle: SubagentHandleImpl<unknown>,
  firstMsg: Message,
  startTime: number,
  sinkOverride: SubagentProgressSink | undefined,
  billingContext: RunBillingContext = handle._billingContext,
  deadlineMs: number = 0,
): Promise<Message> {
  // Item 7: Drain pending user messages queued via sendMessage(). Each
  // message starts a new turn in the same subagent conversation.
  // driveTurns already supports multi-turn; we just keep calling
  // streamToFinalMessage with each queued message. _onTerminal is
  // deferred so the handle stays in the active map while draining.
  // Status stays 'succeeded' during drain (no flip back to 'running').
  let lastMsg = firstMsg;
  // FIX-2: Open the drain window so sendMessage() can still accept
  // pushes while status is 'succeeded'.
  handle._drainingMessages = true;
  try {
    while (handle._pendingUserMessages.length > 0) {
      // Item 7c: abort-signal guard — stop draining if cancelled.
      if (handle._controller.signal.aborted) break;
      const next = handle._pendingUserMessages.shift()!;
      // #5544 L1-04: give each drain turn a wall-clock bound derived from the
      // remaining budget at the moment the turn starts. When deadlineMs <= 0 or
      // the budget is already exhausted, remainingMs is non-positive and
      // withTimeout passes through (its own guard: `timeoutMs <= 0` → no-op).
      const remainingMs = deadlineMs > 0 ? deadlineMs - Date.now() : 0;
      lastMsg = await withTimeout(
        streamToFinalMessage(handle, next, sinkOverride, billingContext),
        remainingMs,
        { controller: handle._controller, label: handle.id },
      );
      handle._lastMessage = lastMsg.content;
      handle._currentTrace.turnCount++;
    }
  } catch (err) {
    // #5544 L3-06: drain errors are no longer silently swallowed. Clear the
    // remaining queue so a re-entry never replays stale messages, then
    // re-throw so the caller (handle.ts run() catch branch) can classify the
    // failure correctly and emit the right terminal lifecycle event.
    handle._pendingUserMessages.length = 0;
    handle._drainingMessages = false;
    throw err;
  }
  // FIX-2: Close the drain window — subsequent sendMessage() calls after
  // the drain loop completes are dropped as normal terminal-state messages.
  handle._drainingMessages = false;

  // #5544 L1-05: if cancel() landed while we were draining, it already emitted
  // a 'cancelled' lifecycle row (handle.ts:541). Calling emitSuccessfulHandoff
  // here would write a second terminal row for the same subagentId. Detect this
  // by checking _currentStatus — cancel() sets it to 'cancelled' synchronously
  // before aborting the controller (handle.ts:524). Using _currentStatus rather
  // than _controller.signal.aborted is intentional: the controller may still be
  // aborted from a PREVIOUS run (e.g. after a wall-clock timeout) while the
  // current retry is clean. _currentStatus is reset to 'running' at the top of
  // each new run() call, so it reliably reflects only the current run's state.
  if ((handle._currentStatus as string) === 'cancelled') {
    // The cancelled row was written by cancel(). Do not emit succeeded.
    // Report what this turn spent after cancel() settled the run.
    settleUnreportedBilling(handle, 'cancelled', billingContext);
    // _onTerminal() must still fire so the handle is removed from the active map.
    handle._onTerminal();
    return lastMsg;
  }

  // Item 7a: Emit lifecycle + propagate usage AFTER all drain turns so
  // turnCount and cost reflect the full conversation.
  //
  // Witness layer: subagent_lifecycle.succeeded MUST be awaited before
  // onTerminal(). onTerminal() may trigger the owning session's immediate
  // teardown, which calls writer.seal(); once sealed, writer.write() throws
  // and emitSubagentLifecycle swallows it, silently dropping this terminal
  // record (the "lost terminal trace event" orphan bug). Awaiting here
  // guarantees the succeeded event is enqueued+persisted on the writer's
  // FIFO queue BEFORE any seal can run. Safe: write() is a bounded FS append
  // and emitSubagentLifecycle already swallows errors, so the await cannot
  // introduce a new failure mode or an unbounded hang.
  await emitSuccessfulHandoff(handle, lastMsg, startTime, billingContext);
  // Propagate usage and cost to the parent session's rollup accumulators.
  // Fire synchronously before onTerminal() so the session_sealed event
  // always captures this subagent's contribution even if onTerminal()
  // triggers an immediate session teardown.
  //
  // `billingContext.cumulativeCostUsd` accumulates each turn's `totalCostUsd`
  // across ALL turns (initial + drain) so the full run cost is reported (#3882
  // case 3). Reading `lastMsg.metadata.totalCostUsd` instead would give only
  // the final turn's cost, missing every earlier turn in a drained run.
  // `cumulativeCostUsd` is undefined when no provider reports pricing.
  // Only the unreported part is sent, for the same reason as billing below.
  const costUsd = takeUnreportedCost(billingContext);
  // Billing (#3878) spans every turn of the run, initial + drain turns.
  // `_currentTrace.usage` also carries the run's cumulative `billing`; strip
  // it and attach only the UNREPORTED delta (handle.billing.ts): a cancel()
  // that landed during the awaits above may already have settled part of it.
  // Taking the delta records it as reported, so a later cancel()/failure
  // reports only spend that accrues after this point — counted exactly once.
  const { billing: _traceBilling, ...legacy } = handle._currentTrace.usage ?? {};
  const billing = takeUnreportedBilling(billingContext);
  const usage = handle._currentTrace.usage === undefined && billing === undefined ? undefined : legacy;
  handle.onSubagentSucceeded?.(billing !== undefined ? { ...usage, billing } : usage, costUsd);

  handle._onTerminal();
  return lastMsg;
}
