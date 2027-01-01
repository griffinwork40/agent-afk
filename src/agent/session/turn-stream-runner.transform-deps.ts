/**
 * Factory for the per-turn {@link TransformDeps} bag consumed by
 * {@link transformProviderEvent}. Extracted from {@link TurnStreamRunner} so
 * `turn-stream-runner.ts` stays within the 350-code-line ceiling.
 *
 * @module agent/session/turn-stream-runner.transform-deps
 */

import { buildBudgetTransformDeps, seededBudgetCost } from './turn-stream-runner.budget-warn.js';
import { type TransformDeps } from './stream-consumer.js';
import type { TurnRunnerDeps } from './turn-stream-runner.js';

/**
 * Build the per-turn `TransformDeps` bag that wires session callbacks into
 * the stream consumer. A fresh instance per turn prevents cross-turn state
 * leakage (the `_successfulToolNames` accumulator is turn-scoped).
 *
 * @param deps          The runner's context bag.
 * @param warnedBudget  Session-scoped 80%-warning dedup flag (read).
 * @param onBudgetWarn  Callback that sets the flag when the warning fires.
 */
export function buildTransformDeps(
  deps: TurnRunnerDeps,
  warnedBudget: boolean,
  onBudgetWarn: () => void,
): TransformDeps {
  const {
    getConfig,
    getAbortController,
    stateManager,
    accounting,
    setLastResponseMetadata,
    conversationHistory,
  } = deps;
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
    // Running-cost seed, 80% dedup flag, and the warn/abort callbacks (the
    // surface-supplied ones from config win over the console default).
    ...buildBudgetTransformDeps(
      config,
      seededBudgetCost(accounting),
      warnedBudget,
      onBudgetWarn,
      getAbortController().signal,
    ),
    abortBudget: (reason) => {
      const ctrl = getAbortController();
      if (!ctrl.signal.aborted) ctrl.abort(reason);
    },
    // Witness layer: thread the writer so the stream consumer can emit
    // the `budget` trace event on the turn that crosses maxBudgetUsd.
    ...(config.traceWriter ? { traceWriter: config.traceWriter } : {}),
  };
}
