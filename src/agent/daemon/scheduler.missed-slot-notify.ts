/**
 * Consecutive-missed-slot notification latch (#4831 part 3).
 *
 * Sends one Telegram alert when a task with `notifyOn` other than `'never'`
 * accumulates 2 or more consecutive skipped/missed slots. Subsequent slots in
 * the same streak are silent; the latch resets the moment any run actually
 * starts (a non-skipped telemetry row).
 *
 * ## Counts as a streak slot
 * - `'missed'`     — slot fired while daemon was not running (backfilled on start)
 * - `'overlap'`    — previous run still in-flight when the next tick fires
 * - `'budget-over'` — subscription budget gate blocked the tick
 * - `'disabled'`   — task was unregistered between cron callback queue and runOnce
 *
 * ## Does NOT count (by-design skips)
 * - `'not-yet'`              — runAt one-shot has not been reached; expected polling noise
 * - `'expired'`              — task has passed its expiresAt deadline; task is auto-disabled
 * - `'malformed'`            — stored runAt/expiresAt is invalid; operator must fix schedules.json
 * - `'cooldown'`             — sessionstart cooldown gate; normal rate-limiting
 * - `'telemetry-unwritable'` — telemetry file is not writable; separate alert already sent
 *
 * ## Restart behaviour
 * The latch is process-local. A daemon restart resets the in-process count to
 * zero. If `backfillRegisteredTasks` writes ≥2 `missed` rows on startup for a
 * task, those are fed through `recordSlot` before the startup notification
 * callback fires, so a startup backfill of many missed slots yields exactly one
 * message per task (never a flood).
 *
 * @module agent/daemon/scheduler.missed-slot-notify
 */

import type { SessionStartSkipReason } from './gates.js';
import type { TelemetryRecord, TaskCompletionDetails } from './scheduler.js';
import type { ScheduledTask } from './triggers.js';

/** Minimum consecutive countable skips before the first alert is issued. */
export const MISSED_SLOT_STREAK_THRESHOLD = 2;

/**
 * Skip reasons that represent unexpected/actionable missed work and therefore
 * count toward the consecutive-miss streak.
 */
const COUNTABLE_SKIP_REASONS = new Set<SessionStartSkipReason>([
  'missed',
  'overlap',
  'budget-over',
  'disabled',
]);

/**
 * Returns `true` when this `skipReason` should count toward the consecutive
 * missed-slot streak. By-design skips (`not-yet`, `expired`, `malformed`,
 * `cooldown`, `telemetry-unwritable`) return `false`.
 */
export function isCountableSkip(skipReason: SessionStartSkipReason | undefined): boolean {
  if (skipReason === undefined) return false;
  return COUNTABLE_SKIP_REASONS.has(skipReason);
}

/** Per-task latch state. */
interface LatchEntry {
  /** Consecutive countable-skip count since the last real run start. */
  count: number;
  /** Whether the threshold alert has already been sent for this streak episode. */
  alerted: boolean;
}

/**
 * Process-local latch that tracks consecutive missed/skipped slots per task
 * and fires once per streak episode when the count reaches
 * {@link MISSED_SLOT_STREAK_THRESHOLD}.
 *
 * Invariant: daemon-process state only. A daemon restart resets all counts.
 * That means a restart re-alerts once after ≥2 more countable skips — the
 * intended trade: never silent after a restart, never a flood.
 *
 * Per-task key: each `taskId` is tracked independently so concurrent episodes
 * for different tasks do not interfere.
 */
export class MissedSlotNotifyLatch {
  private readonly entries = new Map<string, LatchEntry>();

  /**
   * Record one telemetry row for `taskId`.
   *
   * - If `status` is `'skipped'` with a countable `skipReason`, increment the
   *   per-task count. When the count first reaches
   *   {@link MISSED_SLOT_STREAK_THRESHOLD}, return `true` (caller should send
   *   the alert). Subsequent slots in the same episode return `false`.
   * - If `status` is anything else (a run actually started), reset the count
   *   and the alerted flag for this task. Returns `false`.
   *
   * @param taskId     The task identifier.
   * @param status     The telemetry row's `status` field.
   * @param skipReason The row's `skipReason`, if any.
   * @returns `true` exactly once per streak episode, when the threshold is
   *          first reached and the alert has not yet been sent.
   */
  recordSlot(
    taskId: string,
    status: 'success' | 'error' | 'skipped' | 'blocked',
    skipReason: SessionStartSkipReason | undefined,
  ): boolean {
    if (status !== 'skipped') {
      // Any real run start resets the streak.
      this.entries.delete(taskId);
      return false;
    }

    if (!isCountableSkip(skipReason)) {
      // By-design skip: preserve the existing streak but do not advance it.
      return false;
    }

    const entry = this.entries.get(taskId) ?? { count: 0, alerted: false };
    entry.count += 1;

    if (!entry.alerted && entry.count >= MISSED_SLOT_STREAK_THRESHOLD) {
      entry.alerted = true;
      this.entries.set(taskId, entry);
      return true;
    }

    this.entries.set(taskId, entry);
    return false;
  }

  /**
   * Reset the latch for a specific task. Useful when the task is unregistered
   * so stale state does not carry over if the same task id is re-registered.
   */
  clear(taskId: string): void {
    this.entries.delete(taskId);
  }

  /** Current consecutive countable-skip count for `taskId` (0 when not seen). */
  count(taskId: string): number {
    return this.entries.get(taskId)?.count ?? 0;
  }

  /** Whether the threshold alert has been sent for the current streak episode. */
  hasAlerted(taskId: string): boolean {
    return this.entries.get(taskId)?.alerted ?? false;
  }

  /** Exposed for tests: reset all per-task state. */
  _reset(): void {
    this.entries.clear();
  }
}

/**
 * Plain-text Telegram notice for the first time a task's consecutive
 * missed/skipped slot count reaches {@link MISSED_SLOT_STREAK_THRESHOLD}.
 * No markup — safe in every Telegram parse mode.
 *
 * @param taskId      The task identifier.
 * @param taskName    The human-readable task name, if any.
 * @param count       The current consecutive-skip count.
 * @param skipReason  The skip reason of the triggering row.
 * @param cron        The cron expression, if any, for context.
 */
/** Inputs for {@link applyMissedSlotStreak}. */
export interface MissedSlotStreakInput {
  record: TelemetryRecord;
  /** The caller-supplied task (may carry notifyOn overrides from overlap/budget latches). */
  task: ScheduledTask | undefined;
  /** The original registered task for this taskId, used to read the operator's policy. */
  registeredTask: ScheduledTask | undefined;
  details: TaskCompletionDetails | undefined;
  latch: MissedSlotNotifyLatch;
}

/** Outputs produced by {@link applyMissedSlotStreak}. */
export interface MissedSlotStreakOutput {
  effectiveRecord: TelemetryRecord;
  effectiveTask: ScheduledTask | undefined;
  effectiveDetails: TaskCompletionDetails | undefined;
}

/**
 * Advance or reset the missed-slot streak latch for one telemetry row and
 * return the adjusted record/task/details triple that `writeRunTelemetry`
 * should receive.
 *
 * Contract: `registeredTask` must reflect the operator's original `notifyOn`
 * policy, not a synthetic override (e.g. the overlap latch temporarily sets
 * `notifyOn:'never'` on the task it passes to `writeTelemetry`; the
 * registered task is unaffected). When absent (pull tasks, unregistered
 * tasks), `task` is used as the fallback.
 *
 * When the latch fires:
 * - `effectiveRecord.notificationDecision` is cleared so `writeRunTelemetry`
 *   re-derives the decision from `effectiveTask.notifyOn:'always'` rather
 *   than preserving a pre-stamped suppression from the overlap/budget latch.
 * - `effectiveTask.notifyOn` is overridden to `'always'`.
 * - `effectiveDetails.responseText` is set to the missed-slot alert message
 *   (unless the caller already supplied one, in which case it is preserved).
 */
export function applyMissedSlotStreak(input: MissedSlotStreakInput): MissedSlotStreakOutput {
  const { record, task, registeredTask, details, latch } = input;
  const policyTask = registeredTask ?? task;
  const shouldAlert = policyTask !== undefined && policyTask.notifyOn !== 'never'
    && latch.recordSlot(record.taskId, record.status, record.skipReason);

  if (!shouldAlert) {
    return { effectiveRecord: record, effectiveTask: task, effectiveDetails: details };
  }

  const effectiveDetails: TaskCompletionDetails = {
    ...details,
    responseText: details?.responseText ?? formatMissedSlotAlertMessage(
      record.taskId,
      policyTask?.name,
      latch.count(record.taskId),
      record.skipReason,
      policyTask?.cronExpression,
    ),
  };
  // Clear a pre-stamped notificationDecision (overlap/budget latch suppression)
  // so writeRunTelemetry re-derives the decision from effectiveTask.notifyOn:'always'.
  const effectiveRecord = record.notificationDecision !== undefined
    ? { ...record, notificationDecision: undefined }
    : record;
  // Keep caller-supplied overrides (e.g. notifyChat) but force notifyOn:'always'.
  const effectiveTask = task !== undefined
    ? { ...task, notifyOn: 'always' as const }
    : ({ notifyOn: 'always' as const } as ScheduledTask);

  return { effectiveRecord, effectiveTask, effectiveDetails };
}

export function formatMissedSlotAlertMessage(
  taskId: string,
  taskName: string | undefined,
  count: number,
  skipReason: SessionStartSkipReason | undefined,
  cron: string | undefined,
): string {
  const label = taskName !== undefined ? `"${taskName}" (${taskId})` : `"${taskId}"`;
  const cronNote = cron !== undefined ? ` (cron: ${cron})` : '';
  const reasonNote = skipReason !== undefined ? ` Most recent skip reason: ${skipReason}.` : '';
  return (
    `[daemon] Task ${label}${cronNote} has missed ${count} consecutive scheduled slots.\n` +
    `${reasonNote}\n`.trimStart() +
    `Further consecutive skips for this task are recorded in telemetry without additional alerts ` +
    `until a run actually starts.`
  );
}
