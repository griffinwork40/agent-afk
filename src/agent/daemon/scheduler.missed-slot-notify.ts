/**
 * Consecutive-missed-slot notification latch (#4831 part 3).
 *
 * Sends one Telegram alert when a task with `notifyOn` other than `'never'`
 * accumulates 2 or more consecutive skipped/missed slots. Subsequent slots in
 * the same streak are silent.
 *
 * ## Reset
 * `CronScheduler.runOnce` calls {@link MissedSlotNotifyLatch.clear} when
 * execution really starts: after every gate that can still skip the slot.
 * Telemetry rows never reset the streak. A run's completion row arrives after
 * any slots skipped while it was running, so it must not erase them.
 *
 * ## One alert per streak
 * The overlap alert, or a budget alert sent for this task, already tells the
 * operator about the streak, so no missed-slot alert follows it. See
 * `operatorAlreadyTold`.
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
  /** Whether the operator has already been alerted about this streak. */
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
   * Only countable skips change state. By-design skips and the rows of
   * executed runs leave the streak as it is; {@link clear} resets it.
   *
   * @param taskId         The task identifier.
   * @param status         The telemetry row's `status` field.
   * @param skipReason     The row's `skipReason`, if any.
   * @param alreadyAlerted Another alert already covers this streak, so the
   *                       missed-slot alert must stay silent until a reset.
   * @returns `true` at most once per streak: when the count has reached
   *          {@link MISSED_SLOT_STREAK_THRESHOLD} and nothing has alerted yet.
   */
  recordSlot(
    taskId: string,
    status: TelemetryRecord['status'],
    skipReason: SessionStartSkipReason | undefined,
    alreadyAlerted = false,
  ): boolean {
    if (status !== 'skipped' || !isCountableSkip(skipReason)) return false;

    const entry = this.entries.get(taskId) ?? { count: 0, alerted: false };
    this.entries.set(taskId, entry);
    entry.count += 1;
    if (alreadyAlerted) entry.alerted = true;
    if (entry.alerted || entry.count < MISSED_SLOT_STREAK_THRESHOLD) return false;
    entry.alerted = true;
    return true;
  }

  /**
   * End the streak for a task. Called when its execution starts, and when it is
   * unregistered so stale state does not carry over to a re-registered id.
   */
  clear(taskId: string): void {
    this.entries.delete(taskId);
  }

  /** Current consecutive countable-skip count for `taskId` (0 when not seen). */
  count(taskId: string): number {
    return this.entries.get(taskId)?.count ?? 0;
  }

  /** Whether the operator has been alerted about the current streak. */
  hasAlerted(taskId: string): boolean {
    return this.entries.get(taskId)?.alerted ?? false;
  }

  /** Exposed for tests: reset all per-task state. */
  _reset(): void {
    this.entries.clear();
  }
}

/**
 * True when another alert already covers the streak this row belongs to.
 *
 * - `overlap`: always. `OverlapAlertLatch` alerts on the first overlap of an
 *   episode, and a suppressed overlap row means that alert was already sent.
 *   Every row is checked because an overlap can land while a run is still in
 *   its budget gate; the reset at execution start then forgets it.
 * - `budget-over`: only when this row carries the budget alert. That latch is
 *   shared by all tasks, so a suppressed row may mean another task was named.
 */
function operatorAlreadyTold(record: TelemetryRecord): boolean {
  if (record.skipReason === 'overlap') return true;
  return record.skipReason === 'budget-over' && record.notificationDecision === undefined;
}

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
 * Advance the missed-slot streak latch for one telemetry row and
 * return the adjusted record/task/details triple that `writeRunTelemetry`
 * should receive.
 *
 * Contract: `registeredTask` must reflect the operator's original `notifyOn`
 * policy, not a synthetic override (e.g. the overlap latch temporarily sets
 * `notifyOn:'never'` on the task it passes to `writeTelemetry`; the
 * registered task is unaffected). When absent (pull tasks, unregistered
 * tasks), `task` is used as the fallback.
 *
 * The latch tracks every task; `notifyOn:'never'` gates only the alert.
 *
 * When the alert is sent:
 * - `effectiveRecord.notificationDecision` is cleared so `writeRunTelemetry`
 *   re-derives the decision from `effectiveTask.notifyOn:'always'` rather
 *   than preserving a pre-stamped suppression from the budget latch.
 * - `effectiveTask.notifyOn` is overridden to `'always'`.
 * - `effectiveDetails.responseText` is set to the missed-slot alert message,
 *   replacing the undelivered text of a suppressed budget alert.
 */
export function applyMissedSlotStreak(input: MissedSlotStreakInput): MissedSlotStreakOutput {
  const { record, task, registeredTask, details, latch } = input;
  const policyTask = registeredTask ?? task;
  const thresholdReached = latch.recordSlot(
    record.taskId, record.status, record.skipReason, operatorAlreadyTold(record),
  );

  if (!thresholdReached || policyTask === undefined || policyTask.notifyOn === 'never') {
    return { effectiveRecord: record, effectiveTask: task, effectiveDetails: details };
  }

  const effectiveDetails: TaskCompletionDetails = {
    ...details,
    responseText: formatMissedSlotAlertMessage(
      record.taskId,
      policyTask.name,
      latch.count(record.taskId),
      record.skipReason,
      policyTask.cronExpression,
    ),
  };
  // Clear a pre-stamped notificationDecision (budget latch suppression)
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
