/**
 * Budget wiring for {@link TurnStreamRunner.buildTransformDeps}. The thresholds
 * themselves are evaluated in `budget-gate.ts`.
 *
 * @module agent/session/turn-stream-runner.budget-warn
 */

import type { AccountingAccumulator } from './accounting-accumulator.js';
import type { AgentConfig } from '../types.js';
import type { TransformDeps } from './stream-consumer.js';

/**
 * Cost counted against `maxBudgetUsd` right now: own turns + subagents, summed
 * across ALL lifecycle cycles so a REPL `/clear` does not re-zero the budget
 * (#3882 cause 4).
 */
export function lifetimeBudgetCost(accounting: AccountingAccumulator): number {
  const acct = accounting.snapshot();
  return acct.lifetimeSessionCostUsd + acct.lifetimeSubagentCostUsd;
}

/**
 * Emit a one-line `console.warn` at the 80% threshold. Both budget gates use it
 * when the surface configures no `warnBudget` of its own.
 *
 * @param runningCostUsd  Cumulative spend at the moment of the crossing.
 * @param maxBudgetUsd    The configured hard ceiling in USD.
 */
export function defaultWarnBudget(runningCostUsd: number, maxBudgetUsd: number): void {
  const pct = Math.round((runningCostUsd / maxBudgetUsd) * 100);
  console.warn(
    `[budget] Approaching spend ceiling: $${runningCostUsd.toFixed(4)} of $${maxBudgetUsd.toFixed(4)} used (${pct}%). Session will abort at 100%.`,
  );
}

/**
 * Assemble the budget-related subset of `TransformDeps`. Returns `{}` when
 * `config.maxBudgetUsd` is not set (no budget enforcement).
 *
 * @param config      Active session config.
 * @param accounting  The session's accumulator: live spend and sent notices.
 * @param signal      The session's abort signal. The controller is never
 *                    replaced, so once it has aborted (a subagent breached the
 *                    ceiling first, or the session is ending for another
 *                    reason) the 100% notification is not sent.
 */
export function buildBudgetTransformDeps(
  config: AgentConfig,
  accounting: AccountingAccumulator,
  signal: AbortSignal,
): Pick<
  TransformDeps,
  'getLifetimeCostUsd' | 'budgetNotices' | 'warnBudget' | 'notifyBudgetAbort'
> {
  if (config.maxBudgetUsd === undefined) return {};
  const notify = config.notifyBudgetAbort;
  return {
    // Tree budget (#3442): read when the turn completes, not when it starts,
    // so subagents that completed during the turn are included.
    getLifetimeCostUsd: () => lifetimeBudgetCost(accounting),
    budgetNotices: accounting.budgetNotices,
    // #2194: a surface-supplied callback (e.g. the Telegram push) wins over
    // the console default.
    warnBudget: config.warnBudget ?? defaultWarnBudget,
    ...(notify !== undefined
      ? {
          notifyBudgetAbort: (running: number, max: number) =>
            signal.aborted ? undefined : notify(running, max),
        }
      : {}),
  };
}
