/**
 * Budget-warning helpers for {@link TurnStreamRunner.buildTransformDeps}.
 *
 * Extracted into this sibling module so `turn-stream-runner.ts` stays within
 * the 350-code-line ceiling.
 *
 * Exports:
 *   - `defaultWarnBudget` — thin console.warn fallback for the 80% threshold.
 *   - `notifyBudgetAbortOnce` — the single guarded 100% notification, shared by
 *     the per-turn gate and the subagent gate in `agent-session.executors.ts`.
 *   - `buildBudgetTransformDeps` — assembles all budget-related `TransformDeps`
 *     fields from the session config and the runner's dedup state, keeping the
 *     wiring logic out of the already-large `buildTransformDeps` method.
 *
 * @module agent/session/turn-stream-runner.budget-warn
 */

import type { AccountingAccumulator } from './accounting-accumulator.js';
import type { AgentConfig } from '../types.js';
import type { TransformDeps } from './stream-consumer.js';

/**
 * Cost already counted against `maxBudgetUsd`: own turns + completed subagents,
 * summed across ALL lifecycle cycles so a REPL `/clear` does not re-zero the
 * budget (#3882 cause 4).
 */
export function seededBudgetCost(accounting: AccountingAccumulator): number {
  const acct = accounting.snapshot();
  return acct.lifetimeSessionCostUsd + acct.lifetimeSubagentCostUsd;
}

/**
 * Fraction of `maxBudgetUsd` at which the 80% budget warning fires.
 * Shared between `stream-consumer.turn-handlers.ts` (enforcement gate) and
 * any caller that needs to reason about the threshold numerically.
 */
export const BUDGET_WARN_THRESHOLD = 0.8;

/**
 * Emit a one-line `console.warn` when the running cost first crosses the 80%
 * warning threshold. Used as the default `warnBudget` callback wired by
 * `buildBudgetTransformDeps` when `config.maxBudgetUsd` is set and no
 * surface-supplied callback is provided.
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
 * Send the 100% notification for a budget breach that is about to abort.
 *
 * Contract: call synchronously BEFORE aborting `signal`'s controller. Both
 * budget gates share the session's one controller, which is never replaced, so
 * "not aborted yet" means "first breach": whichever gate gets here second sees
 * an aborted signal and stays silent. Never throws, and a rejected promise from
 * an async callback is swallowed, so a bad callback cannot block the abort.
 */
export function notifyBudgetAbortOnce(
  notify: AgentConfig['notifyBudgetAbort'],
  signal: AbortSignal,
  runningCostUsd: number,
  maxBudgetUsd: number,
): void {
  if (notify === undefined || signal.aborted) return;
  try {
    // `=> void` also accepts async functions, so the result may be a promise.
    const result: unknown = notify(runningCostUsd, maxBudgetUsd);
    void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Enforcement must proceed whatever the surface callback does.
  }
}

/**
 * Assemble the budget-related subset of `TransformDeps` from the session
 * config and the runner's session-scoped dedup state. Returns `{}` when
 * `config.maxBudgetUsd` is not set (no budget enforcement).
 *
 * Extracted from `TurnStreamRunner.buildTransformDeps` so the runner stays
 * within the 350-code-line ceiling.
 *
 * @param config          Active session config (read: maxBudgetUsd,
 *                        warnBudget, notifyBudgetAbort).
 * @param seededCost      Running cost already counted before this turn
 *                        (from `seededBudgetCost(accounting)`).
 * @param warnedBudget    Session-scoped dedup flag — true once warnBudget
 *                        has fired for this session loop.
 * @param onBudgetWarned  Write-back that sets the session-scoped flag when
 *                        the warning fires on this turn.
 * @param signal          The session's abort signal, used to send only one
 *                        100% notification per breach.
 */
export function buildBudgetTransformDeps(
  config: AgentConfig,
  seededCost: number,
  warnedBudget: boolean,
  onBudgetWarned: () => void,
  signal: AbortSignal,
): Pick<
  TransformDeps,
  | '_runningCostUsd'
  | '_warnedBudget'
  | 'onBudgetWarned'
  | 'warnBudget'
  | 'notifyBudgetAbort'
> {
  if (config.maxBudgetUsd === undefined) return {};
  return {
    // Tree budget (#3442): seed from everything already spent so the ceiling
    // is cumulative across turns and shared with the subagent tree.
    _runningCostUsd: seededCost,
    // Persist the 80% warning dedup flag from session-scoped state so a
    // fresh deps object created for a new turn still sees that the warning
    // already fired. `onBudgetWarned` writes the flag back when it fires.
    _warnedBudget: warnedBudget,
    onBudgetWarned,
    // 80% budget warning (#2194): prefer a surface-supplied callback (e.g. a
    // Telegram push factory wired by session-lifecycle.ts); fall back to the
    // console.warn default so daemon logs still surface the warning.
    warnBudget: config.warnBudget ?? defaultWarnBudget,
    // 100% abort notification (#2194): surface-supplied callback fired
    // immediately before abortBudget(), at most once across this path and the
    // subagent path. Absent when no surface wires it.
    ...(config.notifyBudgetAbort !== undefined
      ? {
          notifyBudgetAbort: (running: number, max: number) =>
            notifyBudgetAbortOnce(config.notifyBudgetAbort, signal, running, max),
        }
      : {}),
  };
}
