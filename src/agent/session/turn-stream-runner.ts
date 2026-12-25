/**
 * Turn-stream execution, extracted from {@link AgentSession}.
 *
 * Owns the cluster of methods that constitute a single outbound provider turn:
 *   - `buildTransformDeps()` — wires per-turn callbacks into the stream consumer
 *   - `runStream()` — the core `sendMessageStreamInternal` loop
 *   - `assertCanSend()` — pre-turn guard (state, abort, maxTurns)
 *   - `summarize()` — content-block-array → history-string collapse
 *   - `withPendingContext()` — FIFO drain of queued framework context
 *   - `ensureLedger()` — lazy ledger-writer creation on first turn
 *
 * No back-reference to {@link AgentSession}: all mutable state is accessed
 * through the {@link TurnRunnerDeps} context supplied at construction.
 *
 * @module agent/session/turn-stream-runner
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { AbortError } from '../../utils/errors.js';
import { debugLog } from '../../utils/debug.js';
import { buildFatalDone, buildInterruptedDone } from './turn-stream-runner.fatal-done.js';
import {
  isTerminalProviderEvent,
  ProviderTurns,
  type InterruptTarget,
} from './turn-stream-runner.abandoned-turn.js';
import { transformProviderEvent, type TransformDeps } from './stream-consumer.js';
import { prependFrameworkContext } from './framework-context-envelope.js';
import type { AccountingAccumulator } from './accounting-accumulator.js';
import type { LedgerLifecycle } from './ledger-lifecycle.js';
import type { OutputBroadcast } from './output-broadcast.js';
import type { SessionStateManager } from './session-state.js';
import type {
  AgentConfig,
  InputStreamRef,
  OutputEvent,
  ResponseMetadata,
  SessionState,
} from '../types.js';
import type { ProviderQuery, ProviderEvent } from '../provider.js';
import type { Message } from '../types.js';
import type { ToolEventMin } from '../done-evidence.js';
import { dispatchTurnStop } from './turn-stream-runner.stop.js';
import type { StopWiring } from '../types/session-types.js';
import { defaultWarnBudget } from './turn-stream-runner.budget-warn.js';

/**
 * Cost already counted against `maxBudgetUsd`: own turns + completed subagents,
 * summed across ALL lifecycle cycles so a REPL `/clear` does not re-zero the
 * budget (#3882 cause 4).
 */
function seededBudgetCost(accounting: AccountingAccumulator): number {
  const acct = accounting.snapshot();
  return acct.lifetimeSessionCostUsd + acct.lifetimeSubagentCostUsd;
}

/**
 * Context bag passed to {@link TurnStreamRunner} at construction.
 * Most mutable fields are accessed via their owning objects — no raw
 * primitive refs that would diverge on reset. Exception: `conversationHistory`
 * is a raw array reference, but this is safe because the runner is always
 * reconstructed when the history array is replaced on reset, so the ref can
 * never point to a stale array.
 */
export interface TurnRunnerDeps {
  getConfig: () => AgentConfig;
  getAbortController: () => AbortController;
  getProviderIterator: () => AsyncIterator<ProviderEvent>;
  stateManager: SessionStateManager;
  accounting: AccountingAccumulator;
  ledger: LedgerLifecycle;
  outputBroadcast: OutputBroadcast;
  conversationHistory: Message[];
  getInitPromise: () => Promise<void> | null;
  getSessionId: () => string | undefined;
  getState: () => SessionState;
  setState: (s: SessionState) => void;
  getLastResponseMetadata: () => ResponseMetadata | null;
  setLastResponseMetadata: (m: ResponseMetadata) => void;
  getPendingFrameworkContext: () => string[];
  setPendingFrameworkContext: (v: string[]) => void;
  getInboundMessageCount: () => number;
  incInboundMessageCount: () => number;
  getTurnCount: () => number;
  incTurnCount: () => void;
  getProviderQuery: () => ProviderQuery;
  getLedgerMetadata: () => ReturnType<SessionStateManager['getSessionMetadata']>;
  /**
   * Optional raw provider-event observer, called in stream order BEFORE the
   * event is transformed. Feeds the `exit_plan_mode` visible-text gate
   * (`PlanTextTracker.observe`); must be synchronous and must not throw.
   */
  observeProviderEvent?: (event: ProviderEvent) => void;
  /**
   * The surface's CURRENT Stop wiring, read at every turn end (surfaces wire
   * after construction). `undefined` means the surface has not opted in and
   * Stop is not dispatched.
   */
  getStopWiring?: () => StopWiring | undefined;
}

/**
 * Runs a single provider-turn stream, accumulates output events, and yields
 * each {@link OutputEvent}. Constructed once per session; `deps.getProviderIterator()`
 * is re-read on every call so the runner works across resets.
 */
export class TurnStreamRunner {
  private readonly deps: TurnRunnerDeps;
  /**
   * Mutable ref to the active turn's `TransformDeps`. Set when a turn starts,
   * cleared when it ends. Exposed via `getActiveTurnToolEvents()` so the
   * `beforeTurnEnd` provider seam (issue #2714) can read the tool events the
   * session has already accumulated for the in-flight turn.
   *
   * Ordering invariant: the provider calls `beforeTurnEnd` AFTER all tool
   * output events for the turn have been yielded (tool rounds complete before
   * the model emits its final `end_turn`). The session processes those tool
   * events via `transformProviderEvent` before the provider yields
   * `turn.completed`, so `_activeDeps._turnToolEvents` is fully populated by
   * the time the provider calls this seam.
   */
  private _activeDeps: TransformDeps | null = null;
  /**
   * Set by `consumeDoneEvent`'s `finally` block when the real `done` has been
   * recorded to the ledger. Read by `runStream`'s outer `finally` to avoid a
   * double-done when `dispatchTurnStop` throws: the real `done` is already in
   * the ledger so `recordSyntheticDone` must be suppressed. Reset at the top
   * of each turn.
   *
   * Instance-scoping safety invariant (#5673 F1): `TurnStreamRunner` is used
   * exclusively by the sequential `AgentSession` runner, which awaits each
   * `runStream` call to completion before starting the next. No two turns
   * overlap on the same instance, so resetting this flag at the start of each
   * turn (line `this._doneRecordedThisTurn = false` inside `runStream`) is
   * sufficient — there is no concurrent-turn scenario that could cause one
   * turn's flag to bleed into another. If this class is ever used in a
   * concurrent context, `_doneRecordedThisTurn` must be turned into a
   * per-turn local variable.
   */
  private _doneRecordedThisTurn = false;
  /**
   * Session-scoped dedup flag for the 80% budget warning. Persisted here so
   * it survives across the fresh `TransformDeps` objects that
   * `buildTransformDeps()` creates for each turn. Seeded into deps each turn
   * and written back via `onBudgetWarned` when the warning fires.
   *
   * Behaviour when a session resumes already above 80%: `_runningCostUsd` is
   * seeded from the accounting accumulator (which already reflects all prior
   * spend), so on the first completed turn the threshold check in
   * `handleTurnCompleted` will see the cost is already ≥ 80% and fire the
   * warning immediately. This is correct — the warning has never been shown
   * in this session window, so a prompt notice is appropriate.
   */
  private _warnedBudget = false;
  /**
   * The provider turn in flight and the send waiting behind it. The single
   * source of truth for "is a provider turn still running?", which session
   * state is not. See turn-stream-runner.abandoned-turn.ts.
   */
  private readonly turns: ProviderTurns;

  constructor(deps: TurnRunnerDeps) {
    this.deps = deps;
    this.turns = new ProviderTurns({
      consume: (event, turnDeps) => this.consumeProviderEvent(event, turnDeps),
      interruptProvider: () => this.deps.getProviderQuery().interrupt(),
      recordSyntheticDone: (turn) =>
        this.recordSyntheticDone(turn.turnStartMs, turn.interrupted && !turn.hadProviderError),
      // R1.7 (#5174): thread the trace writer so drain_timeout and settle_error
      // phase events are visible in the witness layer.
      traceWriter: deps.getConfig().traceWriter,
    });
    // Every seal path (close, reset, abort) must leave the ledger with an
    // abandoned turn's `done`, even when it has not finished stopping (#4830).
    deps.ledger.setBeforeSeal((reason) => this.turns.seal(reason));
  }

  /**
   * Decide what a session interrupt acts on. `provider` means the caller must
   * forward it; a send still waiting to start has already been cancelled.
   */
  claimInterrupt(): InterruptTarget {
    return this.turns.claimInterrupt();
  }

  /** Id the next send will get; pair with {@link hasNewerSend}. */
  nextSendId(): number {
    return this.turns.nextSendId;
  }

  /** True when a later send has taken over the session's busy state. */
  hasNewerSend(id: number): boolean {
    return this.turns.hasNewerSend(id);
  }

  /** Return the current turn's accumulated tool events, or [] when no turn is active. */
  getActiveTurnToolEvents(): readonly ToolEventMin[] {
    // An abandoned turn is still in flight for the provider after its send has
    // returned, so fall back to the tracker's view of it.
    const deps = this._activeDeps ?? this.turns.openDeps;
    return (deps as { _turnToolEvents?: ToolEventMin[] } | null)?._turnToolEvents ?? [];
  }

  /** Pre-turn guard: throws when the session cannot accept a new message. */
  assertCanSend(): void {
    const { getState, getAbortController, getConfig, getTurnCount, accounting } = this.deps;
    const state = getState();
    if (state === 'closed') throw new Error('Cannot send message: session is closed');
    if (getAbortController().signal.aborted) {
      throw new AbortError('Cannot send message: session aborted');
    }
    if (state === 'processing' || state === 'streaming' || state === 'compacting') {
      throw new Error('Cannot send message: session is busy');
    }
    const config = getConfig();
    if (config.maxTurns && getTurnCount() >= config.maxTurns) {
      // Origin signal for `max_turns_exceeded`: the throw surfaces as a
      // generic dispatch error; flag the cause for closure classification.
      accounting.markMaxTurnsHit();
      throw new Error(`Maximum turns (${config.maxTurns}) exceeded`);
    }
  }

  /** Collapse a content-block array into a single history summary string. */
  summarize(blocks: ContentBlockParam[]): string {
    const textParts: string[] = [];
    let imageCount = 0;
    for (const block of blocks) {
      if (block.type === 'text') textParts.push(block.text);
      else if (block.type === 'image') imageCount++;
    }
    let summary = textParts.join(' ');
    if (imageCount > 0) {
      summary = summary
        ? `${summary} [+ ${imageCount} image(s)]`
        : `[+ ${imageCount} image(s)]`;
    }
    return summary || '[content block(s)]';
  }

  /**
   * Drain queued framework context, prepending it to the outbound content
   * (FIFO) inside the harness-owned `<framework-context>` envelope so readers
   * can split it from what the user typed. Clears the queue so context is
   * delivered exactly once.
   */
  withPendingContext(
    content: string | ContentBlockParam[],
  ): string | ContentBlockParam[] {
    const { getPendingFrameworkContext, setPendingFrameworkContext } = this.deps;
    const pending = getPendingFrameworkContext();
    setPendingFrameworkContext([]);
    return prependFrameworkContext(pending, content);
  }

  /** Create the session ledger writer on first use. */
  ensureLedger(): void {
    const { getConfig, getSessionId, ledger, getLedgerMetadata } = this.deps;
    const config = getConfig();
    ledger.ensure({
      depth: config.depth,
      parentSessionId: config.parentSessionId,
      sessionId: getSessionId(),
      fallbackModel: String(config.model),
      tracePath: config.traceWriter?.getTracePath(),
      getMetadata: getLedgerMetadata,
      credentialSource: config.credentialSource,
    });
  }

  /**
   * Build the per-turn `TransformDeps` bag that wires session callbacks into
   * the stream consumer. A fresh instance per turn prevents cross-turn
   * state leakage (the `_successfulToolNames` accumulator is turn-scoped).
   */
  buildTransformDeps(): TransformDeps {
    const {
      getConfig,
      getAbortController,
      stateManager,
      accounting,
      setLastResponseMetadata,
      conversationHistory,
    } = this.deps;
    const config = getConfig();
    return {
      // Fresh per-turn accumulator for successful tool names (see
      // TransformDeps._successfulToolNames). Initialized here — one deps
      // object per turn — so it never leaks across turns.
      _successfulToolNames: [],
      conversationHistory,
      getSessionMetadata: () => stateManager.getSessionMetadata(),
      setSessionMetadata: (updater) => stateManager.setSessionMetadata(updater),
      updateSessionIdentity: (sid) => stateManager.updateSessionIdentity(sid),
      resolveInitialization: () => stateManager.resolveInitializationOnce(),
      setLastResponseMetadata: (m) => {
        setLastResponseMetadata(m);
        // Mirror per-turn cost/token/stopReason into the session-wide
        // accumulator so the trace writer's `session_sealed` payload
        // reports cumulative spend.
        accounting.recordTurnMetadata(m);
      },
      // Budget enforcement (C6): wire maxBudgetUsd from config so the
      // stream consumer can abort when cumulative cost crosses the ceiling.
      maxBudgetUsd: config.maxBudgetUsd,
      // Tree budget (#3442): seed the per-turn accumulator with everything
      // already spent (prior turns + completed subagents) so the ceiling is
      // cumulative across turns and shared with the subagent tree.
      ...(config.maxBudgetUsd !== undefined ? { _runningCostUsd: seededBudgetCost(accounting) } : {}),
      // Persist the 80% warning dedup flag from session-scoped state so a
      // fresh deps object created for a new turn still sees that the warning
      // already fired. `onBudgetWarned` writes the flag back when it fires.
      ...(config.maxBudgetUsd !== undefined ? { _warnedBudget: this._warnedBudget } : {}),
      ...(config.maxBudgetUsd !== undefined ? { onBudgetWarned: () => { this._warnedBudget = true; } } : {}),
      abortBudget: (reason) => {
        const ctrl = getAbortController();
        if (!ctrl.signal.aborted) ctrl.abort(reason);
      },
      // 80% budget warning (#2194): emit a console notice so unattended
      // surfaces (Telegram, daemon logs) can surface the approaching ceiling
      // before the session aborts. The callback is intentionally thin here —
      // the bot layer can override via a higher-level hook or config.onBudgetWarn.
      ...(config.maxBudgetUsd !== undefined ? { warnBudget: defaultWarnBudget } : {}),
      // Witness layer: thread the writer so the stream consumer can emit
      // the `budget` trace event on the turn that crosses maxBudgetUsd.
      ...(config.traceWriter ? { traceWriter: config.traceWriter } : {}),
    };
  }

  /**
   * Core turn-stream loop: pushes `content` onto the input stream, drains
   * the provider iterator for this turn's events, and yields each
   * {@link OutputEvent}. Awaits `initPromise` first so the session id exists.
   *
   * Corresponds to `AgentSession.sendMessageStreamInternal`.
   *
   * `onTurnStart` runs once this send owns the provider: after any earlier
   * turn has been read out (its tail events observed) and only if this send was
   * not cancelled. Per-turn state that provider events feed must be reset here,
   * not at send time, or a settling turn's tail leaks into this one.
   */
  async *runStream(
    content: string | ContentBlockParam[],
    inputStream: { pushUserMessage: (c: string | ContentBlockParam[]) => void },
    onTurnStart?: () => void,
  ): AsyncIterableIterator<OutputEvent> {
    // Contract: one send owns one provider turn. Wait until the session is
    // initialized and no earlier turn is in flight BEFORE this message is
    // pushed, so this send can only ever read its own turn's events. Until
    // then an interrupt cancels this send instead of reaching the provider.
    const send = this.turns.beginSend();
    try {
      await this.turns.untilClear(send, this.deps.getInitPromise());
    } catch (err) {
      this.turns.withdraw(send);
      throw err;
    }
    const initError = this.deps.stateManager.getInitializationError?.();
    if (initError !== undefined) {
      // The provider never started (e.g. no usable credential). Report the
      // init error as this send's terminal `error` event, so a host that only
      // sends or streams learns why, instead of a stream that ends silently.
      this.turns.withdraw(send);
      yield { type: 'error', error: initError };
      return;
    }
    if (send.cancelled) {
      // Interrupted, or the conversation ended, before it started: nothing
      // reached the provider, so there is no turn to record. The consumer
      // still gets a normal terminal.
      this.turns.withdraw(send);
      yield buildInterruptedDone(0);
      return;
    }
    // R2.1: guard onTurnStart so a throw does not leave `send` registered as
    // pending. Without this, the next interrupt() targets the dead send instead
    // of the running provider turn. Refs #5175.
    try {
      onTurnStart?.();
    } catch (err) {
      this.turns.withdraw(send);
      throw err;
    }

    const effectiveContent = this.withPendingContext(content);
    const historySummary =
      typeof effectiveContent === 'string'
        ? effectiveContent
        : this.summarize(effectiveContent);

    // R2.2 (#5562): run all fallible preparation BEFORE pushing to the input
    // stream. The input stream is a FIFO shared with the provider; once a
    // message is pushed, a later send that reaches the provider can read it as
    // its own. If `ensureLedger` throws after the push but before `startTurn`,
    // no open turn exists to drain the pending message, so it leaks into the
    // next turn. Guard pattern mirrors R2.1 (onTurnStart throw, issue #5175).
    //
    // F1 (issue #5672): `withPendingContext` drains the framework-context queue
    // BEFORE this `ensureLedger` call. If `ensureLedger` were to throw, the
    // drained context would be permanently lost (no rollback). This is
    // intentionally not guarded with a rollback because `LedgerLifecycle.ensure()`
    // is documented as never-throws: it uses only early-return gates and never
    // propagates exceptions. If that invariant is ever broken, callers will lose
    // any queued framework context for that turn — the tradeoff is accepted
    // because the rollback complexity outweighs the risk of the
    // documented-never-throws invariant being violated.
    try {
      this.ensureLedger();
    } catch (err) {
      this.turns.withdraw(send);
      throw err;
    }

    // `content` is the caller's own message; `effectiveContent` may carry
    // drained framework context in front of it. Record both so the web
    // session list can title the session from what the user actually typed.
    const inputSummary = typeof content === 'string' ? content : this.summarize(content);

    const userMessage: Message = {
      role: 'user',
      content: historySummary,
      timestamp: new Date(),
    };
    this.deps.conversationHistory.push(userMessage);
    inputStream.pushUserMessage(effectiveContent);

    this.deps.ledger.recordUser(historySummary, inputSummary);

    this.deps.incInboundMessageCount();

    const deps = this.buildTransformDeps();
    // Expose this turn's deps via _activeDeps so the beforeTurnEnd provider
    // seam can read _turnToolEvents (stop-hook-continuation rule, issue #2714).
    this._activeDeps = deps;

    // Finding 2: reset the per-turn runtime flag so the guard below
    // correctly distinguishes "seam fired this turn" from a prior turn.
    const wiring = this.deps.getStopWiring?.();
    if (wiring) wiring.stopDispatchedBySeam = false;

    // Invariant (#4830): exactly one terminal `done` per turn. The normal path
    // yields `done` from `handleTurnCompleted`. Fatal paths (provider 4xx,
    // stream stall, connection error, budget ceiling) emit `error` and exit
    // without a `done`, leaving cost/duration/stopReason unrecorded. The
    // `finally` block below records a synthetic `done` to the ledger ONLY on
    // those paths. Contract: live stream consumers keep `error` as their single
    // terminal (unchanged from main); the ledger gets exactly one `done` per
    // turn so events.jsonl readers always record cost/duration/stopReason.
    let doneYielded = false;
    let threw = false;
    this._doneRecordedThisTurn = false;

    // Record the wall-clock start of this turn so the synthetic `done` can
    // carry a partial elapsed duration even when the provider never reported one.
    const turnStartMs = Date.now();
    const iterator = this.deps.getProviderIterator();
    // No await between the cancellation check above and this line: from here
    // on an interrupt targets this turn.
    const turn = this.turns.startTurn(send, deps, iterator, turnStartMs);
    // A consumer can leave early: the provider's settlement, not our finally,
    // owns the persistent deadline (including abandoned-turn drains).
    const mode = this.deps.getConfig().persistentMode;
    const owner = mode?.beginTurn(turnStartMs);
    if (mode && owner) void turn.ended.then(() => mode.settleTurn(owner, turn.interrupted));

    try {
      while (true) {
        const result = await iterator.next();
        if (result.done) {
          this.turns.endTurn(turn);
          break;
        }
        // Ordering at the terminal event. (1) Mark it BEFORE handling: the
        // provider has no turn in flight once it has produced its terminal, so
        // an interrupt from here on must not be forwarded. (2) End the turn
        // only AFTER handling: a send waiting behind this turn must not start
        // until the Stop hook has run and the `done` is in the ledger, or the
        // next turn's records would land ahead of this turn's `done`. (3) End
        // it BEFORE the yield: a consumer that closes the stream exactly at
        // the terminal yield has completed the turn, not abandoned it.
        const terminal = isTerminalProviderEvent(result.value);
        if (terminal) this.turns.markTerminal(turn);
        if (result.value.type === 'error') turn.hadProviderError = true;
        const output = await this.consumeProviderEvent(result.value, deps);
        if (terminal) this.turns.endTurn(turn);
        if (output) {
          if (output.type === 'done') doneYielded = true;
          yield output;
        }
        if (terminal) break;
      }
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      const stateAtExit = this.deps.getState();
      // Invariant: `finally` is the ONLY path an aborted or timed-out child
      // takes — closing the generator runs it while `break` does not reach it.
      // A later send may already be waiting behind this turn and own the busy
      // state; only the most recent send marks the session idle.
      if (stateAtExit === 'streaming' && !this.turns.hasNewerSend(send.id)) {
        this.deps.setState('idle');
      }
      // Clear the active deps ref when this send ends (clean, abort, or error),
      // unless a later send has already installed its own.
      if (this._activeDeps === deps) this._activeDeps = null;
      if (this.turns.isOpen(turn) && !turn.terminal && !threw && stateAtExit !== 'closed') {
        // The consumer closed the stream mid-turn. The session reads the rest;
        // the real `done` is recorded then, so no synthetic one here (#4830:
        // exactly one `done` per turn).
        this.turns.abandon(turn);
      } else {
        this.turns.endTurn(turn);
        // Invariant (#4830): ledger gets exactly one `done` per turn. When the
        // loop exits via a fatal path (provider 4xx, stream stall, connection
        // error, budget ceiling, or any unhandled throw) `doneYielded` is still
        // false. Record a synthetic `done` to the ledger ONLY — no yield, no
        // outputBroadcast push — so live stream consumers keep `error` as their
        // single terminal while events.jsonl readers always see a `done` with
        // stopReason / durationMs. See turn-stream-runner.fatal-done.ts for the
        // stopReason mapping.
        if (!doneYielded && !this._doneRecordedThisTurn) {
          this.recordSyntheticDone(turnStartMs, turn.interrupted && !turn.hadProviderError);
        } else if (!doneYielded && this._doneRecordedThisTurn) {
          // F5 (#5673): synthetic done suppressed because consumeDoneEvent's
          // finally block already recorded the real done to the ledger.
          // Log so the suppression is observable in debug traces rather than
          // silently skipped.
          debugLog(
            'TurnStreamRunner: synthetic done suppressed — real done already recorded by consumeDoneEvent',
          );
        }
      }
    }
  }

  /**
   * Handle one provider event: transform, per-turn accounting, Stop dispatch,
   * ledger, broadcast. Returns the output to yield, or null. Shared by the live
   * loop and abandoned-turn settlement so a turn's events are processed the
   * same way whether or not a consumer is still reading.
   *
   * R1.8 (#5174): non-terminal events (every `delta.text`, `tool.output`, etc.)
   * take a synchronous fast-path — `transformProviderEvent`, `observeProviderEvent`,
   * `recordEvent`, and `push` are all synchronous, so there is nothing to await.
   * Only the terminal `done` event needs to suspend for `dispatchTurnStop`.
   * The function signature stays `Promise<OutputEvent | null>` to satisfy the
   * `ProviderTurnHooks.consume` interface and the abandoned-turn settlement loop;
   * the fast-path returns an already-resolved Promise that reduces async
   * allocation overhead per non-terminal token.
   */
  private consumeProviderEvent(
    event: ProviderEvent,
    deps: TransformDeps,
  ): Promise<OutputEvent | null> {
    this.deps.observeProviderEvent?.(event);
    const output = transformProviderEvent(event, deps);
    if (!output) return Promise.resolve(null);

    if (output.type === 'done') {
      // Terminal path: the only one that needs to await (dispatchTurnStop).
      // Extracted to a separate async helper so the non-terminal fast-path
      // above never touches the microtask queue for `await`.
      return this.consumeDoneEvent(output, deps);
    }

    if (output.type === 'error') {
      // Terminal-cause flag: a per-turn provider error must flip the
      // eventual clean close from `succeeded` to `failed`.
      this.deps.accounting.markProviderError();
    }
    // fall through — ledger + broadcast for all non-done events
    // Synchronous fast-path for all non-terminal events (delta.text, tool.output,
    // tool.use.start, assistant.message, progress, notice, …). No await needed.
    this.deps.ledger.recordEvent(output);
    this.deps.outputBroadcast.push(output);
    return Promise.resolve(output);
  }

  /**
   * Async terminal handler for `done` events. Called only once per turn.
   * Extracted from {@link consumeProviderEvent} so the non-terminal fast-path
   * is a plain synchronous function that returns an already-resolved Promise.
   */
  private async consumeDoneEvent(
    output: Extract<OutputEvent, { type: 'done' }>,
    deps: TransformDeps,
  ): Promise<OutputEvent> {
    this.deps.incTurnCount();
    // A completed turn clears a prior error so the seal status
    // reflects the FINAL turn's outcome, not any earlier error.
    this.deps.accounting.clearProviderError();

    // Contract: Stop fires exactly once per top-level turn, from the
    // session layer, so every surface (REPL, Telegram, daemon/cron,
    // chat) gets it. It runs BEFORE `done` is yielded, so a surface
    // never finalizes a turn whose Stop hooks are still running; the
    // wait is bounded by STOP_HOOK_HANDLER_TIMEOUT_MS. Forks and
    // un-wired surfaces are no-ops inside dispatchTurnStop.
    //
    // Finding 2: when the provider exposes setBeforeTurnEnd AND stop
    // wiring is active, the provider seam (stop-hook-continuation.ts)
    // already dispatched Stop BEFORE turn.completed was yielded —
    // dispatching it again here would fire Stop twice per turn.
    // Skip dispatchTurnStop in that case.
    // Finding 2: use the runtime flag set by buildBeforeTurnEnd
    // when the seam actually fired this turn. The old static check
    // (`setBeforeTurnEnd !== undefined`) wrongly suppressed dispatch
    // when the provider exposed the seam but it never ran.
    const seamAlreadyDispatched =
      this.deps.getStopWiring?.()?.stopDispatchedBySeam === true;
    // Finding 2 (#5486): record `done` in a `finally` block so it lands in the
    // ledger and is broadcast even when `dispatchTurnStop` throws.
    try {
      if (!seamAlreadyDispatched) {
        await dispatchTurnStop({
          config: this.deps.getConfig(),
          wiring: this.deps.getStopWiring?.(),
          sessionId: this.deps.getSessionId(),
          signal: this.deps.getAbortController().signal,
          conversationHistory: this.deps.conversationHistory,
          toolEvents: deps._turnToolEvents ?? [],
        });
      }
    } finally {
      this._doneRecordedThisTurn = true;
      this.deps.ledger.recordEvent(output);
      this.deps.outputBroadcast.push(output);
    }
    return output;
  }

  /** Ledger-only synthetic `done` for a turn that ended without a real one. */
  private recordSyntheticDone(turnStartMs: number, interrupted = false): void {
    const elapsed = Date.now() - turnStartMs;
    this.deps.ledger.recordEvent(
      interrupted
        ? buildInterruptedDone(elapsed)
        : buildFatalDone(this.deps.getAbortController().signal, elapsed),
    );
  }

  /**
   * Queue hook-generated framework context for delivery with the next real
   * outbound user message. See the displacement-bug rationale in AgentSession.
   */

  /** Withdraw only the last matching entry that has not yet been drained. */
  withdrawFrameworkContext(text: string): void {
    const pending = this.deps.getPendingFrameworkContext();
    const index = pending.lastIndexOf(text.trim());
    if (index >= 0) this.deps.setPendingFrameworkContext(pending.filter((_, i) => i !== index));
  }

  /** Expose input channels without giving callers access to the runner. */
  createInputStreamRef(pushUserMessage: InputStreamRef['pushUserMessage']): InputStreamRef {
    return {
      pushUserMessage,
      queueFrameworkContext: (text) => this.queueFrameworkContext(text),
      withdrawFrameworkContext: (text) => this.withdrawFrameworkContext(text),
    };
  }

  /** Queue framework context for delivery with the next real outbound user message. */
  queueFrameworkContext(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const pending = this.deps.getPendingFrameworkContext();
    this.deps.setPendingFrameworkContext([...pending, trimmed]);
    debugLog(
      `AgentSession: queued framework context (${trimmed.length} chars) for the next user message`,
    );
  }
}
