/**
 * The live `compacting earlier turns · 4s` label for the progress-banner slot.
 *
 * Contract: the label is one entry in the renderer's `lastProgressByTask` map
 * and carries its own clock, so there is no second piece of state to forget.
 * Whatever empties the map (turn end, a real progress event, dispose) removes
 * the label. This module schedules nothing: the clock advances on the
 * renderer's existing 80ms tick.
 *
 * @module cli/_lib/compaction-label
 */

import type { ProgressEvent } from '../../agent/types.js';
import { formatDuration } from '../format-utils.js';
import type { OverlayComposer } from './overlay-composer.js';

/** Reserved map key; model-minted task ids are UUIDs, so it cannot collide. */
export const COMPACTION_TASK_ID = '__compaction__';

/** `compacting earlier turns`, then `compacting earlier turns · 4s` from one second on. */
export function formatCompactionActivity(elapsedMs: number): string {
  const label = 'compacting earlier turns';
  if (!(elapsedMs >= 1000)) return label;
  // Whole elapsed seconds: formatDuration rounds, which would show 2s at 1.5s.
  return `${label} · ${formatDuration(Math.floor(elapsedMs / 1000) * 1000)}`;
}

/** A progress entry whose description is the label as last painted. */
export class CompactionProgress implements ProgressEvent {
  readonly taskId = COMPACTION_TASK_ID;
  readonly totalTokens = 0;
  readonly toolUses = 0;
  readonly durationMs = 0;
  description: string;

  constructor(private readonly startedAt: number) {
    this.description = formatCompactionActivity(Date.now() - startedAt);
  }

  /** Move the clock to `now`; true when the visible text changed. */
  advance(now: number): boolean {
    const next = formatCompactionActivity(now - this.startedAt);
    if (next === this.description) return false;
    this.description = next;
    return true;
  }
}

/**
 * Per-tick clock update. Only marks the slot dirty, at most once per second:
 * the tick issues the single flush for everything that changed.
 */
export function tickCompactionLabel(
  ctx: { lastProgressByTask: ReadonlyMap<string, ProgressEvent>; overlayComposer: OverlayComposer | null },
  now: number,
): void {
  const entry = ctx.lastProgressByTask.get(COMPACTION_TASK_ID);
  if (entry instanceof CompactionProgress && entry.advance(now)) {
    ctx.overlayComposer?.markDirty('progress-banner');
  }
}
