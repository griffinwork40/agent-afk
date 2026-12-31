/**
 * Default `warnBudget` callback for {@link TurnStreamRunner.buildTransformDeps}.
 *
 * Fires once per session loop when the running cost first crosses 80% of the
 * configured `maxBudgetUsd` ceiling. Extracted into this sibling module so
 * `turn-stream-runner.ts` stays within the 350-code-line ceiling.
 *
 * The implementation is intentionally thin: emit a `console.warn` so the
 * notice appears in daemon logs and Telegram's stderr capture. Callers that
 * need a richer notification (e.g. a Telegram push) should wire a custom
 * `warnBudget` on `TransformDeps` instead of relying on this default.
 *
 * @module agent/session/turn-stream-runner.budget-warn
 */

/**
 * Fraction of `maxBudgetUsd` at which the 80% budget warning fires.
 * Shared between `stream-consumer.turn-handlers.ts` (enforcement gate) and
 * any caller that needs to reason about the threshold numerically.
 */
export const BUDGET_WARN_THRESHOLD = 0.8;

/**
 * Emit a one-line `console.warn` when the running cost first crosses the 80%
 * warning threshold. Used as the default `warnBudget` callback wired by
 * `buildTransformDeps` when `config.maxBudgetUsd` is set.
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
