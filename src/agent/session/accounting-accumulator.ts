/**
 * Accounting accumulator for per-session cost, token, and terminal-cause
 * state, extracted from {@link AgentSession}.
 *
 * Owns the 10 private fields that track cumulative spend, per-turn and
 * per-subagent token rollups, and boolean terminal-cause flags. `AgentSession`
 * holds a single `private readonly accounting = new AccountingAccumulator()`
 * instance and delegates all reads and writes through the named methods here —
 * no back-reference to `AgentSession` is held.
 *
 * @module agent/session/accounting-accumulator
 */

import type { ClosureSignals } from './closure-emitter.js';
import type { ResponseMetadata } from '../types.js';
import { billingFromUsageRecord } from '../usage.billing.js';
import { BillingRollup, optionalBilling, type BillingRollupSnapshot } from './billing-rollup.js';

/** Mutable token counter tuple used for both session and subagent rollups. */
interface TokenCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/** Read-only snapshot of the accumulator's current state. */
export interface AccountingSnapshot {
  sessionRunningCostUsd: number;
  /**
   * Part of `sessionRunningCostUsd` served from subscription overage (#4883),
   * with the flagged-response count. Absent when no turn of this cycle was
   * measured (no `anthropic-ratelimit-unified-*` headers seen).
   */
  sessionOverage?: { costUsd: number; requests: number };
  sessionRunningTokens: Readonly<TokenCounters>;
  subagentCompletedCount: number;
  subagentRunningTokens: Readonly<TokenCounters>;
  subagentRunningCostUsd: number;
  /**
   * Cumulative root-session cost across ALL lifecycle cycles (never reset by
   * `reset()`). Used by the monetary budget gates so `/clear` does not
   * re-zero the session's contribution to `maxBudgetUsd` (#3882 cause 4).
   */
  lifetimeSessionCostUsd: number;
  /**
   * Cumulative subagent cost across ALL lifecycle cycles (never reset by
   * `reset()`). Paired with `lifetimeSessionCostUsd` for cross-cycle budget
   * enforcement (#3882 cause 4).
   */
  lifetimeSubagentCostUsd: number;
  /** Billing-normalized root-session rollup (#3878); undefined when none reported. */
  sessionBilling?: BillingRollupSnapshot;
  /**
   * Billing-normalized subagent rollup, split by provider (#3878). Covers
   * EVERY child that accrued billing — succeeded, failed, and cancelled —
   * unlike the success-only legacy `subagent*` counters above.
   */
  subagentBilling?: BillingRollupSnapshot;
}

/** Budget notices already produced for this session; see `budget-gate.ts`. */
export interface BudgetNotices {
  /** The 80% warning has been sent and traced. */
  warned: boolean;
  /** The 100% `stop` event has been traced and the notification attempted. */
  stopped: boolean;
}

function zeroCounters(): TokenCounters {
  return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
}

export class AccountingAccumulator {
  /** Cumulative USD cost across all turns this session. Mirrored from
   *  per-turn `metadata.totalCostUsd` so the trace writer's
   *  `session_sealed` payload can report the final figure without
   *  reaching into `TransformDeps`. */
  private sessionRunningCostUsd = 0;
  /** Overage rollup for this cycle (#4883); undefined until a measured turn. */
  private sessionOverage: { costUsd: number; requests: number } | undefined;
  /** Cumulative token counters across all turns. Mirrored from each
   *  turn's `metadata.usage` so the `closure` event can report the final
   *  tuple. Per-counter optionality on the schema lets us emit a partial
   *  tuple when a provider doesn't report cache breakdowns. */
  private sessionRunningTokens: TokenCounters = zeroCounters();
  /** Last `stopReason` the provider reported on a `turn.completed` event.
   *  Threaded into the `closure` trace payload so a reader can see what
   *  the model said about the end of the final turn (e.g. `end_turn`,
   *  `tool_use_loop_capped`, `max_tokens`). Undefined when no turn
   *  completed in this session. */
  private lastStopReason: string | undefined;
  /**
   * Terminal-cause flags set at their origin sites so `deriveClosureReason`
   * reports the specific reason instead of a generic abort. Reset by `reset()`.
   */
  private maxTurnsHit = false;
  private hookBlocked = false;
  /**
   * True when the provider emitted a terminal `error` event (an HTTP / auth /
   * stream failure) as the session's last turn outcome. Set at the two
   * error-observation sites — `pullInitialization` (init-phase error) and
   * `sendMessageStreamInternal` (per-turn error) — and cleared by a subsequent
   * completed turn so it reflects the FINAL turn's result, not any error
   * earlier in the session. Read by `deriveClosureReason` (→ `abort`) and
   * `deriveSealStatus` (→ `failed`) so a provider failure on an otherwise-clean
   * `close()` is not sealed as a silent `succeeded` / `model_end_turn`. Reset
   * by `reset()`.
   */
  private sawProviderError = false;
  /**
   * Wall-clock timestamp captured at construction — used to compute the
   * `session_init_done` phase duration and the `session_init_start` emit.
   */
  readonly sessionStartedAt: number = Date.now();
  /** Number of subagent forks that reached `succeeded` status. */
  private subagentCompletedCount = 0;
  /** Cumulative token counters rolled up from completed subagents. */
  private subagentRunningTokens: TokenCounters = zeroCounters();
  /** Cumulative USD cost rolled up from completed subagents. */
  private subagentRunningCostUsd = 0;
  /**
   * Lifetime root-session cost across ALL `/clear` cycles. NOT zeroed by
   * `reset()`. Used by the monetary budget gates so a REPL `/clear` does not
   * re-zero the session's own spend against `maxBudgetUsd` (#3882 cause 4).
   */
  private lifetimeSessionCostUsd = 0;
  /**
   * Lifetime subagent cost across ALL `/clear` cycles. NOT zeroed by
   * `reset()`. Paired with `lifetimeSessionCostUsd` for cross-cycle budget
   * enforcement (#3882 cause 4).
   */
  private lifetimeSubagentCostUsd = 0;
  /**
   * Shared by both budget gates so each notice is produced once per session.
   * NOT zeroed by `reset()`: the lifetime spend it describes is not either.
   */
  readonly budgetNotices: BudgetNotices = { warned: false, stopped: false };
  /** Billing rollups (#3878) — summed per round, split by provider. */
  private readonly sessionBilling = new BillingRollup();
  private readonly subagentBilling = new BillingRollup();

  /**
   * Reset all mutable accounting state for a new SDK lifecycle cycle
   * (i.e. after `/clear`). `sessionStartedAt` is intentionally NOT reset —
   * it anchors the phase-duration computation from construction, not from
   * the most recent cycle.
   */
  reset(): void {
    this.sessionRunningCostUsd = 0;
    this.sessionOverage = undefined;
    this.sessionRunningTokens = zeroCounters();
    this.lastStopReason = undefined;
    this.maxTurnsHit = false;
    this.hookBlocked = false;
    this.sawProviderError = false;
    this.subagentCompletedCount = 0;
    this.subagentRunningTokens = zeroCounters();
    this.subagentRunningCostUsd = 0;
    // lifetimeSessionCostUsd, lifetimeSubagentCostUsd and budgetNotices are intentionally NOT
    // reset here — they accumulate across cycles for cross-cycle budget enforcement.
    this.sessionBilling.reset();
    this.subagentBilling.reset();
  }

  /**
   * Mirror per-turn cost/token metadata into the session-wide accumulators.
   * Called by `buildTransformDeps().setLastResponseMetadata` on every completed
   * turn.
   *
   * Contract: numeric guards match the original inline logic — non-finite or
   * missing values are silently skipped so a provider quirk never NaN-poisons
   * the running total.
   */
  recordTurnMetadata(m: ResponseMetadata): void {
    if (typeof m.totalCostUsd === 'number' && Number.isFinite(m.totalCostUsd) && m.totalCostUsd > 0) {
      this.sessionRunningCostUsd += m.totalCostUsd;
      this.lifetimeSessionCostUsd += m.totalCostUsd;
    }
    this.recordOverage(m);
    const usage = m.usage;
    if (usage && typeof usage === 'object') {
      const u = usage as Record<string, unknown>;
      const addCounter = (key: string, target: keyof TokenCounters): void => {
        const v = u[key];
        if (typeof v === 'number' && Number.isFinite(v)) {
          this.sessionRunningTokens[target] += v;
        }
      };
      addCounter('input_tokens', 'input');
      addCounter('output_tokens', 'output');
      addCounter('cache_read_input_tokens', 'cacheRead');
      addCounter('cache_creation_input_tokens', 'cacheCreation');
      this.sessionBilling.add(billingFromUsageRecord(u));
    }
    if (typeof m.stopReason === 'string') {
      this.lastStopReason = m.stopReason;
    }
  }

  /**
   * Fold a turn's overage fields (#4883) into the cycle rollup. Presence is
   * the contract: a turn without the fields was not measured and leaves the
   * rollup untouched; a measured turn creates it even at 0.
   */
  private recordOverage(m: ResponseMetadata): void {
    const cost = m.overageCostUsd;
    const requests = m.overageRequests;
    const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (!ok(cost) || !ok(requests)) return;
    const prev = this.sessionOverage ?? { costUsd: 0, requests: 0 };
    this.sessionOverage = { costUsd: prev.costUsd + cost, requests: prev.requests + requests };
  }

  /** Set when a SessionStart hook throws {@link HookBlockedError}. */
  markHookBlocked(): void {
    this.hookBlocked = true;
  }

  /**
   * Set when `assertCanSend` detects that `config.maxTurns` has been reached.
   * Read by `deriveClosureReason` so the closure is labelled
   * `max_turns_exceeded` rather than a generic abort.
   */
  markMaxTurnsHit(): void {
    this.maxTurnsHit = true;
  }

  /**
   * Set on a terminal provider error (init-phase or per-turn). Flips the
   * eventual clean close from `succeeded / model_end_turn` to
   * `failed / abort`. See field-level comment for the FINAL-turn-only semantics.
   */
  markProviderError(): void {
    this.sawProviderError = true;
  }

  /**
   * Clear the provider-error flag after a successful turn so the seal status
   * reflects the FINAL turn's outcome, not any earlier error in the session.
   */
  clearProviderError(): void {
    this.sawProviderError = false;
  }

  /**
   * Accumulate token and cost data from a completed subagent into the
   * session-level rollup included in `session_sealed`.
   *
   * Called by the `SubagentManager` (or any caller constructing a
   * `SubagentHandle`) after each fork reaches `succeeded` status.
   * Thread-safe for sequential single-session use (no concurrent mutation).
   *
   * Contract: a report tagged `usage.outcome` (`'failed'` | `'cancelled'`,
   * sent by `subagent/handle.billing.ts` for a child that ended without
   * succeeding) is BILLING-ONLY: it adds `usage.billing` to the subagent
   * billing rollup and touches nothing else, so the legacy counters
   * (`subagentCompletedCount`, `subagentRunningTokens`,
   * `subagentRunningCostUsd`) keep their success-only semantics.
   *
   * @param usage   - Token breakdown from {@link SubagentTrace.usage}.
   * @param costUsd - Optional USD cost for this subagent (from
   *                  {@link SubagentSucceededPayload.totalCostUsd}).
   */
  recordSubagentCompletion(
    usage?: import('../subagent/result.js').SubagentTrace['usage'],
    costUsd?: number,
  ): void {
    if (usage?.outcome !== undefined) {
      this.subagentBilling.add(usage.billing);
      // #3882 cause 1: failed/cancelled children also contribute their USD cost
      // to `subagentRunningCostUsd` so `session_sealed.subagentCostUsd` reflects
      // total spend across ALL terminal outcomes, not just succeeded ones.
      if (typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd > 0) {
        this.subagentRunningCostUsd += costUsd;
        this.lifetimeSubagentCostUsd += costUsd;
      }
      return;
    }
    this.subagentCompletedCount++;

    if (usage) {
      const add = (v: number | undefined, key: keyof TokenCounters): void => {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          this.subagentRunningTokens[key] += v;
        }
      };
      add(usage.inputTokens, 'input');
      add(usage.outputTokens, 'output');
      add(usage.cacheReadTokens, 'cacheRead');
      add(usage.cacheCreationTokens, 'cacheCreation');
      this.subagentBilling.add(usage.billing);
    }

    if (typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd > 0) {
      this.subagentRunningCostUsd += costUsd;
      this.lifetimeSubagentCostUsd += costUsd;
    }
  }

  /**
   * Snapshot the terminal-cause signals the closure emitters read.
   *
   * `signal` and `dispatchReason` originate in `AgentSession` and are passed
   * in as arguments rather than stored here — the accumulator owns the boolean
   * flags but not the abort controller or the dispatch-reason string.
   */
  closureSignals(signal: AbortSignal, dispatchReason: string): ClosureSignals {
    return {
      dispatchReason,
      signal,
      maxTurnsHit: this.maxTurnsHit,
      hookBlocked: this.hookBlocked,
      lastStopReason: this.lastStopReason,
      sawProviderError: this.sawProviderError,
    };
  }

  /**
   * Return a read-only snapshot of all accumulated state for use in
   * `dispatchSessionEndOnce` (feeds `emitClosureEvent` and `sealTraceWriter`).
   */
  snapshot(): AccountingSnapshot {
    return {
      sessionRunningCostUsd: this.sessionRunningCostUsd,
      ...(this.sessionOverage !== undefined ? { sessionOverage: { ...this.sessionOverage } } : {}),
      sessionRunningTokens: { ...this.sessionRunningTokens },
      subagentCompletedCount: this.subagentCompletedCount,
      subagentRunningTokens: { ...this.subagentRunningTokens },
      subagentRunningCostUsd: this.subagentRunningCostUsd,
      lifetimeSessionCostUsd: this.lifetimeSessionCostUsd,
      lifetimeSubagentCostUsd: this.lifetimeSubagentCostUsd,
      ...optionalBilling('sessionBilling', this.sessionBilling.snapshot()),
      ...optionalBilling('subagentBilling', this.subagentBilling.snapshot()),
    };
  }
}
