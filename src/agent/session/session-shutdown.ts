/**
 * Session-shutdown coordination, extracted from {@link AgentSession}.
 *
 * Owns the `dispatchSessionEndOnce` procedure and the guard flag that
 * ensures it runs exactly once per SDK lifecycle cycle. Callers
 * (`close()`, `reset()`, `onAbort()`, and the `pullInitialization` error
 * path) each obtain the same once-gate through
 * {@link SessionShutdown.dispatchOnce}.
 *
 * No back-reference to {@link AgentSession}: all external state is
 * accessed through the {@link ShutdownDeps} context bag.
 *
 * @module agent/session/session-shutdown
 */

import { releaseCheckpointOwner } from '../file-checkpoint/retention.js';
import type { TraceWriter } from '../trace/writer.js';
import { awaitPendingWritesBounded, SEAL_PENDING_WRITES_TIMEOUT_MS } from '../trace/pending-writes.js';
import { dispatchSessionEnd } from './hooks-dispatch.js';
import { emitClosureEvent, sealTraceWriter, type SealTraceInput } from './closure-emitter.js';
import type { AccountingAccumulator } from './accounting-accumulator.js';
import type { HookRegistry } from '../hooks.js';
import type { AgentConfig } from '../types.js';

/** Context bag threaded into {@link SessionShutdown} at construction. */
export interface ShutdownDeps {
  getConfig: () => AgentConfig;
  getAbortController: () => AbortController;
  getHookRegistry: () => HookRegistry | undefined;
  accounting: AccountingAccumulator;
  getTurnCount: () => number;
  getSessionId: () => string | undefined;
  /** The seal-capable TraceWriter — undefined when this session is not the owner. */
  ownedTraceWriter: TraceWriter | undefined;
  /** Whether this session owns the trace seal (second-arg ownership check). */
  ownsTraceSeal: boolean;
  /** Assistant texts from the in-memory history, threaded to SessionEnd hooks. */
  getAssistantTexts?: () => readonly string[];
}

/**
 * Coordinates the once-only session-end dispatch: closure-event emission,
 * optional trace-seal, and SessionEnd hook dispatch.
 */
export class SessionShutdown {
  private dispatched = false;
  private readonly deps: ShutdownDeps;

  constructor(deps: ShutdownDeps) {
    this.deps = deps;
  }

  /**
   * Reset the dispatched flag for a new SDK lifecycle cycle (after `/clear`).
   * Must be called before the new cycle begins so SessionEnd fires once per
   * cycle, not once per session-object lifetime.
   */
  reset(): void {
    this.dispatched = false;
  }

  /**
   * Run the full session-end sequence, guarded by a once-only flag.
   *
   * Ordering (externally governed by writer contract — see Invariant below):
   *   1. Drain in-flight subagents (bounded, never rethrows).
   *   2. Emit the `closure` trace event.
   *   3. Seal the trace writer (top-level sessions only; never on `reset`).
   *   4. Dispatch the SessionEnd hook.
   *   5. Await background SessionEnd handlers (top-level, non-reset only).
   *
   * Both (2) and (3) swallow writer errors so a broken sink never masks the
   * real session-end reason from downstream observers.
   *
   * Invariant: in-flight children must be cascade-aborted and drained BEFORE
   * the writer is sealed; `seal()` flips `sealed = true` synchronously and
   * `write()` rejects on a sealed writer, so a terminal row whose `write()`
   * has not been entered by the time seal begins is lost silently (#733).
   * The drain is bounded and never rethrows — a wedged child must not
   * convert "parent finished" into a hang.
   *
   * Invariant: sealing BEFORE the SessionEnd hook fires so a hook-thrown
   * exception cannot leave the trace `sealed-crashed` on the normal close
   * path (a hook crash would surface as a separate `hook_decision: block`
   * record, not erase the seal).
   */
  async dispatchOnce(reason: string): Promise<void> {
    if (this.dispatched) return;
    this.dispatched = true;

    const {
      getConfig,
      getAbortController,
      getHookRegistry,
      accounting,
      getTurnCount,
      getSessionId,
      ownsTraceSeal,
      ownedTraceWriter,
      getAssistantTexts,
    } = this.deps;
    const config = getConfig();

    // Drain both the opt-in executor bundle (#3442) and the caller-supplied
    // tree hook concurrently; neither may reject the shutdown.
    await Promise.all([
      config.executors?.drain(reason).catch(() => {}),
      config.drainSubagents?.(reason).catch(() => {}),
    ]);

    // Turns have stopped, so the sweep may reclaim this session's checkpoints.
    const checkpointSessionId = config.enableFileCheckpointing ? getSessionId() : undefined;
    if (checkpointSessionId !== undefined && reason !== 'rewind') releaseCheckpointOwner(checkpointSessionId);

    // Cancellation/drain can abandon a provider iterator. Wait for its final
    // billing callback BEFORE freezing accounting, not inside writer.seal().
    // Each source already unions root-manager AND compose-node streams via
    // `pendingChildBillingStreams` (manager-shutdown-config.ts).
    const pendingBilling = [
      ...(config.executors?.getPendingChildBillingStreams?.() ?? []),
      ...(config.getPendingChildBillingStreams?.() ?? []),
    ];
    await awaitPendingWritesBounded(
      [...new Set(pendingBilling)], SEAL_PENDING_WRITES_TIMEOUT_MS, 'SessionShutdown',
      (unsettled, total) => `[SessionShutdown] billing: abandoned ${unsettled} of ${total} pending child ` +
        `stream(s) after ${SEAL_PENDING_WRITES_TIMEOUT_MS}ms — taking accounting snapshot anyway; billing may be incomplete`,
    );

    const signals = accounting.closureSignals(getAbortController().signal, reason);
    const acct = accounting.snapshot();

    await emitClosureEvent(config.traceWriter, {
      ...signals,
      finalTurnCount: getTurnCount(),
      finalCostUsd: acct.sessionRunningCostUsd,
      runningTokens: acct.sessionRunningTokens,
      ...(acct.sessionOverage !== undefined ? { overage: acct.sessionOverage } : {}),
      // Present on forked children only; absent for the root session. Stamped
      // into the closure payload so parseTraceSignals can skip child closures
      // and avoid falsely downgrading the root facet (#3883).
      ...(config.subagentId !== undefined ? { subagentId: config.subagentId } : {}),
    }).catch(() => {});

    // Invariant: only a session explicitly given the separate owner capability
    // (the second constructor arg to AgentSession) may seal the shared
    // TraceWriter. Fork configs inherit only the TraceSink — the type split
    // prevents promotion. seal() is a one-shot hard gate: a child sealing
    // first would silently truncate all later records.
    // Subagents still emit their own `closure` record above; only the seal
    // is gated. If the top-level never calls close(), the process-exit
    // backstop still seals.
    //
    // Invariant (#4884): `reset` (`/clear`) never seals. The REPL keeps the
    // same writer after a reset, so a seal here would make the writer reject
    // every later event and leave the next conversation untraced. One trace
    // spans the process lifetime: each cycle's `closure` above delimits it
    // (cost.ts sums closures per cycle), and only the final close/error seals.
    const seals = ownsTraceSeal && reason !== 'reset' && reason !== 'rewind';
    if (seals) {
      const sealInput: SealTraceInput = {
        ...signals,
        finalTurnCount: getTurnCount(),
        finalCostUsd: acct.sessionRunningCostUsd,
        subagentCompletedCount: acct.subagentCompletedCount,
        subagentRunningTokens: acct.subagentRunningTokens,
        subagentRunningCostUsd: acct.subagentRunningCostUsd,
        ...(acct.sessionBilling !== undefined ? { sessionBilling: acct.sessionBilling } : {}),
        ...(acct.subagentBilling !== undefined ? { subagentBilling: acct.subagentBilling } : {}),
        // Collect in-flight child terminal emit promises so they land before
        // session_sealed even when the drain timed out or was not configured
        // (#3714). Called after the drain so all active handles have had a
        // chance to start their cancellation emits.
        pendingChildTerminalWrites: config.getPendingChildTerminalWrites?.(),
      };
      await sealTraceWriter(ownedTraceWriter, sealInput).catch(() => {});
    }

    await dispatchSessionEnd(
      getHookRegistry(),
      {
        event: 'SessionEnd',
        sessionId: getSessionId(),
        reason,
        // Subagent provenance: lets session-scoped SessionEnd hooks (e.g.
        // the memory writer) skip forked children, which inherit this registry.
        parentSessionId: config.parentSessionId,
        // Authoritative trace path for the run-receipt hook. The witness
        // dir is keyed by the writer's session label (random on the one-shot
        // path), not by sessionId, so a hook cannot reconstruct it.
        ...(config.traceWriter
          ? { tracePath: config.traceWriter.getTracePath() }
          : {}),
        // Effective working directory for the session — threaded so
        // session-end hooks (e.g. the yield probe) run git/gh against the
        // session's repo rather than process.cwd().
        ...(config.cwd ? { cwd: config.cwd } : {}),
        // In-memory assistant turns, for surfaces that never write a sidecar.
        ...(getAssistantTexts ? { assistantTexts: getAssistantTexts() } : {}),
      },
      // Invariant: skip traceWriter when this session sealed it (step 3
      // above) — the writer is sealed, so the hook_decision write would throw.
      config.traceWriter && !seals ? { traceWriter: config.traceWriter } : {},
    );

    // Invariant: `reset` (`/clear`) must NOT await background SessionEnd
    // handlers. That is the whole point of the lane: the SPINE classifier's
    // model call (measured 1-5s) used to sit between `/clear` and the screen
    // clear. The REPL process outlives a reset, so the chain finishes while
    // the next conversation runs. Every other reason (close, error) awaits
    // the chain so one-shot / daemon / Telegram teardown keeps its old
    // complete-before-return behaviour, and that includes work a prior
    // `/clear` queued. Forks share the parent's registry, so a child must
    // never drain: it would block on the parent's queued work.
    if (reason !== 'reset' && config.parentSessionId === undefined) {
      await getHookRegistry()?.drainBackground?.();
    }
  }
}
