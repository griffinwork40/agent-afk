/**
 * Committed-band lifecycle — `commitAbove` (the above-frame / scrollback commit
 * pipeline), band clear/reset, resize ghost-erase, and band repositioning —
 * extracted from terminal-compositor.ts. Follows the free-functions-on-host
 * pattern used by the sibling paste/autocomplete/render modules: the
 * TerminalCompositor owns all band state; these functions read and MUTATE the
 * narrow {@link CommittedBandHost} slice it passes as `self`. No behavior
 * change — bodies are byte-for-byte moves with `this.` rewritten to `self.`
 * and the intra-cluster `clearCommittedBand` call made a direct module call.
 *
 * The band fields stay on the class (not lifted into a sub-object) because the
 * resize / scrollback test suite reaches into them directly; this module only
 * borrows them through the host interface.
 */

import { CommitWriteTx } from './terminal-compositor.commit-write-tx.js';
import { resetArchivedReveal } from './terminal-compositor.archived-reveal.js';
import { retainedArchivedPrefix } from './terminal-compositor.band-archived-prefix.js';
import type { LogUpdateFn, CompositorScrollRegionGuard, BandRowMeta, FramePlacementMode } from './terminal-compositor.types.js';
import type { BandReflowCache } from './terminal-compositor.band-reflow.js';
import {
  reflowCommittedBandToWidth,
} from './terminal-compositor.band-reflow.js';
import { boundLineToTerminal } from './render/bounded-line.js';
import { contentBand } from './render/measure.js';
import { bannerScrollSequence, writeWithScrollGuard } from './terminal-compositor.commit-guard.js';
import { decomposeCommitText } from './terminal-compositor.commit-text.js';
import { snapshotCommitGeometry } from './terminal-compositor.commit-geometry.js';
import { routeCommit } from './terminal-compositor.commit-route.js';
import { commitPhase1Teardown } from './terminal-compositor.commit-phase1.js';
import { commitPhase3Hold, commitPhase3HoldStore } from './terminal-compositor.commit-phase3-hold.js';
import { commitPhase3Band } from './terminal-compositor.commit-phase3-band.js';
import { postCommitPlacementMode, phase2PendingContentRows } from './terminal-compositor.content-hug.js';

/**
 * Narrowest TerminalCompositor state slice the committed-band functions touch.
 * The band-tracking fields, commit-state flags, and `pendingResizeErase` are
 * mutated in place; `scrollRegion`/`stdout` are read-only collaborators; and
 * `repaint`/`debugLog` are class methods the functions call back into.
 */
export interface CommittedBandHost {
  /** Re-render the live frame (Phase 2 of commitAbove). */
  repaint(): void;
  /** Structured debug tracer (no-op unless compositor debugging is enabled). */
  debugLog(stage: string, extra?: Record<string, unknown>): void;
  /** The full contiguous on-screen committed run adjacent to the frame top. */
  committedBand: string[];
  /** Per-physical-row logical provenance, index-aligned 1:1 with committedBand (#540). */
  committedBandMeta: BandRowMeta[];
  committedBandTopRow: number;
  committedBandBottomRow: number;
  /** Real unpadded frame top from the last repaint's measure() — see the field
   *  doc on the class. Routing (prevTopRow) trusts this over logUpdate.topRow. */
  lastMeasuredFrameTop: number;
  /** How many of committedBand's rows (its bottom suffix) are painted on screen. */
  committedBandPaintedRows: number;
  /** Leading band rows already in scrollback (terminal-compositor.band-archived-prefix.ts). */
  committedBandArchivedPrefix: number;
  /** Memoization for reflowCommittedBandToWidth — see the field doc on the class. */
  bandReflowCache: BandReflowCache | null;
  /** Re-entrancy guard: suppresses a repaint during the clear→write window. */
  committing: boolean;
  /** Suppresses the shrink re-pin (repositionCommittedBand) for a commit. */
  commitInFlight: boolean;
  /** Whether any commit has happened this arm cycle (guards growthDeficit). */
  hasCommitted: boolean;
  /** Frame placement regime — flipped to 'bottom-pinned' (or 'content-hug'
   *  when {@link contentHug}) on first commit. */
  placementMode: FramePlacementMode;
  /** Opt-in content-hug placement (TerminalCompositorOptions.contentHug). */
  readonly contentHug: boolean;
  /** content-hug: post-commit band length while a commit is in flight. */
  pendingContentRows: number | null;
  /** Real frame bottom of the last repaint (content-hug commit geometry). */
  lastMeasuredFrameBottom: number;
  /** Stale-guard for endTurnFlush: true when committed-band state has changed
   *  since the last flush. Cleared by clearCommittedBand(); mirrors bandGeometryStale. */
  lifecycleStateDirty: boolean;
  /** Pre-resize on-screen footprint to physically erase on the next repaint. */
  pendingResizeErase: { top: number; bottom: number } | null;
  /**
   * F2: true from the SIGWINCH-immediate handler until the next debounced
   * repaint re-establishes real frame geometry. See the field doc on the
   * class (terminal-compositor.ts) for the full failure mode this guards.
   */
  bandGeometryStale: boolean;
  /** SIGWINCH-only staleness flag — see field doc on TerminalCompositor (#3212). */
  resizeGeometryStale: boolean;
  /** Pre-arm content ceiling — committed text never lands above this row. */
  anchorRow: number | undefined;
  /** Whether the compositor currently holds raw mode + the keypress listener. */
  armed: boolean;
  /**
   * True while suspendInput() is in effect. commitAbove() queues to
   * `suspendCommitQueue` instead of writing stdout; the band has already been
   * forgotten (model zeroed without erasing) so there is no frame to
   * reference for geometry. resumeInput() drains the queue through the normal
   * commit path once the frame is re-established.
   */
  readonly suspended: boolean;
  /**
   * Queue of commitAbove text arguments deferred while suspended.
   * Drained by resumeInput() (replayed via normal commit path) and by
   * disarm() / teardown when the compositor is torn down while still suspended.
   * Contract: ONLY commitAbove appends; resumeInput and disarm drain.
   */
  suspendCommitQueue: string[];
  /** The single log-update region tracker; null when not armed. */
  logUpdate: LogUpdateFn | null;
  /** DECSTBM scroll-region guard; absent when no status line is active. */
  readonly scrollRegion?: CompositorScrollRegionGuard;
  readonly stdout: NodeJS.WriteStream;
}

/**
 * Pre-commit banner sync: on the FIRST commit of an arm cycle that has a
 * visible banner (anchorRow > 1), synchronise placement mode and geometry
 * BEFORE the geometry snapshot so Phase 1/2/3 see a consistent frame position.
 *
 * Contract (non-hug): scroll the banner into scrollback and reset anchorRow
 * to 1, then repaint at absoluteBottom. The geometry snapshot then sees
 * anchorRow=1 and a bottom-pinned frame, so fitsAboveFrame is true and all
 * three commit phases flow normally with no gap between banner and content.
 *
 * History: PR #1823 fixed the same gap by scrolling the banner in
 * interactive.ts BEFORE arming — but that hid the banner during the idle
 * state (the user never saw the welcome art). This moves the scroll to the
 * exact moment it is needed: the first commit, when the compositor
 * transitions to bottom-pinned anyway. This is a re-introduction of the
 * "pre-commit regime sync" pattern that existed before unconditional
 * bottom-pinning (see the History comment in commit-geometry.ts).
 * cursor-follow brought the need back.
 *
 * Contract (content-hug, issue #2229): the banner stays visible — the first
 * reply flows directly under it, just like a shell. The banner scrolls off
 * only once content + frame fill the viewport (the legacy-deficit path in
 * preserveRowsBeforeFrameRender handles it). anchorRow is intentionally
 * preserved; the committed region is therefore [anchorRow, ∞), which keeps
 * banner rows [1, anchorRow-1] intact. The mode flip is needed because
 * contentHugSlack reads placementMode: while it is 'cursor-follow', it
 * returns 0 and the geometry snapshot routes the first commit to band-hold
 * (zero above-frame room, frame already at anchorFloor). Flipping to
 * 'content-hug' and calling repaint() updates lastMeasuredFrameBottom so
 * contentHugSlack correctly reports the room below the banner.
 *
 * Precondition: called only from commitAbove, after its
 * `if (!self.armed || !self.logUpdate) return;` guard, which is what makes
 * the `logUpdate!` / `anchorRow!` assertions below safe.
 */
function preCommitBannerSync(self: CommittedBandHost, rows: number): void {
  if (self.contentHug) {
    self.placementMode = 'content-hug';
    self.hasCommitted = true;
    self.lifecycleStateDirty = true;
    self.repaint();
  } else {
    const extraRows = self.scrollRegion?.getExtraRows() ?? 0;
    // Guard the clear→write window with both flags, mirroring the main commit
    // path (commitAbove's committing/commitInFlight assignment). Without these
    // guards a re-entrant repaint() that fires during logUpdate.clear() (e.g.
    // a SIGWINCH flushed mid-stack) could trigger repositionCommittedBand
    // (commitInFlight) or a second frame paint on top of the just-cleared
    // region (committing). try/finally guarantees both are reset even if
    // logUpdate.clear() or stdout.write() throws. repaint() is called OUTSIDE
    // the try/finally so committing and commitInFlight are both false when the
    // banner repaint fires — the compositor must accept re-entrant events from
    // that repaint normally.
    self.commitInFlight = true;
    self.committing = true;
    try {
      self.logUpdate!.clear(extraRows);
      const bannerRows = Math.min(self.anchorRow! - 1, rows - 1);
      writeWithScrollGuard(self, () => {
        self.stdout.write(bannerScrollSequence(rows, bannerRows, extraRows));
      });
    } finally {
      self.committing = false;
      self.commitInFlight = false;
    }
    self.anchorRow = 1;
    self.placementMode = postCommitPlacementMode(self);
    self.hasCommitted = true;
    self.lifecycleStateDirty = true;
    self.repaint();
  }
}

// The transaction encloses every phase, including banner sync and disarmed
// scroll guards. Suspended commits only queue text and emit no physical write.
export function commitAbove(self: CommittedBandHost, text: string): void {
  const tx = CommitWriteTx.begin(self.stdout);
  try {
    commitAboveWithinTransaction(self, text);
  } finally {
    tx.end();
  }
}

function commitAboveWithinTransaction(self: CommittedBandHost, text: string): void {
  self.debugLog('commitAbove:enter', { textLen: text.length, anchorRow: self.anchorRow ?? null, committing: self.committing, topRow: self.logUpdate?.topRow ?? null });

  // Contract (queue-and-replay, issue #2382): while suspended, repaint() is
  // suppressed and the frame does not exist. Writing to stdout at stale
  // pre-suspend coordinates or running the band-hold path would produce
  // duplicates when the owner's scroll moved band rows into native scrollback.
  // Queue the text; resumeInput() replays it through the NORMAL commit path
  // after the frame is re-established with fresh geometry. disarm() while still
  // suspended archives queued blocks to scrollback directly.
  if (self.suspended) {
    self.suspendCommitQueue.push(text);
    return;
  }

  if (!self.armed || !self.logUpdate) {
    // Disarmed: no frame, no band, no reflow — this is a raw terminal write,
    // so it is bounded here. The armed path below hard-wraps to `cols` as part
    // of its row accounting (line-count math depends on it) and must not be
    // pre-wrapped by this call.
    // Content centering (AFK_CENTER_CONTENT): the band no longer stores
    // padding (centering is a paint-time concern), so the disarmed path adds
    // it here for the raw terminal write.
    const pad = contentBand(Math.max(1, self.stdout.columns ?? 80)).margin;
    const padded = pad
      ? text.split('\n').map(l => l === '' ? l : pad + l).join('\n')
      : text;
    const bounded = boundLineToTerminal(padded, self.stdout);
    writeWithScrollGuard(self, () => {
      self.stdout.write(bounded + '\n');
    });
    return;
  }
  // Invariant: logUpdate.clear() → scrollback write → repaint() must be
  //   atomic w.r.t. re-entrant repaint(); the `committing` flag enforces self.
  //
  // log-update tracks the overlay+input region. clear() erases it and
  // returns the cursor to the top of that region. stdout.write(text+'\n')
  // then injects text into the scrollback, pushing the cursor below it.
  // repaint() re-tracks a fresh frame from the new cursor position.
  //
  // The `committing` guard suppresses any re-entrant repaint() that fires
  // synchronously during the clear→write window (e.g. a resize event flushed
  // mid-stack, or any future caller that triggers repaint via setOverlay
  // while commitAbove is in flight). Without it, a second frame would be
  // drawn on top of the just-cleared region and the spinner row would be
  // stranded in scrollback. `try/finally` guarantees the flag is reset even
  // if logUpdate.clear() or stdout.write() throws (e.g. TTY closed
  // mid-session) — otherwise the compositor would go permanently deaf to
  // repaint() for the rest of the session.
  //
  // Ordering note: logUpdate.clear() walks the cursor up to the top of
  // the previous frame, then writeWithGuard wraps ONLY the
  // scrollback-bound `stdout.write(text + '\n')`. We don't wrap the
  // clear() because (a) its erase-line ANSI doesn't interact with
  // DECSTBM scroll semantics, and (b) wrapping it would also flush the
  // status line mid-commit, producing visible flicker on every
  // commitAbove during a turn.

  // Compute line count from the text (each newline delimits a row;
  // trailing \n is the line terminator, not its own row).
  const rows = Math.max(1, self.stdout.rows ?? 24);
  const cols = Math.max(1, self.stdout.columns ?? 80);

  // Pre-commit banner sync: on the FIRST commit with a visible banner
  // (anchorRow > 1), synchronise placement mode / geometry before the
  // geometry snapshot. See preCommitBannerSync() for the full contract.
  if (!self.hasCommitted && self.anchorRow !== undefined && self.anchorRow > 1) {
    preCommitBannerSync(self, rows);
  }

  // F1 (retained-logical-source re-wrap): the prior band was hard-wrapped at
  // WHATEVER width was current when IT was committed — possibly a resize or
  // several ago. Re-wrap it to the CURRENT `cols` before any of the geometry
  // below reads `self.committedBand`/`committedBandBottomRow` (the merge
  // contiguity check, decideCommitMode's overflowRun, and Phase 3's merge all
  // read the band) — see terminal-compositor.band-reflow.ts's module doc for
  // why a stale-width row can never be trusted verbatim again. No-op (and
  // free) when nothing has resized since the band was last reflowed.
  // Content centering: reflow at the band width (`cols` when centering is off)
  // so `margin + row` fits the terminal — the same width decomposeCommitText
  // wraps the new block at.
  reflowCommittedBandToWidth(self, contentBand(cols).width);

  const t = decomposeCommitText(text, cols);
  const geo = snapshotCommitGeometry(self, t.contentLineCount, rows, cols);
  const route = routeCommit(self, t, geo);

  // Suppress the shrink re-pin for the whole commit; Phase 3 sets the band.
  // Re-armed at the top of every commitAbove, so a throw on a dying TTY (the
  // only realistic escape — Phase 3's stdout.write under writeWithGuard) that
  // skips the Phase-3 reset only suppresses a visual nicety for a session
  // that is already ending; the next commit re-arms it. No try/finally needed.
  self.commitInFlight = true;
  self.committing = true;
  // Rows Phase 1 scrolls into scrollback this commit (set inside the guard).
  // The whole screen — banner included — scrolls up by this many rows, so the
  // anchor floor must drop to match (see the decrement after the finally).
  let scrolledRows = 0;
  try {
    self.logUpdate.clear(geo.extraRows);
    scrolledRows = commitPhase1Teardown(self, geo, route);
  } finally {
    self.committing = false;
    self.debugLog('commitAbove:finally');
  }

  // Invariant (floor follows the scroll): Phase 1 scrolled `scrolledRows` rows
  // off the top of the screen. The banner occupying rows [1, anchorRow-1]
  // scrolled up with everything else, so the protected ceiling shrinks by the
  // same amount — exactly as the evict path in preserveRowsBeforeFrameRender
  // does (anchorRow -= deficit). Without this the floor goes stale, the
  // above-frame room never grows, committed content orphans in the vacated
  // banner rows, and a later overlay collapse loses it. Clamp at 1; once the
  // banner is fully in scrollback the path matches the no-banner case.
  if (scrolledRows > 0 && self.anchorRow !== undefined && self.anchorRow > 1) {
    self.anchorRow = Math.max(1, self.anchorRow - scrolledRows);
  }
  // Mark that a commit has happened this arm cycle so growthDeficit in
  // repaint() knows there is transcript content above the frame to protect.
  self.hasCommitted = true;
  // Transition from cursor-follow to bottom-pinned: the first commit means
  // streaming content is arriving, so the frame snaps to the viewport floor.
  // This is the ONLY site that flips the mode; resetState() resets it back
  // to 'cursor-follow' for the next arm cycle.
  self.placementMode = postCommitPlacementMode(self);
  // Mark the compositor state as dirty so endTurnFlush (lifecycle.ts) knows
  // a redraw is warranted. Mirrors the bandGeometryStale setter pattern.
  self.lifecycleStateDirty = true;

  // Phase 2: repaint the live frame (bottom-anchored, or under content-hug just
  // below the rows Phase 3 will paint — content-hug.ts, in-flight commit).
  self.debugLog('commitAbove:phase2:repaint');
  self.pendingContentRows = phase2PendingContentRows(self, geo, route);
  const projectedMerged = !route.useBandHold && geo.fitsAboveFrame &&
    (self.committedBandBottomRow === geo.frameTop - 1 || self.committedBandBottomRow === geo.phase1EffectiveFrameTop - 1);
  const projectedPrefix = route.useBandHold
    ? retainedArchivedPrefix(self, route.overflowPriorContiguous, route.archiveCount)
    : retainedArchivedPrefix(self, projectedMerged, 0);
  resetArchivedReveal(self, projectedPrefix);
  self.repaint();
  self.debugLog('commitAbove:phase2:done', { newTopRow: self.logUpdate.topRow ?? null });

  // Phase 3: write the committed text at rows `newTopRow -
  // lineCount..newTopRow - 1` (immediately above the live frame) so it's
  // visible without scrolling.
  //
  // In the fitsAboveFrame case this is the SOLE copy of the block — Phase 1
  // scrolled only the band overflow (oldest lines that no longer fit) into
  // scrollback, never the new block itself. The copy stays visible and is
  // kept durable across a later overlay growth by repaint()'s evict-on-growth
  // (which scrolls it into scrollback rather than letting the taller frame
  // overwrite it); it also flows into scrollback on its own as later commits
  // evict it.
  //
  // In the overflow case Phase 1 already archived the whole block at
  // anchorFloor, so this paints only the top lines that fit.
  //
  // Edge cases:
  // - `topRow` is 0 or 1: no above-frame area exists, skip phase 3.
  // - `lineCount > newTopRow - anchorFloor`: only the lines that fit between
  //   anchorFloor and the frame are painted; in the overflow path the rest
  //   are already in scrollback (Phase 1) — never CUP-written below
  //   anchorFloor.
  const newTopRow = self.logUpdate.topRow ?? 0;
  if (newTopRow > 1) {
    // Measure room against the POST-scroll floor: the anchorRow decrement above
    // lowered the ceiling by `scrolledRows`, so the newly-vacated banner rows
    // are now legitimately available to the band. Using the stale pre-scroll
    // anchorFloor would keep maxRun pinned and re-trigger the cap-to-one-row bug.
    const postScrollFloor = Math.max(self.anchorRow ?? 1, 1);
    const maxRun = Math.max(0, newTopRow - postScrollFloor);
    if (route.useBandHold) {
      commitPhase3Hold(self, geo, route, newTopRow, maxRun);
    } else {
      commitPhase3Band(self, geo, route, newTopRow, maxRun, postScrollFloor);
    }
  } else if (route.useBandHold) {
    commitPhase3HoldStore(self, geo, route);
  } else {
    clearCommittedBand(self);
  }

  self.pendingContentRows = null;
  self.commitInFlight = false;
  self.debugLog('commitAbove:phase3:done');
}

export function clearCommittedBand(self: CommittedBandHost): void {
  resetArchivedReveal(self);
  self.committedBand = [];
  self.committedBandMeta = [];
  self.committedBandTopRow = 0;
  self.committedBandBottomRow = 0;
  self.committedBandPaintedRows = 0;
  self.committedBandArchivedPrefix = 0;
  // Explicit reset (also self-invalidates via reflowCommittedBandToWidth's
  // reference check once committedBand is reassigned above, but an empty band
  // never needs a cache entry either way).
  self.bandReflowCache = null;
  // Clear the stale-guard so the next endTurnFlush call (after the next commit)
  // does not skip its redraw on an already-flushed band.
  self.lifecycleStateDirty = false;
}

/**
 * Forget the committed-band model WITHOUT erasing the on-screen rows.
 *
 * Called by {@link suspendInput} after settling any pending (unpainted) rows
 * to scrollback. The painted rows that remain on screen become plain terminal
 * content — the compositor no longer tracks, repositions, or repaints them.
 * The resume repaint starts with an empty band and fresh geometry, so every
 * block committed during the suspension (via the queue-and-replay path) lands
 * contiguously above the newly established frame.
 *
 * Distinction from {@link clearCommittedBand}: clear() is called during normal
 * teardown paths where the on-screen rows will be erased by the frame render or
 * have already been archived. forget() is called at suspend time when the rows
 * must stay on screen and must NOT be re-emitted or re-tracked.
 */
export function forgetCommittedBand(self: CommittedBandHost): void {
  resetArchivedReveal(self);
  self.committedBand = [];
  self.committedBandMeta = [];
  self.committedBandTopRow = 0;
  self.committedBandBottomRow = 0;
  self.committedBandPaintedRows = 0;
  self.committedBandArchivedPrefix = 0;
  self.bandReflowCache = null;
  // Keep lifecycleStateDirty unchanged: it tracks whether a commit has landed
  // since the last flush. Forgetting the model does not reset that semantic.
}

/**
 * Drop the retained above-frame committed band + commit-presence flags
 * WITHOUT tearing down the arm cycle (input core, autocomplete, paste and
 * resize state all stay live). Called from the REPL `/clear` path via
 * TerminalCompositor.prepareForScreenWipe() so a physical screen wipe also
 * discards the stale transcript band.
 *
 * Invariant: must run BEFORE the `\x1b[3J\x1b[2J\x1b[H` wipe. A band that
 * survives the clear is CUP-painted back onto the freshly-cleared screen by
 * repositionCommittedBand() on the next shrink repaint — e.g. when a
 * slash-command menu opens (overlay grows) then collapses (overlay shrinks),
 * resurrecting the previous session's transcript. Mirrors the band-reset
 * trio in resetState(); see that method for the full disarm semantics.
 */
export function resetCommittedBand(self: CommittedBandHost): void {
  self.hasCommitted = false;
  // Reset placement to cursor-follow so a /clear yields a clean prompt
  // at the top of the viewport (prepareForScreenWipe forces anchorRow to 1,
  // so there is no banner to sit next to).
  self.placementMode = 'cursor-follow';
  clearCommittedBand(self);
  self.commitInFlight = false;
}
