/**
 * Subagent handle implementation: lifecycle, message routing, and cancellation.
 *
 * Wraps a child `AgentSession` with status management, timeout handling,
 * abort-graph wiring, and optional hook dispatch on stop.
 *
 * @module agent/subagent/handle
 */

import type { ZodType } from 'zod';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { AbortGraph } from '../abort-graph.js';
import type { BillingUsage } from '../provider.js';
import { TimeoutError, errorMessage } from '../../utils/errors.js';
import type { HookRegistry } from '../hooks.js';
import { withTimeout } from '../timeout.js';
import type { IAgentSession, Message } from '../types.js';
import type { OutputEvent, SubagentProgressSink, SubagentProgressMeta } from '../types/session-types.js';
import { dispatchSubagentStop as _dispatchSubagentStop } from '../subagent-hooks.js';
import { emitSessionPhase, emitSubagentLifecycle } from '../trace/emit.js';
import type { TraceSink } from '../trace/index.js';
import { PauseAwareCeiling, SUBAGENT_MAX_PAUSE_EXTENSION_MS } from './pause-ceiling.js';
import { PROGRESS_RING_CAPACITY } from './progress-constants.js';
import type { WorkspaceEntry, WorkspaceStore } from '../workspace/workspace-store.js';
import { formatWorkspaceDeliveryEnvelope } from '../workspace/workspace-subscription.js';
import {
  createEmptyTrace,
  type SubagentResult,
  type SubagentStatus,
  type SubagentTrace,
} from './result.js';
import {
  runToResult as runToResultImpl,
  runInBackground as runInBackgroundImpl,
  dispatchStopAndRelease,
} from './handle.streaming.js';
import { drainAndEmitSuccess } from './handle.run-success.js';
import { streamWithModelFallback, type HandleModelFallback } from './handle.model-fallback.js';
import { settleUnreportedBilling, type RunBillingContext } from './handle.billing.js';

// Re-export so external callers importing debugLog-depending path still work.
export type { SubagentProgressMeta };

export interface SubagentHandle<T = unknown> {
  /** Stable ID for tracking. */
  readonly id: string;
  /** Current status. */
  readonly status: SubagentStatus;
  /** Underlying child session (created eagerly). */
  readonly session: IAgentSession;
  /** Start a single turn against the child. Resolves to the raw assistant message. */
  run(prompt: string | ContentBlockParam[]): Promise<Message>;
  /** Run and return a {@link SubagentResult} (honors `outputSchema` if set). */
  runToResult(prompt: string | ContentBlockParam[]): Promise<SubagentResult<T>>;
  /** Fire-and-forget run with optional completion callback and per-event progress hook. */
  runInBackground(
    prompt: string,
    onResult?: (result: SubagentResult<T>) => void,
    onProgress?: (event: OutputEvent) => void,
  ): void;
  /** Interrupt and close the child session. */
  cancel(): Promise<void>;
  /**
   * Release the child session after its run has resolved on its own. Fires
   * `SubagentStop` with the true terminal status (`'succeeded'`/`'failed'`,
   * or `'cancelled'` as fallback if no run completed). Unlike {@link cancel},
   * this does NOT mutate `status` or notify the abort-graph — it is the
   * explicit "work is done, tear down quietly" lifecycle endpoint used after
   * a successful `run()` / `runToResult()`. Idempotent; composes with
   * `cancel()` via the shared `stopDispatched` guard.
   *
   * @param options.deferInjectContextToCaller — when true, a non-empty
   *   `SubagentStop.injectContext` produced by this teardown is NOT pushed to
   *   the parent's input-stream/queue channel. Instead it is recorded and made
   *   readable via {@link getLastStopInjectContext} so the caller can deliver
   *   it in-turn (e.g. appended to the foreground `agent`/`skill` tool_result).
   *   The abort-precedence guard still applies: when the parent is aborting,
   *   nothing is recorded (the parent will unwind before it could consume it).
   *   Delivery is exactly-once — deferring here suppresses the queue push.
   */
  teardown(options?: { deferInjectContextToCaller?: boolean }): Promise<void>;
  /**
   * The `SubagentStop.injectContext` captured by the most recent teardown that
   * was invoked with `deferInjectContextToCaller: true`. `undefined` when no
   * context was produced, when delivery went through the queue channel, or
   * when suppressed by the abort-precedence guard. Read once after `teardown`
   * resolves; the caller owns delivery of the returned string.
   */
  getLastStopInjectContext(): string | undefined;
  /** Wall-clock duration of the most recent completed run in ms; `undefined` before any run finishes. */
  readonly durationMs: number | undefined;

  /**
   * Queue a user message for delivery as the subagent's next turn.
   * The message is buffered via `pushUserMessage` on the child session's
   * input stream. It will be consumed by `driveTurns` after the current
   * tool-use loop completes -- not injected mid-stream.
   *
   * If `run()` is configured to drain pending messages (via the
   * `pendingInput` callback), the subagent will automatically start a
   * new turn with this message after its current turn resolves.
   */
  sendMessage(text: string): void;
  /**
   * Inject a steering message at the child agent's next tool-call boundary.
   * The message is buffered in a ring buffer (capacity 3) and delivered by
   * the provider loop's inter-round hook. Silently dropped when the subagent
   * has reached a terminal state or the controller is aborted.
   *
   * Returns `true` when the message was accepted into the ring buffer,
   * `false` when it was silently dropped (terminal status or aborted controller).
   */
  steer(text: string): boolean;
}

/**
 * @internal
 * Concrete implementation of {@link SubagentHandle}. Not part of the public
 * API — constructor argument order may change between releases without a
 * semver bump. External code should depend on the {@link SubagentHandle}
 * interface only.
 *
 * Fields prefixed with `_` are package-internal accessors used by the
 * extracted functions in `handle.streaming.ts`. They are technically `public`
 * but carry `@internal` JSDoc so consumers of the `SubagentHandle` interface
 * cannot observe them without importing the concrete class directly. Do not
 * use them outside this package directory.
 */
export class SubagentHandleImpl<T> implements SubagentHandle<T> {
  /** @internal */ _currentStatus: SubagentStatus = 'idle';
  private inFlight: Promise<Message> | null = null;
  private runInProgress = false;
  /** @internal */ _lastMessage: string | undefined;
  /** @internal */ _lastDurationMs: number | undefined;
  /**
   * The latest non-running / non-idle status reached by the handle. Captured
   * on every `run()` resolution so a subsequent `cancel()` can dispatch
   * `SubagentStop` with the *true* terminal status ('succeeded' / 'failed')
   * instead of clobbering it to 'cancelled'. Unset until the first run
   * resolves — if the handle is cancelled before any run, the status is
   * genuinely 'cancelled'.
   */
  private latestTerminalStatus: SubagentStatus | undefined;
  /** Guard so teardown-side SubagentStop fires exactly once per handle. */
  /** @internal */ _stopDispatched = false;
  /**
   * Promise for the fire-and-forget cancellation trace emit started in
   * `cancel()`. Stored so the drain can await it within the timeout bound,
   * guaranteeing the `cancelled` lifecycle row reaches the writer before the
   * seal fires — even when the sink's `write()` is itself async (#3714).
   * @internal
   */
  _pendingCancellationWrite: Promise<void> = Promise.resolve();
  /**
   * The `SubagentStop.injectContext` captured for in-turn delivery by the
   * caller — set only when {@link dispatchStopAndRelease} ran with
   * `deferInjectContextToCaller: true` and the hook produced a non-empty
   * context that was NOT suppressed by the abort-precedence guard. When set,
   * the queue push is skipped, so this and the queue are mutually exclusive
   * (exactly-once delivery). Read by the caller via
   * {@link getLastStopInjectContext} after `teardown()` resolves.
   */
  /** @internal */ _lastStopInjectContext: string | undefined;
  /** Optional sink for streaming progress events. Never mutated after construction. */
  /** @internal */ readonly _progressSink: SubagentProgressSink | undefined;
  /** Optional parent session ID for context injection tracing. */
  /** @internal */ _parentId: string | undefined;
  /** Accumulated execution trace for the most recent run. */
  /** @internal */ _currentTrace: SubagentTrace = createEmptyTrace();
  /**
   * Assistant text streamed during the most recent run. Captured as an
   * instance field (rather than a local in streamToFinalMessage) so the
   * accumulated content survives the throw boundary when the stream is
   * aborted, errored, or timed out. Surfaced as `SubagentResult.partialOutput`
   * by `runToResult` so the parent receives whatever findings the child
   * managed to produce instead of just the error.
   */
  /** @internal */ _lastStreamedContent: string = '';
  /**
   * Runtime-counted tool-use rounds across every stream this handle ran
   * (summed per stream from provider `progress.roundsUsed` events, which the
   * provider loops emit after each tool round whether or not a cap is set).
   * Never model-reported. Read by continuation accounting (D4) for uncapped runs.
   */
  /** @internal */ _runtimeRoundsUsed = 0;
  /**
   * Pause-aware extension policy for the CURRENT run's wall-clock ceiling.
   * Created in `run()` (which owns `withTimeout`) but fed from the stream loop
   * in `streamToFinalMessage`, so — like `lastStreamedContent` — it lives as an
   * instance field to bridge those two scopes. `undefined` between runs and
   * whenever no wall-clock budget applies (`timeoutMs <= 0`), in which case
   * there is no ceiling to extend.
   */
  /** @internal */ _pauseCeiling: PauseAwareCeiling | undefined;
  /**
   * The provider's terminal stop reason captured from the most recent run's
   * `done` event (e.g. `'end_turn'`, `'tool_use_loop_capped'`). Persisted as
   * an instance field so `runToResult` can attach it to the built
   * {@link SubagentResult}, letting callers distinguish a capped partial from
   * a genuine completion. Reset at the start of `run()` (before the
   * `cancelled` short-circuit) so a re-invoked or cancelled handle never
   * surfaces a prior run's stop reason on the error result.
   */
  /** @internal */ _lastStopReason: string | undefined;
  /**
   * Billing usage (#3878) summed over EVERY turn of the current run, initial
   * plus drain turns. Lives on the handle, not `_currentTrace`, because
   * `streamToFinalMessage` replaces the trace on each drain turn. Reset at
   * the start of `run()`, next to `_lastStopReason`.
   */
  /** @internal */ _billingContext: RunBillingContext = {};
  /** Live stream receipts retained independently of the current run. @internal */
  readonly _pendingBillingStreams = new Set<Promise<void>>();

  /**
   * Root manager's shutdown-visible registry (#3961); every live stream is also
   * published here at creation. Set by SubagentManager after construction. @internal
   */
  _billingStreamSink?: Set<Promise<void>>;

  get pendingBillingStreams(): Promise<void>[] {
    return [...this._pendingBillingStreams];
  }

  /**
   * Number of workspace entries buffered for delivery at the next
   * tool-call boundary. Zero when the buffer has been drained or when
   * no workspace_subscribe tool call has been issued by this child.
   *
   * Exposed as a public accessor so the lifecycle test
   * (`workspace-subscribe.lifecycle.test.ts`) can assert buffer state without
   * reaching into the `_pendingWorkspaceEntries` internal array directly.
   * Other test suites that mutate the array (`workspace-subscription-wiring.test.ts`,
   * `handle.test.ts`) still access `_pendingWorkspaceEntries` directly.
   *
   * @internal Test-only accessor; not part of the `SubagentHandle<T>` interface.
   */
  get pendingWorkspaceEntryCount(): number {
    return this._pendingWorkspaceEntries.length;
  }

  /** Compatibility accessor for package-internal callers of the previous ledger. */
  get _runBilling(): BillingUsage | undefined { return this._billingContext.total; }
  set _runBilling(value: BillingUsage | undefined) { this._billingContext.total = value; }

  /** @internal — one-shot default-tier model fallback; set by SubagentManager, cleared once used. */
  _modelFallback?: HandleModelFallback;

  /** @internal — per-subagent conversation log writer. Set by SubagentManager after construction. */
  _logWriter?: { write(event: OutputEvent): void; close(): Promise<void> };

  /** @internal — positional argument order is not part of any public contract. */
  constructor(
    public readonly id: string,
    // Mutable only so the default-tier model fallback can swap in a session
    // on the parent model (see handle.model-fallback.ts). Public surface is readonly.
    public session: IAgentSession,
    /** @internal */ public readonly _controller: AbortController,
    private readonly abortGraph: AbortGraph,
    /** @internal */ public readonly _outputSchema: ZodType<T> | undefined,
    private readonly timeoutMs: number,
    /** @internal */ public readonly _hookRegistry: HookRegistry | undefined,
    /** @internal */ public readonly _onTerminal: () => void,
    /** @internal */ public readonly _parentInputStreamRef?: ReturnType<IAgentSession['getInputStreamRef']>,
    /** @internal */ public readonly _parentAbortSignal?: AbortSignal,
    /** @internal */ public readonly _agentType?: string,
    progressSink?: SubagentProgressSink,
    parentId?: string,
    /** @internal */ public readonly _traceWriter?: TraceSink,
    /**
     * Optional callback invoked after a successful `run()`. Carries the
     * subagent's token usage and optional cost so the parent session can
     * accumulate them into the `session_sealed` rollup fields without
     * reaching back into the handle's private state. Also invoked with each
     * billing-only usage tagged `outcome: 'failed' | 'cancelled'` when a run
     * that accrued billing ends without succeeding (#3878, `handle.billing.ts`).
     */
    /** @internal */ public readonly onSubagentSucceeded?: (
      usage: SubagentTrace['usage'],
      costUsd: number | undefined,
    ) => void,
    /**
     * Progress-aware idle-watchdog window (ms) for this fork's turn. `0` (or
     * any non-positive value) disables the watchdog; the wall-clock
     * {@link timeoutMs} still applies. Runs concurrently with `withTimeout` and
     * aborts the SAME controller, so an idle-fire flows through the identical
     * classification + partial-output path. Resolved at the fork site
     * (`config.idleTimeoutMs ?? resolveSubagentIdleTimeoutMs()`). Defaults to
     * `0` for the rare direct constructor callers (tests/bare harnesses), which
     * keeps the watchdog opt-in there — the production fork path always supplies
     * the resolved value.
     */
    /** @internal */ public readonly _idleTimeoutMs: number = 0,
  ) {
    this._progressSink = progressSink;
    this._parentId = parentId;
  }

  get status(): SubagentStatus {
    return this._currentStatus;
  }

  get durationMs(): number | undefined {
    return this._lastDurationMs;
  }

  async run(prompt: string | ContentBlockParam[], sinkOverride?: SubagentProgressSink): Promise<Message> {
    if (this.runInProgress || this._currentStatus === 'running') throw new Error(`Subagent ${this.id} is already running`);
    // Invariant: reset the captured stop reason here — after the `running`
    // guard, before the `cancelled` short-circuit — so a re-invoked or
    // cancelled handle never surfaces a PRIOR run's stopReason on the error
    // result built by `runToResult`'s catch. Past the `running` guard
    // `currentStatus` is never `running` (and there is no `await` before it is
    // set below), so no in-flight run owns this value for us to clobber.
    this._lastStopReason = undefined;
    if (this._currentStatus === 'cancelled') throw new Error(`Subagent ${this.id} is cancelled`);
    const billingContext: RunBillingContext = {};
    this._billingContext = billingContext;

    // runInProgress and _currentStatus are set inside the try so a synchronous
    // throw between here and the try (e.g. PauseAwareCeiling construction) cannot
    // leave the handle permanently locked (#3931 item 2).
    const startTime = Date.now();
    // Pause-aware wall-clock ceiling. The ceiling is still un-resettable BY THE
    // CHILD — only a provider-reported pause (`paused` w/ resetsAt, `rate_limit`
    // w/ retryAfterMs) can move it, each grant is bounded by that reported
    // window, and total accumulated extension is capped by
    // SUBAGENT_MAX_PAUSE_EXTENSION_MS, so worst-case lifetime stays finite and
    // predictable. Without pause events the extender grants nothing and
    // withTimeout behaves exactly as before. Skipped entirely when no budget
    // applies (`timeoutMs <= 0`): there is no ceiling to extend.
    const pauseCeiling =
      Number.isFinite(this.timeoutMs) && this.timeoutMs > 0
        ? new PauseAwareCeiling(this.timeoutMs, SUBAGENT_MAX_PAUSE_EXTENSION_MS, (info) => {
            // Witness-layer: each non-zero pause extension is now observable in
            // the trace, not just in the eventual terminal timeout error. Fire-
            // and-forget so a slow trace write can never delay the deadline
            // re-arm (mirrors the `idle_watchdog_fired` emit a few lines down).
            void emitSessionPhase(this._traceWriter, {
              phase: 'pause_extension_granted',
              metadata: {
                subagentId: this.id,
                grantMs: info.grantMs,
                totalGrantedMs: info.totalGrantedMs,
                remainingCapMs: info.remainingCapMs,
                grantCount: info.grantCount,
                ...(info.pauseDescription !== undefined && {
                  pauseDescription: info.pauseDescription,
                }),
              },
            });
          })
        : undefined;
    this._pauseCeiling = pauseCeiling;
    try {
      // Set flags inside the try so any synchronous throw above (e.g. from
      // PauseAwareCeiling construction) cannot leave the handle permanently
      // locked with runInProgress=true (#3931 item 2).
      this.runInProgress = true;
      this._currentStatus = 'running';
      const p = withTimeout(streamWithModelFallback(this, prompt, sinkOverride, billingContext), this.timeoutMs, {
        controller: this._controller,
        label: this.id,
        ...(pauseCeiling !== undefined && { extender: pauseCeiling }),
      });
      this.inFlight = p;
      const msg = await p;
      this._lastMessage = msg.content;
      this._lastDurationMs = Date.now() - startTime;
      this._currentStatus = 'succeeded';
      this.latestTerminalStatus = 'succeeded';
      // #5544 L1-04: compute the absolute deadline so drain turns share the
      // same wall-clock budget as the initial turn. When timeoutMs <= 0 no
      // budget applies; passing 0 makes withTimeout a no-op inside the drain.
      const deadlineMs = Number.isFinite(this.timeoutMs) && this.timeoutMs > 0
        ? startTime + this.timeoutMs
        : 0;
      return await drainAndEmitSuccess(this, msg, startTime, sinkOverride, billingContext, deadlineMs);
    } catch (err) {
      this._lastDurationMs = Date.now() - startTime;
      // Invariant: own-budget timeouts classify 'failed', inherited (cascaded)
      // timeouts stay 'cancelled'. Wall-clock budget expiry — withTimeout
      // aborts our controller with the TimeoutError as the abort REASON before
      // its race rejects, and abort listeners fire synchronously — so the
      // stream often unwinds with an incidental AbortError in the same tick.
      // The signal reason, not the thrown error, is the authoritative cause.
      // Surface the budget error to callers and classify it as a failure below.
      //
      // Origin guard: only OUR OWN budget expiry counts. An ancestor's
      // TimeoutError cascades down UNWRAPPED (AbortGraph.linkChild / abort()
      // reuse the same reason object), so an inherited timeout would otherwise
      // be misread as this handle's own budget and wrongly classified 'failed'
      // — a nested subagent torn down because an ANCESTOR timed out did no
      // wrong. isCascading(this.id) is true exactly when the graph aborted us
      // as a descendant; exclude that case so cascaded timeouts stay
      // 'cancelled'.
      const timeoutReason =
        this._controller.signal.aborted &&
        this._controller.signal.reason instanceof TimeoutError &&
        !this.abortGraph.isCascading(this.id)
          ? this._controller.signal.reason
          : undefined;
      const surfacedErr = timeoutReason ?? err;
      // Arm late-stream settlement before any callback or awaited trace write.
      // Explicit cancel during a live success/drain still uses its existing
      // catch/success settlement; only catch abandons the original stream.
      billingContext.terminalOutcome =
        (this._currentStatus as string) === 'cancelled' ||
        (this._controller.signal.aborted && timeoutReason === undefined)
          ? 'cancelled'
          : 'failed';
      // currentStatus is 'cancelled' only when cancel() already ran and
      // emitted its own lifecycle event. In that case we suppress the
      // failed event here to avoid a double-emit for the same termination.
      if ((this._currentStatus as string) === 'cancelled') {
        // cancel() already emitted the row and settled the billing known then;
        // settle any spend that accrued after it (a `done` drained on
        // interrupt) so it still reaches the rollup, counted once (#3878).
        // Emit a billing_settled session_phase carrying cumulative run totals
        // (not a delta); consumers derive the post-cancel delta by subtracting
        // the cancelled row's watermark (#3931 item 1).
        // Fire-and-forget: mirrors pause_extension_granted.
        const postCancelFields = settleUnreportedBilling(this, 'cancelled', billingContext);
        if (postCancelFields.provider !== undefined && postCancelFields.tokens !== undefined) {
          const { uncachedInput, cacheRead, cacheWrite, output } = postCancelFields.tokens;
          void emitSessionPhase(this._traceWriter, {
            phase: 'billing_settled',
            metadata: {
              subagentId: this.id,
              provider: postCancelFields.provider,
              uncachedInput,
              cacheRead,
              cacheWrite,
              output,
            },
          });
        }
      } else {
        // Invariant: cascade classification. When our controller's signal is
        // aborted at this point AND cancel() didn't fire (otherwise status
        // would already be 'cancelled') AND the abort reason is not our own
        // wall-clock budget, the throw unwound because an ancestor cascade
        // hit our controller. Treat this as 'cancelled', not 'failed' — the
        // subagent did no wrong; it was torn down externally. The trace and
        // the result-object status must agree so downstream consumers
        // (operator dashboard, future ActiveWorkRegistry) can correctly
        // attribute cascade terminations vs. genuine failures.
        //
        // Budget expiry is the deliberate carve-out: a TimeoutError abort
        // reason means THIS run exceeded its own budget — a failure of the
        // run, not an external teardown. Classifying it 'cancelled' made
        // background timeouts vanish entirely: BgResultNotifier is
        // notice-only for cancelled jobs (it never injects them into the
        // parent context), so the timeout error promised by the fork-budget
        // contract was recorded but never delivered (P2 review finding on
        // #465). 'failed' flows through runToResult → registry → notifier
        // injection with partial output intact.
        //
        // Awaited (not fire-and-forget) for the same reason as the success
        // path: onTerminal() below may seal the owning session's trace, and a
        // seal that lands before this write is enqueued would drop the terminal
        // record. Awaiting guarantees the event is persisted first.
        if (this._controller.signal.aborted && timeoutReason === undefined) {
          // Annotate a timeout-driven cascade: `timeoutReason` is undefined here
          // (this branch's guard), so a TimeoutError on the signal means the
          // origin guard above classified it as CASCADED (isCascading true) —
          // i.e. an ANCESTOR's wall-clock budget expired and the abort came down
          // to us. Flag it so a trace reader can tell a timeout cascade from an
          // ordinary parent/explicit cancel. Not our own budget → still
          // 'cancelled', not 'failed'.
          const cascadeTimedOut = this._controller.signal.reason instanceof TimeoutError;
          await emitSubagentLifecycle(this._traceWriter, {
            transition: 'cancelled',
            subagentId: this.id,
            source: 'cascade',
            ...(cascadeTimedOut ? { timeout: true } : {}),
            ...settleUnreportedBilling(this, 'cancelled', billingContext),
          });
          this._currentStatus = 'cancelled';
          this.latestTerminalStatus = 'cancelled';
        } else {
          await emitSubagentLifecycle(this._traceWriter, {
            transition: 'failed',
            subagentId: this.id,
            errorClass: surfacedErr instanceof Error ? surfacedErr.constructor.name : 'Unknown',
            errorMessage: errorMessage(surfacedErr),
            partialOutputBytes: Buffer.byteLength(this._lastStreamedContent, 'utf8'),
            // Classify our OWN wall-clock budget expiry as a timeout failure.
            // `timeoutReason` is set (see the origin-guarded detection above)
            // exactly when THIS handle's controller was aborted with a
            // TimeoutError that is NOT a cascade — the guillotined-by-budget
            // case #583/this PR targets. Absent for any other failure.
            ...(timeoutReason !== undefined ? { failureClass: 'timeout' as const } : {}),
            ...settleUnreportedBilling(this, 'failed', billingContext),
          });
          this._currentStatus = 'failed';
          this.latestTerminalStatus = 'failed';
        }
      }
      this._onTerminal();
      throw surfacedErr;
    } finally {
      this.inFlight = null;
      this.runInProgress = false;
    }
  }

  async runToResult(
    prompt: string | ContentBlockParam[],
    sinkOverride?: SubagentProgressSink,
  ): Promise<SubagentResult<T>> {
    return runToResultImpl(this, prompt, sinkOverride);
  }

  runInBackground(
    prompt: string,
    onResult?: (result: SubagentResult<T>) => void,
    onProgress?: (event: OutputEvent) => void,
  ): void {
    return runInBackgroundImpl(this, prompt, onResult, onProgress);
  }

  async cancel(): Promise<void> {
    // Two idempotency paths: a prior `cancel()` flipped `currentStatus`; a
    // prior `teardown()` already fired the stop hook without touching status.
    // Either case means nothing to do here.
    if (this._currentStatus === 'cancelled' || this._stopDispatched) return;

    // Preserve the real terminal status for SubagentStop — a successful run
    // followed by a teardown-cancel is still a 'succeeded' subagent from the
    // hook's perspective. Falls back to 'cancelled' when no run resolved.
    const reportedStatus: SubagentStatus = this.latestTerminalStatus ?? 'cancelled';
    this._currentStatus = 'cancelled';

    // Witness layer: emit subagent_lifecycle.cancelled BEFORE the abort
    // cascade fires. Two reasons for the ordering:
    //   1. Trace ordering preserves causality — the cancelled lifecycle
    //      record is the explicit user-initiated termination; the
    //      cascade abort events that follow descend from it.
    //   2. If the cascade triggers a child's run() to throw, the child's
    //      catch block sees `currentStatus === 'cancelled'` and skips
    //      its own failed-emission. Without emitting first, the child's
    //      failed event would race with our cancelled event.
    // source='explicit' marks this as a caller-initiated cancel — distinct
    // from cascade-driven cancellation which will be emitted by the
    // abort-graph wiring in a follow-up commit.
    // Store the promise so the drain can await it within the timeout bound
    // (#3714: the emit is otherwise fire-and-forget and may not reach the
    // writer before the seal fires when the sink's write() is async).
    this._pendingCancellationWrite = emitSubagentLifecycle(this._traceWriter, {
      transition: 'cancelled',
      subagentId: this.id,
      source: 'explicit',
      // Unreported spend accrued before the cancel (#3878): stamps the
      // cumulative total fields (not a delta); `{}` when all spend was already
      // reported. May undercount spend that lands later — the rollup is authoritative.
      ...settleUnreportedBilling(this, 'cancelled'),
    });

    this._steeringMessages.length = 0;
    this._progressEvents.length = 0;
    this._pendingWorkspaceEntries.length = 0;
    try {
      this.abortGraph.abort(this.id, 'cancelled');
    } catch {
      // graph abort is best-effort
    }
    try {
      if (this.inFlight) await this.session.interrupt();
    } catch {
      // ignore interrupt errors
    }
    try {
      await this.session.close();
    } finally {
      await dispatchStopAndRelease(this, reportedStatus);
    }
  }

  async teardown(options?: { deferInjectContextToCaller?: boolean }): Promise<void> {
    // Idempotent — once the stop hook has fired (via either path), teardown
    // is a no-op. Intentional: `handle.status` stays truthful for succeeded
    // runs; no abort-graph notification, no currentStatus mutation.
    if (this._stopDispatched) return;

    // Use the real terminal status when available. Never-ran handles fall
    // back to 'cancelled' — same fallback as cancel() for consistency.
    const reportedStatus: SubagentStatus = this.latestTerminalStatus ?? 'cancelled';

    try {
      // Defensive: teardown on an in-flight run is not the primary use case
      // (callers should `cancel()` instead), but if it happens, interrupt so
      // `session.close()` doesn't hang on the live query.
      if (this.inFlight) await this.session.interrupt();
    } catch {
      // ignore interrupt errors
    }
    this._steeringMessages.length = 0;
    this._progressEvents.length = 0;
    this._pendingWorkspaceEntries.length = 0;
    try {
      await this.session.close();
    } finally {
      await dispatchStopAndRelease(this, reportedStatus, options);
    }
  }

  getLastStopInjectContext(): string | undefined {
    return this._lastStopInjectContext;
  }

  /** Pending user messages queued via sendMessage(). */
  readonly _pendingUserMessages: string[] = [];
  /**
   * FIX-2: True while the drain loop is executing so sendMessage() can
   * still accept pushes even though _currentStatus is already 'succeeded'.
   */
  /** @internal */ _drainingMessages = false;

  sendMessage(text: string): void {
    // FIX-4: Discard empty/whitespace-only messages before any other check.
    if (!text.trim()) return;
    // Item 8: silently drop messages when the subagent has already reached a
    // terminal state. The task-view UI may call this while the subagent races
    // to completion; throwing here would surface a confusing error.
    // FIX-2: Allow pushes while the drain loop is running (_drainingMessages),
    // even though _currentStatus has already flipped to 'succeeded'.
    if (
      (this._currentStatus === 'succeeded' ||
        this._currentStatus === 'failed' ||
        this._currentStatus === 'cancelled') &&
      !this._drainingMessages
    ) {
      return;
    }
    this._pendingUserMessages.push(text);
  }

  /** Ring buffer of pending steering messages (capacity: 3). Consumed by _beforeNextRound. */
  readonly _steeringMessages: string[] = [];

  /** Ring buffer of progress events emitted by this child (capacity: PROGRESS_RING_CAPACITY). */
  readonly _progressEvents: import('../tools/subagent/emit-progress.js').ProgressEventPayload[] = [];

  /**
   * Ring buffer of pending workspace entries to deliver at the next
   * tool-call boundary. Accumulated by workspace_subscribe deliveryFn calls;
   * drained into one `<workspace-delivery>` XML envelope by _drainWorkspaceDeliveries().
   * Cap: WORKSPACE_DELIVERY_RING_CAPACITY (10). Oldest-first eviction.
   * @internal
   */
  readonly _pendingWorkspaceEntries: WorkspaceEntry[] = [];

  /**
   * Cumulative count of workspace entries dropped due to ring-buffer overflow
   * since the last drain. Incremented in the deliveryFn (wiring.ts) when an
   * eviction occurs; reset to 0 in _drainWorkspaceDeliveries after reading.
   * Surfaced as dropped="N" in the <workspace-delivery> XML envelope so the
   * subscribing model knows entries were lost.
   * @internal
   */
  _workspaceDroppedSinceDrain: number = 0;

  /**
   * The WorkspaceStore this child is subscribed to, if any. Set by
   * workspace-subscription-wiring.ts after handle construction, used by
   * dispatchStopAndRelease to call unsubscribeAll(agentId) on teardown.
   * @internal
   */
  _workspaceStore: WorkspaceStore | undefined = undefined;

  /**
   * Queue a mid-run steering message for delivery at the next tool-call boundary.
   *
   * This is the **model-owned** steering domain: the parent model calls
   * `send_message_to_agent` which routes here for background subagents.
   * Foreground subagents are steered by the **human** via the interrupt
   * picker (Ctrl+C → Steer) which delivers through the REPL turn loop,
   * not through this method. See `interrupt-picker.ts` for that path.
   */
  steer(text: string): boolean {
    if (!text.trim()) return false;
    if (
      (this._currentStatus === 'succeeded' ||
        this._currentStatus === 'failed' ||
        this._currentStatus === 'cancelled') &&
      !this._drainingMessages
    ) {
      return false;
    }
    if (this._controller.signal.aborted) return false;
    if (this._steeringMessages.length >= 3) this._steeringMessages.shift();
    this._steeringMessages.push(text);
    return true;
  }

  /**
   * Push a progress event into the ring buffer (capacity: PROGRESS_RING_CAPACITY).
   * Evicts the oldest entry when the buffer is full (oldest-first eviction,
   * matching the _steeringMessages pattern). Silently drops the event when the
   * subagent has already reached a terminal state.
   * @internal — called by the emit_progress tool handler in
   *   `tools/subagent/emit-progress.ts`.
   */
  emitProgress(payload: import('../tools/subagent/emit-progress.js').ProgressEventPayload): void {
    if (
      this._currentStatus === 'succeeded' ||
      this._currentStatus === 'failed' ||
      this._currentStatus === 'cancelled'
    ) {
      return;
    }
    if (this._progressEvents.length >= PROGRESS_RING_CAPACITY) {
      this._progressEvents.shift();
    }
    this._progressEvents.push(payload);
  }

  /**
   * Drain all pending workspace entries into a single `<workspace-delivery>`
   * XML envelope. Returns undefined when the buffer is empty.
   * Reads and resets _workspaceDroppedSinceDrain so the envelope carries the
   * cumulative drop count since the last delivery (dropped="N" attribute).
   * @internal
   */
  private _drainWorkspaceDeliveries(): string | undefined {
    if (this._pendingWorkspaceEntries.length === 0) return undefined;
    const entries = this._pendingWorkspaceEntries.splice(0); // drain all
    const dropped = this._workspaceDroppedSinceDrain;
    this._workspaceDroppedSinceDrain = 0;
    return formatWorkspaceDeliveryEnvelope(entries, dropped);
  }

  /**
   * Stable closure consumed by the provider loop's inter-round hook.
   * Returns a combined string of any pending steering message and all pending
   * workspace deliveries, or undefined when both are empty.
   * @internal
   */
  get _beforeNextRound(): () => string | undefined {
    return () => {
      const steering = this._steeringMessages.shift();
      const workspace = this._drainWorkspaceDeliveries();
      if (steering !== undefined && workspace !== undefined) return steering + '\n\n' + workspace;
      return steering ?? workspace;
    };
  }
}
