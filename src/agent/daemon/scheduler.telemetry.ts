import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { errorMessage } from '../../utils/errors.js';
import { FailureStreakTracker, applyStreakLogic, isFailureStatus } from './scheduler.failure-streak.js';
import { dispatchCompletion, notificationDecision, type CompletionCallback } from './scheduler.notification.js';
import { applyMissedSlotStreak, type MissedSlotNotifyLatch } from './scheduler.missed-slot-notify.js';
import type { TelemetryRecord, TaskCompletionDetails } from './scheduler.js';
import type { ScheduledTask } from './triggers.js';

/**
 * Stamp the durable run before starting delivery; pull queue ids never retain streak state.
 * The callback still fires if the append fails. Exactly-once is not guaranteed
 * across a crash between append and delivery; missing settlement means unknown.
 */
export function writeRunTelemetry(
  path: string,
  tracker: FailureStreakTracker,
  callback: CompletionCallback | undefined,
  record: TelemetryRecord,
  task?: ScheduledTask,
  details?: TaskCompletionDetails,
): void {
  const run: TelemetryRecord = {
    ...record,
    runId: randomUUID(),
    ...(details?.doneUnverified === true ? { doneUnverified: true } : {}),
  };
  // executePullTick supplies a fresh queue id and propagates trigger:'pull'
  // through runOnce and executeAgentTask, including skipped/error run records.
  const recurring = record.trigger !== 'pull';
  if (recurring) tracker.hydrate(record.taskId, path);
  const { persistedRecord, effectiveTask, effectiveDetails } = recurring
    ? applyStreakLogic(tracker, task, run, details, callback !== undefined)
    : {
      persistedRecord: {
        ...run,
        // Preserve a pre-stamped notificationDecision (e.g. alert-latch suppression)
        // rather than overwriting it with a decision derived from task.notifyOn.
        notificationDecision: run.notificationDecision ?? notificationDecision(
          run, task, callback !== undefined, isFailureStatus(run.status) ? 'failure' : 'completion',
        ),
      },
      effectiveTask: task,
      effectiveDetails: details,
    };
  try {
    appendFileSync(path, `${JSON.stringify(persistedRecord)}\n`, 'utf8');
  } catch (err) {
    console.error(`[daemon] telemetry write failed: ${errorMessage(err)}`);
  }
  dispatchCompletion(persistedRecord, callback, effectiveTask, effectiveDetails, path);
}

/**
 * Apply missed-slot streak accounting then persist and dispatch one telemetry
 * row. Called from `CronScheduler.writeTelemetry` to keep `scheduler.ts` under
 * the 350-code-line ceiling.
 *
 * Contract: `registeredTask` must be the task as stored in the scheduler
 * registry (unmodified notifyOn), not any synthetic override the caller built
 * for the overlap/budget latch. `task` is the caller-supplied value and may
 * carry overrides; `registeredTask` is used only to read the operator's policy.
 */
export function writeSchedulerTelemetry(
  path: string,
  tracker: FailureStreakTracker,
  missedSlotLatch: MissedSlotNotifyLatch,
  callback: CompletionCallback | undefined,
  record: TelemetryRecord,
  task: ScheduledTask | undefined,
  registeredTask: ScheduledTask | undefined,
  details: TaskCompletionDetails | undefined,
): void {
  const { effectiveRecord, effectiveTask, effectiveDetails } = applyMissedSlotStreak({
    record, task, registeredTask, details, latch: missedSlotLatch,
  });
  writeRunTelemetry(path, tracker, callback, effectiveRecord, effectiveTask, effectiveDetails);
}
