import type { SchedulerOptions, TelemetryTrigger } from './scheduler.js';
import type { ScheduledTask } from './triggers.js';

/**
 * Merge per-task model/maxBudgetUsd overrides onto the daemon-wide sessionConfig.
 * `resolveUnattendedLimits` in `spawnDaemonSession` honours explicit config fields,
 * so the task value wins over the env-var default when present.
 */
export function buildSpawnOptions(
  options: SchedulerOptions,
  task: ScheduledTask,
  trigger: TelemetryTrigger,
): SchedulerOptions & { trigger: TelemetryTrigger; taskCwd?: string } {
  const hasTaskOverrides = task.model !== undefined || task.maxBudgetUsd !== undefined;
  return {
    ...options,
    trigger,
    ...(task.cwd !== undefined ? { taskCwd: task.cwd } : {}),
    sessionConfig: hasTaskOverrides
      ? {
        ...options.sessionConfig,
        ...(task.model !== undefined ? { model: task.model } : {}),
        ...(task.maxBudgetUsd !== undefined ? { maxBudgetUsd: task.maxBudgetUsd } : {}),
      }
      : options.sessionConfig,
  };
}
