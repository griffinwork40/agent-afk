/**
 * The monetary budget check shared by both places a session's spend grows: its
 * own `turn.completed` (`stream-consumer.turn-handlers.ts`) and a completed
 * subagent (`agent-session.executors.ts`).
 *
 * @module agent/session/budget-gate
 */

import { BudgetExceededError } from '../../utils/errors.js';
import { emitBudget } from '../trace/emit.js';
import type { TraceSink } from '../trace/index.js';
import type { BudgetNotices } from './accounting-accumulator.js';

/** Fraction of `maxBudgetUsd` at which the budget warning fires. */
export const BUDGET_WARN_THRESHOLD = 0.8;

type BudgetCallback = (runningCostUsd: number, maxBudgetUsd: number) => void;

export interface BudgetGate {
  maxBudgetUsd: number;
  /** Which notices this session has already produced. Mutated here. */
  notices: BudgetNotices;
  warnBudget: BudgetCallback | undefined;
  notifyBudgetAbort: BudgetCallback | undefined;
  abort: (reason: BudgetExceededError) => void;
  traceWriter: TraceSink | undefined;
}

/** Run a surface callback; a throw or a rejected promise is swallowed. */
function callSafely(callback: BudgetCallback | undefined, running: number, max: number): void {
  try {
    // `=> void` also accepts async functions, so the result may be a promise.
    const result: unknown = callback?.(running, max);
    void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Accounting and enforcement must proceed whatever the callback does.
  }
}

/**
 * Compare `runningCostUsd` with the ceiling: warn from 80%, abort from 100%.
 * Returns the abort reason on a breach, otherwise undefined.
 *
 * Contract: on a breach the order is trace event, notification, abort. The
 * abort can close the stream at once, so anything after it may be lost. The
 * notification is started, not awaited. `stopped` is set before calling out, so
 * a callback that re-enters the gate is not called again; the abort is outside
 * that guard, so every breach aborts. Going straight past 100% produces no
 * warning.
 *
 * @param runningCostUsd   Lifetime spend, including the cost that just landed.
 * @param lastTurnCostUsd  The cost that just landed (trace payload only).
 */
export function checkBudget(
  gate: BudgetGate,
  runningCostUsd: number,
  lastTurnCostUsd: number,
): BudgetExceededError | undefined {
  const { maxBudgetUsd, notices, traceWriter } = gate;
  const trace = (subKind: 'warning' | 'stop'): void => {
    void emitBudget(traceWriter, {
      kind: 'monetary', subKind, runningCostUsd, maxBudgetUsd, lastTurnCostUsd,
    });
  };

  if (runningCostUsd >= maxBudgetUsd) {
    if (!notices.stopped) {
      notices.stopped = true;
      trace('stop');
      callSafely(gate.notifyBudgetAbort, runningCostUsd, maxBudgetUsd);
    }
    const reason = new BudgetExceededError(runningCostUsd, maxBudgetUsd);
    gate.abort(reason);
    return reason;
  }

  if (
    gate.warnBudget !== undefined &&
    !notices.warned &&
    runningCostUsd >= maxBudgetUsd * BUDGET_WARN_THRESHOLD
  ) {
    notices.warned = true;
    trace('warning');
    callSafely(gate.warnBudget, runningCostUsd, maxBudgetUsd);
  }
  return undefined;
}
