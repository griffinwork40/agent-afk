/**
 * Unified background-item type for background subagent jobs and supervised
 * shell processes (`bash run_in_background`).
 *
 * - `BackgroundJob` from BackgroundAgentRegistry (subagent-detach, agent tool mode:'background')
 * - `ProcessJobSnapshot` from ProcessJobRegistry (`proc-N` shell jobs)
 *
 * Consumers like the unified status bar and /tasks slash command iterate
 * BackgroundItem[] so they don't need to know which facility produced each row.
 *
 * @module cli/background/types
 */

import type { BackgroundJob } from '../../agent/background-registry.js';
import type { ProcessJobSnapshot } from '../../agent/shell-jobs/process-jobs.js';

export type BackgroundItem =
  | { kind: 'subagent'; job: BackgroundJob }
  | { kind: 'process'; job: ProcessJobSnapshot };

/** Stable identifier for a BackgroundItem. */
export function itemId(item: BackgroundItem): string {
  return item.kind === 'subagent' ? item.job.jobId : item.job.id;
}

/** Start timestamp (ms epoch). Use for recency sort. */
export function itemStartedAt(item: BackgroundItem): number {
  return item.job.startedAt;
}

/** True when the item is still running (terminal kinds return false). */
export function itemIsRunning(item: BackgroundItem): boolean {
  return item.job.status === 'running';
}
