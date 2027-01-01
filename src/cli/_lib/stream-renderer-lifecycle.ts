/**
 * StreamRenderer lifecycle: arm(), overlay composition, and stall detection.
 *
 * Extracted from stream-renderer.ts to keep the core class under 350 lines.
 * Contains the OverlayComposer construction (CRITICAL: preserves the 5-slot
 * registration order exactly) and the stalled-entry checker.
 *
 * @module cli/_lib/stream-renderer-lifecycle
 */

import type { TerminalCompositor } from '../terminal-compositor.js';
import { ResizeBus } from '../terminal-size.js';
import { OverlayComposer } from './overlay-composer.js';
import { createStageTracker } from '../commands/interactive/loop-stage.js';
import { formatDuration } from '../format-utils.js';
import { formatThinkingParagraph } from '../commands/interactive/thinking-paragraph.js';
import { deriveProgressActivity, formatProgressBanner } from '../commands/interactive/progress-banner.js';
import { interruptPeek } from '../render/interrupt-peek.js';
import { getTerminalWidth } from '../terminal-size.js';
import { contentMargin } from '../render/measure.js';
import { isDebugEnabled } from '../../utils/debug.js';
import { syntheticResult, type SourceState } from './stream-renderer-source.js';
import {
  childBannerEvent,
  countRunningChildren,
  deriveChildBanner,
  type ChildActivityTracker,
} from './child-activity-select.js';
import type { ToolLane } from '../commands/interactive/tool-lane.js';
import type { ThinkingLane } from '../commands/interactive/thinking-lane.js';
import type { StreamingMarkdownRenderer } from '../markdown-stream.js';
import type { Writer } from '../slash/types.js';
import type { ProgressEvent } from '../../agent/types.js';
import { checkTtfbAnnotation, type TtfbTickCtx } from './stream-renderer-ttfb.js';

const PAUSE_THRESHOLD_MS = 30_000;
export const WAITING_LABEL_PREFIX = ' · waiting ';
/**
 * Label for a parent whose own stream is silent only because it is blocked on
 * live child agents — distinct from {@link WAITING_LABEL_PREFIX} so a parent
 * awaiting children never reads as a hang.
 */
export const AWAITING_LABEL_PREFIX = ' · awaiting ';
const K = 375;
/**
 * Grace period before showing the summary-mode thinking indicator. Matches
 * {@link TTFB_GRACE_MS} so both "waiting for first byte" and "waiting for
 * thinking to finish" use the same 2 s threshold.
 *
 * Exported for test files only — not part of the public API surface.
 */
export const THINKING_GRACE_MS = 2_000;

/**
 * Context for lifecycle methods — encapsulates the pieces needed to arm the
 * compositor and set up overlay slots. Extends {@link TtfbTickCtx} so the
 * TTFB elapsed-timer fields (ttfbStartedAt, ttfbDone, lastTtfbAnnotation) are
 * defined in one place (stream-renderer-ttfb.ts) and reused here without
 * duplication.
 */
export interface LifecycleContext extends TtfbTickCtx {
  compositor: TerminalCompositor | null;
  overlayComposer: OverlayComposer | null;
  stageTracker: ReturnType<typeof createStageTracker>;
  thinkingLane: ThinkingLane;
  toolLane: ToolLane;
  streamingMarkdownRef: { current: StreamingMarkdownRenderer | null };
  lastProgressByTask: Map<string, ProgressEvent>;
  thinkingMode: 'off' | 'summary' | 'live' | 'digest';
  out: Writer;
  sources: Map<string, SourceState>;
  pauseTickInterval: ReturnType<typeof setInterval> | null;
  resizeUnsub: (() => void) | null;
  /**
   * 1 Hz change-detection string for the summary-mode thinking elapsed
   * counter, mirroring {@link TtfbTickCtx.lastTtfbAnnotation}. Set to ''
   * when not actively thinking; `thinking:${secs}` during the live window.
   */
  lastThinkingAnnotation: string;
}

/**
 * Construct and register the OverlayComposer with the five overlay slot types
 * in z-order. The slots read live state at flush time.
 *
 * CRITICAL PRESERVATION: The slot order (thinking-live, markdown-pending,
 * tool-lane, progress-banner, interrupt) must remain exactly as written here —
 * this is the corruption fix.
 *
 * Note: the `'stage-rail'` slot has been removed from the overlay. The stage
 * rail is now rendered as a reserved footer row via `LoopStageBar` (same
 * DECSTBM extra-row mechanism as `BackgroundStatusBar`), not as part of the
 * live overlay frame. The `stageTracker` field is kept in the context type for
 * the `LifecycleContext` interface but is no longer consumed here.
 *
 * Summary-mode thinking: the `'thinking-live'` slot is intentionally empty
 * when `thinkingMode === 'summary'`. A lightweight `◦ thinking · Xs` banner
 * is shown instead via the `'progress-banner'` slot (see the summary-mode
 * branch inside that slot's render function).
 */
export function registerOverlaySlots(
  overlayComposer: OverlayComposer,
  ctx: Readonly<Pick<LifecycleContext, 'stageTracker' | 'thinkingMode' | 'thinkingLane' | 'streamingMarkdownRef' | 'toolLane' | 'lastProgressByTask'>> & {
    /**
     * Live source map + sticky selector for the banner's child-activity
     * fallback. Optional so existing non-TTY callers and tests register slots
     * unchanged; when absent the banner keeps its pre-change behaviour of
     * leaving the detail slot blank during a foreground subagent dispatch.
     */
    sources?: ReadonlyMap<string, SourceState>;
    childActivity?: ChildActivityTracker;
    /** Live interrupt state — true while a Ctrl+C interrupt is being processed. */
    getInterrupting: () => boolean;
    /**
     * Live soft-stop state — true once ESC has requested a soft-stop but the
     * turn has not finished tearing down. Reads the StreamRenderer's
     * `softStopping` flag (mirrors {@link getInterrupting}); drives the progress
     * banner's `stopping…` swap so ESC gives visible feedback on the next
     * repaint. See stream-renderer's `setSoftStopping`.
     */
    getSoftStopping: () => boolean;
    /**
     * Live Ctrl+B hint from the foreground resolver, re-read on every repaint
     * (`undefined` hides it — no eligible agent/Compose target is live).
     */
    getBackgroundHint?: () => string | undefined;
  },
): void {
  // Register overlay slots (thinking-live, markdown-pending, tool-lane,
  // progress-banner, interrupt). Running subagents are shown by the tool-lane
  // tree's Agent rows; the separate subagent-status stack was removed as a
  // duplicate surface. The stage-rail slot has been promoted
  // to a reserved footer row via LoopStageBar and is no longer part of the overlay.
  overlayComposer.register({
    key: 'thinking-live',
    render: () => {
      // isActive() flips false once thinking is collapsed into the
      // "thought for Xs" summary committed above. The buffer is intentionally
      // retained afterward (inlineSummary reads it for subagent Done rows), so
      // gating on hasBufferedContent() alone would keep re-painting the
      // already-collapsed thinking into the idle overlay between turns.
      if (
        (ctx.thinkingMode !== 'live' && ctx.thinkingMode !== 'digest') ||
        !ctx.thinkingLane.isActive() ||
        !ctx.thinkingLane.hasBufferedContent()
      ) {
        return '';
      }
      // peekPhase() (not peek()): render only the CURRENT uncommitted phase so
      // the preview clears once a phase is collapsed into an inline "◆ thought
      // for Xs" line in scrollback, instead of re-streaming reasoning already
      // committed above. peekPhase() === '' after a seal → formatThinkingParagraph
      // returns '' → OverlayComposer drops the empty slot (no blank gap).
      const paragraph = formatThinkingParagraph(ctx.thinkingLane.peekPhase(), {
        cols: getTerminalWidth(),
      });
      if (!paragraph) return '';
      // Content centering: the overlay path does not go through commitAbove
      // (which adds centering centrally), so prepend the margin here.
      const pad = contentMargin();
      return pad ? paragraph.split('\n').map(l => l === '' ? l : pad + l).join('\n') : paragraph;
    },
  });

  overlayComposer.register({
    key: 'markdown-pending',
    render: () => {
      const markdown = ctx.streamingMarkdownRef.current;
      if (!markdown) return '';
      return markdown.renderPending();
    },
  });

  overlayComposer.register({
    key: 'tool-lane',
    render: () => {
      if (!ctx.toolLane.hasPending()) return '';
      return ctx.toolLane.getOverlay();
    },
  });

  overlayComposer.register({
    key: 'progress-banner',
    render: () => {
      const bannerLines: string[] = [];
      const stopping = ctx.getSoftStopping();
      // Grounded activity: the model's in-flight thinking clause (current
      // uncommitted phase only — peekPhase clears at each seal boundary, so
      // a stale clause never outlives the phase that produced it). Falls
      // back to the event's tool-derived summary inside formatProgressBanner.
      // Fallback: the model's clause is empty for the whole of a foreground
      // subagent dispatch (phase sealed at the agent tool_use_detail boundary),
      // so name the busiest child instead of letting the line go blank. This is
      // the production render path — setComposedOverlay carries the same
      // fallback for the direct-compositor path used by tests/non-TTY.
      const modelActivity = deriveProgressActivity(ctx.thinkingLane.peekPhase());
      // The child banner applies only when the model's own clause is empty —
      // i.e. exactly the foreground-dispatch case, where lastProgressByTask is
      // frozen at its pre-dispatch values. See deriveChildBanner for why the
      // stats must be re-scoped along with the clause.
      const childBanner = modelActivity ? undefined : deriveChildBanner(ctx);
      const activity = modelActivity ?? childBanner?.activity;
      const runningCount = countRunningChildren(ctx.sources);
      const bgHint = ctx.getBackgroundHint?.();
      for (const progress of ctx.lastProgressByTask.values()) {
        const event = childBanner
          ? { ...progress, ...childBanner.stats, lastToolName: undefined }
          : progress;
        bannerLines.push(...formatProgressBanner(event, undefined, activity, stopping, runningCount, bgHint));
      }
      // ESC soft-stop must give visible feedback even on a text-only turn that
      // never emitted a `progress` event (lastProgressByTask empty). Synthesize
      // a minimal banner so the `stopping…` state always paints; the synthetic
      // event carries no stats, so formatProgressBanner renders just the glyph +
      // description + stopping clause.
      //
      // Ordering constraint: this branch runs BEFORE the child fallback below.
      // Both fire only when the per-task loop produced nothing, and a stopping
      // turn must surface `stopping…` rather than a child clause — so soft-stop
      // claims the empty slot first and the child branch sees a non-empty
      // bannerLines.
      if (stopping && bannerLines.length === 0) {
        bannerLines.push(
          ...formatProgressBanner(
            { taskId: '__soft_stop__', description: 'Turn', totalTokens: 0, toolUses: 0, durationMs: 0 },
            undefined,
            undefined,
            true,
            runningCount,
            bgHint,
          ),
        );
      }
      // A live child while the parent has reported no round yet: the per-task
      // loop above had nothing to iterate, so the clause and the child-scoped
      // stats would be dropped. See childBannerEvent for why lastProgressByTask
      // is empty for the whole of a FIRST-round foreground dispatch.
      if (childBanner && bannerLines.length === 0) {
        bannerLines.push(
          ...formatProgressBanner(
            childBannerEvent(childBanner.stats),
            undefined,
            activity,
            stopping,
            runningCount,
            bgHint,
          ),
        );
      }
      // Summary-mode thinking indicator: the thinking-live overlay slot is
      // intentionally empty in summary mode (only live/digest render the
      // paragraph). Show a lightweight banner when the model is actively
      // thinking and no other content is driving the banner. Uses
      // activeThinkingElapsedMs() which tracks the real thinking window
      // only — stops at markEnded(), so tool time is excluded.
      if (bannerLines.length === 0 && ctx.thinkingMode === 'summary') {
        const thinkingMs = ctx.thinkingLane.activeThinkingElapsedMs();
        if (thinkingMs !== null && thinkingMs >= THINKING_GRACE_MS) {
          bannerLines.push(
            ...formatProgressBanner(
              { taskId: '__thinking__', description: `thinking \u00b7 ${formatDuration(thinkingMs)}`, totalTokens: 0, toolUses: 0, durationMs: 0 },
              undefined,
              undefined,
              stopping,
              runningCount,
              bgHint,
            ),
          );
        }
      }
      return bannerLines.length > 0 ? bannerLines.join('\n') : '';
    },
  });

  // Interrupt affordance — bottom-most slot (nearest the prompt). Active only
  // while a Ctrl+C interrupt is being processed mid-turn; renders '' otherwise
  // so it occupies no space in the composed frame.
  overlayComposer.register({
    key: 'interrupt',
    render: () => formatInterruptAffordance(ctx.getInterrupting()),
  });
}

/**
 * Render the live "interrupting…" overlay affordance, or '' when not
 * interrupting. Extracted as a pure function so the slot's contract is unit
 * testable without constructing the full lifecycle context.
 *
 * Delegates to {@link interruptPeek} for richer formatting.
 */
export function formatInterruptAffordance(interrupting: boolean): string {
  if (!interrupting) return '';
  return interruptPeek({ status: 'interrupting' });
}

/**
 * Set up the resize subscription for the OverlayComposer.
 * Re-derives the composed overlay at the new terminal width on window resize.
 *
 * Returns an unsubscriber function.
 */
export function subscribeToResize(
  overlayComposer: OverlayComposer,
  disposed: boolean,
): () => void {
  return ResizeBus.subscribe(() => {
    if (disposed || !overlayComposer) return;
    overlayComposer.invalidate();
    // No flush here — invalidate() marks the overlay dirty so the existing
    // 80ms pause tick picks up the resize on its next cycle. An eager or
    // deferred flush() risks the double-setOverlay race fixed in c862d2b3,
    // and this module is structurally guarded as timer-free (see
    // live-progress-no-timer.test.ts).
  });
}

/**
 * Bounded stalled-entry lifecycle checker. Called every 80ms by the pause tick interval.
 *
 * Per-source state machine:
 *   - If done or errored: skip (no-op).
 *   - If elapsed > PAUSE_THRESHOLD_MS: increment stalledTicks, then update
 *     pause-annotation label (soft warning) — `· awaiting N children` (and no
 *     tick accrual) while the source has live child agents in the lane.
 *     See tickStalledSource for the update-only / no-ghost invariant.
 *   - At stalledTicks === 2K (750 × 80ms = 60s): inject synthetic timed-out
 *     result and set source.done = true.
 *
 * Also delegates to `checkTtfbAnnotation` (stream-renderer-ttfb.ts) which
 * advances the TTFB waiting-line counter once per second while no content has
 * arrived yet (same 1 Hz change-detection pattern as the stall annotation).
 *
 * Returns true if the overlay was changed and needs a flush.
 */
export function checkPauseAnnotations(ctx: LifecycleContext): boolean {
  if (ctx.disposed) return false;
  let changed = false;
  const now = Date.now();
  for (const [sourceId, source] of ctx.sources) {
    if (source.done || source.errored || !source.syntheticAgentToolUseId) continue;
    const elapsed = now - source.lastEventAt;
    if (elapsed > PAUSE_THRESHOLD_MS && tickStalledSource(ctx, sourceId, source, elapsed)) changed = true;
  }
  // Elapsed-counter invalidation: mark the tool-lane dirty whenever any
  // in-flight entry's displayed second has advanced. Silent commands (those
  // that emit no further events) never trigger a repaint otherwise, leaving
  // the elapsed counter frozen. checkElapsedDisplayNeedsUpdate() detects
  // second-boundary crossings using per-entry last-seen state, so the slot is
  // only dirtied at most once per second per in-flight entry — not on every
  // 80 ms tick. Runs unconditionally (does not gate on PAUSE_THRESHOLD_MS)
  // because the counter should tick from the moment grace expires (2 s), not
  // only once the stall detector kicks in (30 s).
  if (ctx.toolLane.checkElapsedDisplayNeedsUpdate()) {
    changed = true;
  }

  // TTFB elapsed counter: mark dirty now so it is batched with any tool-lane
  // dirty below — a single flush() per tick prevents two sequential setOverlay()
  // calls with different heights (which desync the compositor's committed-band
  // geometry and produce phantom blank rows in scrollback). Does NOT call
  // flush() itself; the block below owns the single flush. Mutates
  // ctx.lastTtfbAnnotation in place when the displayed second advances.
  checkTtfbAnnotation(ctx, now);

  // Summary-mode thinking elapsed counter: same 1 Hz pattern as TTFB. Shows
  // a `◦ thinking · Xs` banner while the model is actively thinking in summary
  // mode (where the thinking-live overlay slot is intentionally empty). Clears
  // when markEnded() fires on the first non-thinking event.
  if (checkThinkingAnnotation(ctx, now)) changed = true;

  if (ctx.isTTY && ctx.overlayComposer) {
    if (changed) ctx.overlayComposer.markDirty('tool-lane');
    // The progress banner is already marked dirty by checkTtfbAnnotation.
    // Also drain resize invalidations on quiet preparation frames. Gate on
    // isDirty() so the full compose-and-setOverlay path is skipped entirely
    // on ticks where neither the tool lane nor any other slot changed.
    // Rationale: setOverlay() triggers a terminal write + compositor geometry
    // recalculation on every call; skipping it on clean ticks avoids one full
    // escape-sequence write per tick and prevents the double-setOverlay desync
    // that produces phantom blank rows in scrollback (see c862d2b3).
    if (changed || ctx.overlayComposer.isDirty()) ctx.overlayComposer.flush();
  }

  return changed;
}

/** Format the `· awaiting N child(ren)` annotation. */
function awaitingAnnotation(liveChildren: number): string {
  return `${AWAITING_LABEL_PREFIX}${liveChildren} ${liveChildren === 1 ? 'child' : 'children'}`;
}

/**
 * Advance one stalled source by one tick (elapsed > PAUSE_THRESHOLD_MS).
 * Returns true when the lane changed.
 *
 * Invariants:
 *  - Annotation is UPDATE-ONLY (`annotateIfPresent`). An absent lane entry
 *    means this agent's block was already committed — usually absorbed into
 *    an ancestor's flushSource block — and re-creating it would leave a ghost
 *    root that later commits below the parent's Done row.
 *  - A parent with live child agents in the lane is not hung: it is labelled
 *    `· awaiting N children`, its stall counter is held at 0, and the hard
 *    cutoff never fires for it. The cutoff clock restarts only once every
 *    child has settled and the parent itself stays silent for 2K ticks.
 */
function tickStalledSource(
  ctx: LifecycleContext,
  sourceId: string,
  source: SourceState,
  elapsed: number,
): boolean {
  const syntheticId = source.syntheticAgentToolUseId;
  if (!syntheticId) return false;
  const liveChildren = ctx.toolLane.countLiveChildAgents(syntheticId);
  if (liveChildren === 0) source.stalledTicks += 1;
  else source.stalledTicks = 0;
  // Use >= not === — if the counter ever overshoots 2K (e.g. from a
  // future refactor that increments in more than one place), the cutoff
  // must still fire. Strict equality would silently never trigger.
  if (source.stalledTicks >= K * 2) {
    // Hard cutoff at 2K ticks (60s): auto-settle with synthetic timed-out result.
    if (isDebugEnabled()) {
      process.stderr.write(
        `[stream-renderer] auto_settle_timeout ${JSON.stringify({ sourceId, elapsedMs: elapsed, syntheticAgentToolUseId: syntheticId })}\n`,
      );
    }
    // Invariant: isError MUST be true. This row is a renderer-side give-up,
    // not a result. Nothing here touches the sub-agent's AbortController —
    // it may still be running, and often is: a forge qualify sub-agent has
    // been observed auto-settling here at ~90s and then failing for real
    // ~18 minutes later. Passing false makes doneGlyph() paint a green
    // success check on a row whose own label reads "[no-result — timed
    // out]", so a 20-minute failure renders as a 90-second success. The
    // glyph must agree with the label. If a real result arrives later,
    // finalizeSubagent overwrites this row, so a transient error mark
    // self-heals; a false success does not.
    const present = ctx.toolLane.hasEntry(syntheticId);
    if (present) ctx.toolLane.addResult(syntheticId, syntheticResult('[no-result — timed out]', true));
    source.done = true;
    return present;
  }
  // Soft warning (any stalled tick < 2K): keep annotation fresh.
  const annotation = liveChildren > 0
    ? awaitingAnnotation(liveChildren)
    : WAITING_LABEL_PREFIX + formatDuration(elapsed);
  if (source.pauseAnnotation === annotation) return false;
  // Record the annotation even when the row is gone so the heartbeat path's
  // `pauseAnnotation !== undefined` reset of stalledTicks still fires.
  source.pauseAnnotation = annotation;
  const label = source.agentType ?? sourceId;
  return ctx.toolLane.annotateIfPresent(syntheticId, 'Agent', `(${label})${annotation}`);
}

/**
 * Drive the summary-mode thinking elapsed overlay update. Called on every 80ms
 * tick from {@link checkPauseAnnotations}; marks the progress-banner dirty at
 * most once per second (1 Hz change detection on the annotation string, same
 * pattern as {@link checkTtfbAnnotation}).
 *
 * Active when thinkingMode is NOT 'live' or 'digest' (those modes show the
 * full thinking paragraph in the thinking-live overlay slot) and the
 * ThinkingLane reports active thinking via {@link ThinkingLane.activeThinkingElapsedMs}.
 * Clears when thinking ends (markEnded fires on the first non-thinking event).
 */
export function checkThinkingAnnotation(ctx: LifecycleContext, now: number): boolean {
  if (
    ctx.disposed ||
    !ctx.isTTY ||
    !ctx.overlayComposer ||
    ctx.thinkingMode === 'live' ||
    ctx.thinkingMode === 'digest'
  ) {
    return false;
  }
  const elapsedMs = ctx.thinkingLane.activeThinkingElapsedMs(now);

  // Thinking ended or below grace — clear any stale annotation.
  if (elapsedMs === null || elapsedMs < THINKING_GRACE_MS) {
    if (ctx.lastThinkingAnnotation !== '') {
      ctx.lastThinkingAnnotation = '';
      ctx.overlayComposer.markDirty('progress-banner');
      return true;
    }
    return false;
  }

  const secs = Math.floor(elapsedMs / 1000);
  const annotation = `thinking:${secs}`;
  if (ctx.lastThinkingAnnotation === annotation) return false;

  ctx.lastThinkingAnnotation = annotation;
  ctx.overlayComposer.markDirty('progress-banner');
  return true;
}
