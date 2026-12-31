/**
 * Renders automatic-compaction notices for the orchestrator source: a live
 * label while it runs, one titled rule in the transcript when it replaced
 * history.
 *
 * @module cli/_lib/stream-renderer-compaction
 */

import {
  compactionNoticeSegments,
  isReportableCompactionOutcome,
  type CompactionNotice,
} from '../../agent/compaction-notice.js';
import { compactionRule } from '../render/compaction-rule.js';
import { COMPACTION_TASK_ID, CompactionProgress } from './compaction-label.js';
import { setComposedOverlay, type OrchestratorCtx } from './stream-renderer-orchestrator.js';

/**
 * Remove the label and repaint. No-op when it is not showing. Leaves the
 * spinner alone, so the caller decides what follows.
 */
export function clearCompactionLabel(ctx: OrchestratorCtx): void {
  if (ctx.lastProgressByTask.delete(COMPACTION_TASK_ID) && ctx.isTTY) setComposedOverlay(ctx);
}

// Invariant: the label and the spinner row are never on screen together. Both
// are a "still waiting" line with its own elapsed clock, and showing two was
// already fixed once as a bug (#1444). So the spinner stops before the label
// appears and starts again only after it is gone. Restarting it also restarts
// its clock, which therefore counts the wait for the model alone.
function showCompactionLabel(startedAt: number, ctx: OrchestratorCtx): void {
  ctx.compositor?.setSpinner({ enabled: false });
  ctx.lastProgressByTask.set(COMPACTION_TASK_ID, new CompactionProgress(startedAt));
  setComposedOverlay(ctx);
}

/**
 * Handle one compaction notice. Returns false when the caller should print
 * `event.text` as an ordinary notice line: a failure (nothing was replaced, so
 * no rule), and every reportable outcome where there is no live overlay.
 */
export function handleCompactionNotice(notice: CompactionNotice, ctx: OrchestratorCtx): boolean {
  const compositor = ctx.isTTY ? ctx.compositor : null;
  if (notice.phase === 'started') {
    if (compositor) showCompactionLabel(notice.startedAt, ctx);
    return true;
  }
  clearCompactionLabel(ctx);
  const reportable = isReportableCompactionOutcome(notice);
  const drawRule = reportable && notice.outcome !== 'failed' && compositor !== null;
  if (drawRule) {
    ctx.streamingMarkdown.current?.commitPending();
    compositor.commitAbove(compactionRule(compactionNoticeSegments(notice)));
    compositor.commitAbove(''); // the block's one trailing blank (docs/tui-rhythm.md)
  }
  compositor?.setSpinner({ enabled: ctx.reducedMotion !== true, rotateVerbEveryMs: 3500 });
  return drawRule || !reportable;
}
