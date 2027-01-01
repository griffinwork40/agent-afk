/**
 * Shared progress-banner line composition for the two overlay render paths:
 * the OverlayComposer `progress-banner` slot (stream-renderer-lifecycle.ts,
 * the production TTY path) and `setComposedOverlay`'s direct-compositor
 * fallback (stream-renderer-orchestrator.ts, tests / non-composer callers).
 *
 * Both paths must produce the same banner for the same state, so the logic
 * lives here once. The one intended difference is `stopping`: the composer
 * slot passes the live ESC soft-stop flag (and so may synthesize a
 * `stopping…` row on a turn with no progress event), while the direct path
 * passes `undefined` and never renders the stopping state.
 *
 * @module cli/_lib/progress-banner-lines
 */

import type { ProgressEvent } from '../../agent/types.js';
import type { ThinkingLane } from '../commands/interactive/thinking-lane.js';
import { deriveProgressActivity, formatProgressBanner } from '../commands/interactive/progress-banner.js';
import {
  childBannerEvent,
  countRunningChildren,
  deriveChildBanner,
  type ChildActivityTracker,
} from './child-activity-select.js';
import type { SourceState } from './stream-renderer-source.js';

/** Reserved task id for the synthetic soft-stop banner row. */
export const SOFT_STOP_TASK_ID = '__soft_stop__';

export interface ProgressBannerCtx {
  thinkingLane: Pick<ThinkingLane, 'peekPhase'>;
  lastProgressByTask: ReadonlyMap<string, ProgressEvent>;
  sources?: ReadonlyMap<string, SourceState>;
  childActivity?: ChildActivityTracker;
  /** Live Ctrl+B hint (foreground resolver); `undefined` hides it. */
  getBackgroundHint?: () => string | undefined;
}

export interface ProgressBannerLines {
  lines: string[];
  /** Fan-out badge count, reused by callers that append further banner rows. */
  runningCount: number;
  /** Ctrl+B hint read once for this render, reused by follow-on rows. */
  bgHint: string | undefined;
}

/**
 * Compose the progress banner rows: one per tracked task, then (when
 * `stopping`) a synthetic soft-stop row if nothing else rendered, then a
 * child-carrier row for a live child with no parent progress row.
 */
export function composeProgressBannerLines(
  ctx: ProgressBannerCtx,
  stopping: boolean | undefined,
): ProgressBannerLines {
  const lines: string[] = [];
  // Grounded activity: the model's in-flight thinking clause (current
  // uncommitted phase only — peekPhase clears at each seal boundary, so a
  // stale clause never outlives the phase that produced it). Falls back to
  // the event's own tool-derived summary inside formatProgressBanner.
  // The clause is empty for the whole of a foreground subagent dispatch (the
  // phase is sealed at the agent tool_use_detail boundary), so name the
  // busiest child instead of letting the line go blank.
  const modelActivity = deriveProgressActivity(ctx.thinkingLane.peekPhase());
  // Stats are re-scoped with the clause: lastProgressByTask is parent-scoped and
  // frozen for the duration of the dispatch, so the parent's counters beside a
  // live child clause would contradict it. See deriveChildBanner.
  const childBanner = modelActivity ? undefined : deriveChildBanner(ctx);
  const activity = modelActivity ?? childBanner?.activity;
  // Parallel fan-out indicator: "N running" on the stats tail (0 when no
  // source map, so single-stream sessions show no badge).
  const runningCount = countRunningChildren(ctx.sources);
  const bgHint = ctx.getBackgroundHint?.();
  for (const progress of ctx.lastProgressByTask.values()) {
    const event = childBanner
      ? { ...progress, ...childBanner.stats, lastToolName: undefined }
      : progress;
    lines.push(...formatProgressBanner(event, undefined, activity, stopping, runningCount, bgHint));
  }
  // ESC soft-stop must give visible feedback even on a text-only turn that
  // never emitted a `progress` event. Ordering constraint: runs BEFORE the
  // child fallback so a stopping turn surfaces `stopping…` rather than a
  // child clause.
  if (stopping && lines.length === 0) {
    lines.push(
      ...formatProgressBanner(
        { taskId: SOFT_STOP_TASK_ID, description: 'Turn', totalTokens: 0, toolUses: 0, durationMs: 0 },
        undefined,
        undefined,
        true,
        runningCount,
        bgHint,
      ),
    );
  }
  // A live child with no parent progress row to carry it — see childBannerEvent
  // for why lastProgressByTask is empty for a first-round foreground dispatch.
  if (childBanner && lines.length === 0) {
    lines.push(
      ...formatProgressBanner(childBannerEvent(childBanner.stats), undefined, activity, stopping, runningCount, bgHint),
    );
  }
  return { lines, runningCount, bgHint };
}
