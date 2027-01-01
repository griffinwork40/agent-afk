/**
 * Missed-slot backfill for the cron scheduler (#4831 part 2).
 *
 * When the daemon is stopped (crash, restart, manual stop), cron tasks that
 * were scheduled to fire during the outage produce no telemetry rows. Those
 * gaps show up as unexplained silences in `get_schedule_history`. This module
 * detects them on daemon startup and writes `status:'skipped', skipReason:'missed'`
 * rows so the history is complete and tools like `get_schedule_history` can
 * surface the outage instead of showing nothing.
 *
 * ## Algorithm
 * 1. Read the most recent telemetry entry for the task (via `readTelemetryHistory`).
 * 2. Walk minute-by-minute from `lastFiredMs + 1 minute` up to (but not
 *    including) `nowMs`, checking each minute boundary against the parsed
 *    cron expression in the host's LOCAL time zone. The daemon registers
 *    `cron.schedule()` without a `timezone` option, so node-cron fires in
 *    local time; matching in UTC would record slots that never fired (and
 *    miss real ones) on any non-UTC host.
 * 3. Write a `missed` row for each matching slot, capped at `MISSED_BACKFILL_CAP`
 *    (24) rows per task to bound a long outage.
 * 4. Idempotency: the last-fired lookup reads existing telemetry including any
 *    previously-written `missed` rows (they carry a `triggeredAt` timestamp at
 *    the slot time). A second backfill pass on the same task therefore finds
 *    the most-recent `missed` row as the last recorded entry and skips slots
 *    already covered. `missed` rows are intentionally NOT excluded from the
 *    last-fired scan (unlike `skipped` rows in the cooldown gate) so the
 *    idempotency invariant holds.
 *
 * ## Scope
 * Only cron tasks with a `cronExpression` are eligible. `runAt` one-shots,
 * `sessionstart`-only triggers, and `pull` tasks are not backfilled.
 *
 * @module agent/daemon/scheduler.missed-slots
 */

import * as nodeCron from 'node-cron';
import { redactInlineSecrets } from '../session/prompt-dump.js';
import { readTelemetryHistory } from './telemetry-reader.js';
import type { TelemetryRecord } from './scheduler.js';
import type { ScheduledTask } from './triggers.js';
export { MissedSlotNotifyLatch } from './scheduler.missed-slot-notify.js';

/**
 * Maximum `missed` rows written per task per backfill pass. Caps the
 * telemetry flood from a long outage (e.g. 7-day gap on a minutely task
 * would produce 10 080 rows without this guard).
 */
export const MISSED_BACKFILL_CAP = 24;

/**
 * Parsed cron field arrays returned by `node-cron`'s `parse()`. All five
 * fields are fully-expanded integer arrays (node-cron resolves ranges,
 * step expressions, and wildcards at parse time).
 */
interface ParsedCron {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
}

/**
 * Returns `true` when the instant `d`, read in the host's LOCAL time zone,
 * matches the fully-expanded `parsed` cron field arrays.
 *
 * Invariant: local getters, not UTC. `CronScheduler.register()` calls
 * `cron.schedule()` with no `timezone` option, so node-cron evaluates the
 * expression against local wall-clock time; this matcher must agree or the
 * backfill disagrees with what the live scheduler would have fired.
 *
 * node-cron uses 1-indexed months (January = 1) and 0-indexed weekdays
 * (Sunday = 0), which aligns with `Date.prototype.getMonth() + 1` and
 * `Date.prototype.getDay()`.
 */
function matchesCron(parsed: ParsedCron, d: Date): boolean {
  return (
    parsed.minute.includes(d.getMinutes()) &&
    parsed.hour.includes(d.getHours()) &&
    parsed.dayOfMonth.includes(d.getDate()) &&
    parsed.month.includes(d.getMonth() + 1) &&
    parsed.dayOfWeek.includes(d.getDay())
  );
}

/**
 * Enumerate cron slots (as ms timestamps) that fell between `afterMs`
 * (exclusive) and `beforeMs` (exclusive), up to `cap` entries.
 *
 * The walk starts at the first whole minute strictly after `afterMs` and
 * stops at the first whole minute at-or-after `beforeMs`. Each minute is
 * matched in local time (see {@link matchesCron}).
 *
 * @param expr     5-field cron expression (node-cron format).
 * @param afterMs  Lower bound, exclusive (last-fired timestamp or 0).
 * @param beforeMs Upper bound, exclusive (current wall-clock time).
 * @param cap      Maximum slots to return.
 * @returns        Sorted ascending ms timestamps of matching slots.
 */
export function enumerateMissedSlots(
  expr: string,
  afterMs: number,
  beforeMs: number,
  cap: number,
): number[] {
  // Guard: nothing to enumerate for a zero or negative window.
  if (beforeMs <= afterMs) return [];

  // Guard: cap must be a positive integer.
  const effectiveCap = Math.max(1, Math.floor(cap));

  let parsed: ParsedCron;
  try {
    parsed = nodeCron.parse(expr) as unknown as ParsedCron;
  } catch {
    // Unparseable expression — cannot enumerate slots. The malformed-gate in
    // scheduler.runat-gate.ts handles truly malformed tasks; here we just
    // bail gracefully so backfill never crashes the startup path.
    return [];
  }

  const slots: number[] = [];
  // First full minute strictly after afterMs.
  let t = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  while (t < beforeMs && slots.length < effectiveCap) {
    if (matchesCron(parsed, new Date(t))) {
      slots.push(t);
    }
    t += 60_000;
  }
  return slots;
}

/**
 * Build a `status:'skipped', skipReason:'missed'` telemetry record for a
 * cron slot that fired while the daemon was not running.
 *
 * The `triggeredAt` is set to the slot's scheduled fire time (not the
 * current wall-clock) so history readers can reconstruct the original
 * schedule. `durationMs` is `0` because the task never ran.
 */
export function makeMissedSlotRecord(
  task: ScheduledTask,
  slotMs: number,
): TelemetryRecord {
  return {
    taskId: task.taskId,
    command: redactInlineSecrets(task.command),
    trigger: 'cron',
    ...(task.cronExpression !== undefined ? { cronExpression: task.cronExpression } : {}),
    triggeredAt: new Date(slotMs).toISOString(),
    durationMs: 0,
    status: 'skipped',
    skipReason: 'missed',
    ...(task.name !== undefined ? { name: task.name } : {}),
  };
}

/**
 * Find the most recent telemetry timestamp for `taskId`, including `missed`
 * rows (unlike the cooldown gate, which excludes skips). Returns `null` when
 * no prior record exists.
 *
 * We include `missed` rows so a second backfill pass (e.g. two rapid daemon
 * restarts during the same outage window) advances the high-water mark past
 * slots already covered and does not write duplicate rows.
 */
async function readLastRecordedSlot(
  taskId: string,
  telemetryPath: string,
): Promise<number | null> {
  // Fetch enough history to cover the cap: if a previous pass already wrote
  // MISSED_BACKFILL_CAP rows, the most-recent entry is row #MISSED_BACKFILL_CAP.
  const records = await readTelemetryHistory(telemetryPath, {
    taskId,
    limit: MISSED_BACKFILL_CAP + 10,
  });
  // Walk backwards (most recent first — readTelemetryHistory returns oldest-first).
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i] as { triggeredAt?: string } | null;
    if (!rec || typeof rec.triggeredAt !== 'string') continue;
    const ms = Date.parse(rec.triggeredAt);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

/** A minimal view of a registry entry needed by {@link backfillRegisteredTasks}. */
export interface BackfillTaskEntry {
  task: ScheduledTask;
}

/** Parameters for {@link backfillMissedSlots}. */
export interface BackfillOptions {
  /** The task to backfill. Must have a `cronExpression`. */
  task: ScheduledTask;
  /** Current wall-clock time (ms). Slots up to but not including this instant are considered. */
  nowMs: number;
  /** Absolute path to the JSONL telemetry file. */
  telemetryPath: string;
  /**
   * Write callback: persists one record and fires the completion callback.
   * Matches the signature used by `CronScheduler.writeTelemetry`.
   */
  writeTelemetry: (record: TelemetryRecord) => void;
  /** Cap on rows written per task. Defaults to {@link MISSED_BACKFILL_CAP}. */
  cap?: number;
}

/**
 * Detect and backfill missed cron slots for a single task.
 *
 * Called on daemon startup for each registered cron task. Reads the most
 * recent telemetry entry, enumerates any cron slots that fell between that
 * entry and `nowMs`, and writes a `missed` row for each (up to `cap`).
 *
 * No-op when:
 * - The task has no `cronExpression` (runAt one-shots, sessionstart-only tasks).
 * - `node-cron` cannot parse the expression.
 * - There are no prior telemetry entries (first-ever run; nothing to compare against).
 * - The gap between `lastRecordedMs` and `nowMs` contains no matching slots.
 *
 * Returns the number of `missed` rows written.
 */
export async function backfillMissedSlots(options: BackfillOptions): Promise<number> {
  const { task, nowMs, telemetryPath, writeTelemetry, cap = MISSED_BACKFILL_CAP } = options;

  // Only cron tasks with a cronExpression are eligible.
  if (!task.cronExpression) return 0;
  if (task.trigger === 'sessionstart' || task.trigger === 'pull') return 0;

  const lastMs = await readLastRecordedSlot(task.taskId, telemetryPath);

  // No prior record: nothing to compare against. The daemon has never run
  // this task, so there is no outage window to backfill.
  if (lastMs === null) return 0;

  const slots = enumerateMissedSlots(task.cronExpression, lastMs, nowMs, cap);
  for (const slotMs of slots) {
    writeTelemetry(makeMissedSlotRecord(task, slotMs));
  }
  return slots.length;
}

/** Parameters for {@link backfillRegisteredTasks}. */
export interface BackfillRegisteredOptions {
  /** Iterable of registry entries to scan. Typically `scheduler.registry.values()`. */
  entries: Iterable<BackfillTaskEntry>;
  /** Current wall-clock time (ms). */
  nowMs: number;
  /** Absolute path to the JSONL telemetry file. */
  telemetryPath: string;
  /**
   * Write callback per task. Receives `(record, task)` so the scheduler's
   * `writeTelemetry` private method can be forwarded by the class method.
   */
  writeTelemetry: (record: TelemetryRecord, task: ScheduledTask) => void;
}

/**
 * Backfill missed slots for all eligible tasks in a scheduler registry.
 *
 * Extracted from `CronScheduler.backfillOnStart()` so the loop logic lives in
 * this module (keeping `scheduler.ts` under the 350-line ceiling) while the
 * class method remains a thin one-line delegation.
 *
 * Returns a map of `taskId → rows written` (entries with 0 rows are omitted).
 */
export async function backfillRegisteredTasks(
  options: BackfillRegisteredOptions,
): Promise<Map<string, number>> {
  const { entries, nowMs, telemetryPath, writeTelemetry } = options;
  const result = new Map<string, number>();
  for (const { task } of entries) {
    const written = await backfillMissedSlots({
      task,
      nowMs,
      telemetryPath,
      writeTelemetry: (record) => writeTelemetry(record, task),
    });
    if (written > 0) result.set(task.taskId, written);
  }
  return result;
}
