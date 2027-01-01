/**
 * StreamRenderer — shared rendering core for OutputEvent streams that may
 * mix one orchestrator source with N concurrent subagent sources.
 *
 * Owns the rendering trio (TerminalCompositor + ToolLane + StreamingMarkdownRenderer
 * + ThinkingLane) used by the main interactive turn handler, and exposes a
 * `process(event, meta?)` API that consumes any source's `OutputEvent` stream.
 *
 * One rule, no modes: events render under their source.
 *
 * - The orchestrator source (no `meta.subagentId`, keyed `__main__`) renders
 *   at root: streaming markdown for content, ToolLane for tool calls, optional
 *   thinking summary on done. Mirrors a normal interactive turn.
 *
 * - Each subagent source (any `meta.subagentId`) gets a synthetic
 *   `Agent(<label>)` ToolLane entry on its very first event. Subsequent
 *   tool_use / tool_result chunks from that subagent nest under the synthetic
 *   parent. Content chunks render as a {@link TextEntry} child of the synthetic
 *   parent ("last block wins": when a `tool_use_detail` interrupts the active
 *   text, the next content delta replaces the prior text child entirely).
 *
 * The orchestrator and subagents never share rendering state — they target
 * different ToolLane regions (root vs nested) and only the orchestrator
 * touches the streaming markdown renderer.
 *
 * @module cli/_lib/stream-renderer
 */

import type { OutputEvent, SubagentProgressMeta, ProgressEvent } from '../../agent/types.js';
import type { PreviewDiffRef } from '../../agent/tools/hooks/edit-preview-hook.js';
import type { Message } from '../../agent/types/message-types.js';
import type { Writer } from '../slash/types.js';
import { TerminalCompositor } from '../terminal-compositor.js';
import { isPlainOutputRequested } from '../../config/env.js';
import type { IHistoryRing } from '../input/types.js';
import type { AutocompleteState } from '../input/autocomplete-state.js';
import { colorizeInputBuffer, type SlashRegistryView } from '../input-highlight.js';
import { createSlashRegistryView } from '../slash/registry.js';
import { ToolLane } from '../commands/interactive/tool-lane.js';
import { ToolLaneFlash } from '../commands/interactive/tool-lane-flash.js';
import { ThinkingLane } from '../commands/interactive/thinking-lane.js';
import { StreamingMarkdownRenderer } from '../markdown-stream.js';
import { type SourceState } from './stream-renderer-source.js';
import { ChildActivityTracker } from './child-activity-select.js';
import { InFlightToolTracker } from '../input/work-derived-verb.js';
import { type OrchestratorCtx } from './stream-renderer-orchestrator.js';
import { CommitCoordinator } from './commit-coordinator.js';
import { OverlayComposer } from './overlay-composer.js';
import { createStageTracker, type StageTrackerState } from '../commands/interactive/loop-stage.js';
import { detectCaptureMode, detectReducedMotion, detectGoblinSpinner } from './capture-mode.js';
import { makeDedupingLineWriter } from './dedup-line-writer.js';
import { registerOverlaySlots, checkPauseAnnotations, subscribeToResize } from './stream-renderer-lifecycle.js';
import { checkProgressBannerStaleness } from './stream-renderer-dead-zone.js';
import { makeOrchestratorCtx } from './stream-renderer-contexts.js';
import { processEvent, type ProcessCtx } from './stream-renderer-process.js';
import { disposeRenderer, type DisposeCtx } from './stream-renderer-dispose.js';
import { SkillIdentityState } from './skill-identity-state.js';
import { applyFirstContent } from './stream-renderer-ttfb.js';

export type { StreamRendererOptions } from './stream-renderer-options.js';
import type { StreamRendererOptions } from './stream-renderer-options.js';

/**
 * Stream renderer. Construct once per skill invocation; call `sink` (or
 * `process`) for each OutputEvent; call `dispose()` in `finally`.
 */
export class StreamRenderer {
  private readonly out: Writer;
  private readonly skillIdentity: SkillIdentityState;
  private readonly thinkingMode: 'off' | 'summary' | 'live' | 'digest';
  private readonly isTTY: boolean;
  private readonly captureMode: boolean;
  private readonly reducedMotion: boolean;
  private readonly onCancel: (() => void) | undefined;
  private readonly onBackground: (() => void) | undefined;
  /** Live Ctrl+B hint source (foreground resolver); see StreamRendererOptions. */
  private readonly backgroundHint: (() => string | undefined) | undefined;
  /** Last hint painted — 80ms-tick change detection so it tracks target churn. */
  private lastBackgroundHint: string | undefined = undefined;
  private readonly activeSkillName: string | undefined;
  private readonly history: IHistoryRing | undefined;
  private readonly autocompleteState: AutocompleteState | undefined;
  private readonly promptText: string | undefined;
  private readonly scrollRegion: { withFullScrollRegion<T>(fn: () => T): T; getExtraRows(): number } | undefined;
  private readonly onStageChange:
    | ((
        stage: import('../commands/interactive/loop-stage.js').LoopStage,
        signals?: import('../commands/interactive/loop-stage.js').StageSignals,
      ) => void)
    | undefined;
  /**
   * True when this renderer constructed its own compositor in {@link arm};
   * false when a compositor was borrowed via {@link StreamRendererOptions.compositor}.
   * Controls dispose lifecycle: owned compositors are disarmed and nulled;
   * borrowed compositors are reset to idle mode but left alive.
   */
  private ownsCompositor = true;
  /**
   * Pre-arm reference to a borrowed compositor (when provided). Captured in
   * the ctor so {@link arm} can move it into {@link compositor} without
   * re-reading options. Cleared in {@link dispose} after the borrow ends.
   */
  private borrowedCompositor: TerminalCompositor | null = null;

  /**
   * Owner's onCancel captured at borrow time; restored in dispose so
   * between-turns Ctrl+C continues working after the skill exits.
   * Only meaningful when ownsCompositor === false.
   */
  private priorOnCancel: (() => void) | undefined = undefined;

  /** Live interrupt state — flipped by {@link setInterrupting} on Ctrl+C. */
  private interrupting = false;

  /** Live soft-stop state — flipped by {@link setSoftStopping} on ESC. */
  private softStopping = false;

  /**
   * Single ordering authority for all scrollback writes during this turn.
   * Constructed fresh per-StreamRenderer-instance (= per-turn). Drains via
   * `dispose()` at turn end. See commit-coordinator.ts for drain order.
   */
  private readonly coordinator: CommitCoordinator = new CommitCoordinator();

  private compositor: TerminalCompositor | null = null;
  private overlayComposer: OverlayComposer | null = null;
  private streamingMarkdownRef: { current: StreamingMarkdownRenderer | null } = { current: null };
  private toolLane: ToolLane = new ToolLane();
  private thinkingLane: ThinkingLane = new ThinkingLane();
  /**
   * Tracks the currently active loop stage (Observe/Model/Choose/Act/Update)
   * inferred from the live event stream. The orchestrator handler advances
   * this for every event; setComposedOverlay reads the current stage to
   * paint a one-line rail at the top of the live overlay.
   *
   * Reset between turns by `resetStageTracker` callers — for the interactive
   * REPL's purposes a single StreamRenderer instance is constructed per
   * turn, so the natural lifecycle is a fresh tracker per renderer.
   */
  private stageTracker: StageTrackerState = createStageTracker();

  private sources: Map<string, SourceState> = new Map();
  /** Per-subagent streaming markdown renderers, shared with SubagentCtx. */
  private subagentMarkdown = new Map<string, StreamingMarkdownRenderer>();

  /** Last progress event per task — emitted on stream end as a one-line summary. */
  private lastProgressByTask = new Map<string, ProgressEvent>();

  /**
   * Sticky selector for the subagent named in the progress banner's detail slot.
   * Held here (not on the ctx) because `buildOrchestratorCtx` allocates a fresh
   * ctx object per call, which would reset the stickiness on every repaint and
   * reintroduce the child-to-child thrash the hold exists to prevent.
   */
  private childActivity = new ChildActivityTracker();

  /**
   * In-flight tool set backing the spinner's work-derived verb. Spans the
   * orchestrator and all subagents — the verb describes the session, not one
   * source, so a single tracker is correct here.
   */
  private inFlightTools = new InFlightToolTracker();
  /** Root-session-only tools; drives the wait_for hint (subagent waits never yield). */
  private rootTools = new InFlightToolTracker();

  private disposed = false;
  /** Flash tracker for 150ms glyph pulses on tool completion. Null until arm(). */
  private toolLaneFlash: ToolLaneFlash | null = null;
  private pauseTickInterval: ReturnType<typeof setInterval> | null = null;
  /** ResizeBus unsubscriber — re-derives the overlay at the new terminal width on resize. */
  private resizeUnsub: (() => void) | null = null;

  /** TTFB elapsed timer: start timestamp + done flag. See stream-renderer-ttfb.ts. */
  private readonly ttfbStartedAt: number | undefined;
  private ttfbDone: boolean;
  /** Last annotation string rendered for the TTFB line — drives 1 Hz change detection. */
  private lastTtfbAnnotation = '';
  /** Summary-mode thinking elapsed — 1 Hz change detection (see lifecycle.ts). */
  private lastThinkingAnnotation = '';

  /** Ref wired in arm() so the edit-preview hook can push diffs to the tool lane. */
  private readonly addPreviewDiffRef: PreviewDiffRef | undefined;

  /** REPL completion writer — forwarded to SubagentCtx for Channel B suppression. */
  private completionWriter: import('../commands/interactive/shared.js').CompletionWriter | undefined;

  /**
   * Pre-bound sink — pass directly to `runWithSink(...)` from callers.
   * Equivalent to `(event, meta) => this.process(event, meta)`.
   */
  readonly sink: (event: OutputEvent, meta?: SubagentProgressMeta) => void;

  constructor(opts: StreamRendererOptions) {
    // Resolve capture-mode first: it can force-downgrade `thinkingMode: 'live'`
    // → `'summary'` because per-thinking-chunk overlay repaints would flood
    // a captured stream with redundant frames. See `_lib/capture-mode.ts`.
    this.skillIdentity = new SkillIdentityState(opts.skillIdentity);
    this.captureMode = opts.captureMode ?? detectCaptureMode();
    // Resolve reduced-motion: a user preference to suppress the spinner ticker.
    // Independent of capture-mode (motion sensitivity vs. artifact preservation).
    this.reducedMotion = opts.reducedMotion ?? detectReducedMotion();
    // Defense-in-depth: wrap the line writer with a dedup pass in capture-mode
    // so any future emitter that still floods identical lines into the
    // non-TTY / subagent-commit fallbacks gets collapsed into `… (line
    // repeated N more times)` before reaching the captured stream. Zero
    // impact on live-TTY because capture-mode is gated on the env vars
    // documented in `_lib/capture-mode.ts`.
    //
    // External constraint: only the `line()` channel is dedup-aware; status
    // channels (`success` / `info` / `warn` / `error` / `raw`) bypass dedup
    // AND reset the run-state. See `dedup-line-writer.ts` for the contract.
    //
    // The wrapped writer's `flush()` MUST be called at dispose-time so any
    // trailing suppressed run is summarized in the artifact rather than
    // silently dropped. See `dispose()`.
    this.out = this.captureMode ? makeDedupingLineWriter(opts.out, 2) : opts.out;
    // Resolve thinking mode: explicit option wins; default is 'summary'.
    // In capture-mode, 'live' is downgraded to 'summary' so the captured
    // artifact records one collapsed summary per turn rather than N
    // overlay-paint frames mid-turn.
    const requestedThinkingMode = opts.thinkingMode ?? 'summary';
    this.thinkingMode = this.captureMode && requestedThinkingMode === 'live'
      ? 'summary'
      : requestedThinkingMode;
    this.onCancel = opts.onCancel;
    this.onBackground = opts.onBackground;
    this.backgroundHint = opts.backgroundHint;

    // AFK_PLAIN_OUTPUT / --plain is a full render opt-out: folding the
    // predicate into isTTY makes every downstream `if (this.isTTY && ...)`
    // branch (compositor construction in arm(), overlay repaints, TTY-only
    // formatting) treat this session as non-TTY, matching the plain path
    // already taken by createReplRenderer() and InputSurface.armCompositor().
    // Reading env here (at construction) is fine — a StreamRenderer is
    // constructed fresh per turn, so a mid-session env change takes effect
    // on the next turn, and the unset case is `false` (zero behavior change).
    this.isTTY = !(opts.forceNonTty ?? false)
      && !isPlainOutputRequested()
      && Boolean(process.stdout.isTTY)
      && Boolean(process.stdin.isTTY);
    // On TTY surfaces the live overlay shows full tool-call detail while
    // agents run; compact scrollback keeps only the Done summary once they
    // finish (approach A — feat: collapse completed agent subtrees).
    // On non-TTY (logs, CI) the tool-call tree is the only visible output,
    // so compact mode is disabled and the full tree is preserved.
    // Capture mode is also excluded: a pseudoTTY test harness may have
    // isTTY = true, but suppressing tool-call detail from the capture
    // artifact is undesirable — same rationale as the thinkingMode downgrade
    // above (line 223).
    this.toolLane.compactScrollback = this.isTTY && !this.captureMode;
    this.activeSkillName = opts.activeSkillName;
    this.history = opts.history;
    this.autocompleteState = opts.autocompleteState;
    this.promptText = opts.promptText;
    this.scrollRegion = opts.scrollRegion;
    this.onStageChange = opts.onStageChange;
    if (opts.compositor) {
      this.borrowedCompositor = opts.compositor;
      this.ownsCompositor = false;
    }
    this.ttfbStartedAt = opts.turnStartedAt;
    this.ttfbDone = opts.turnStartedAt === undefined;
    this.addPreviewDiffRef = opts.addPreviewDiffRef;
    this.completionWriter = opts.completionWriter;

    this.sink = (event, meta) => this.process(event, meta);
  }

  /**
   * Lazy-arm the TerminalCompositor for TTY-mode live overlays. Skill
   * dispatchers should `await` this before invoking the skill handler so
   * the compositor is ready when the first event arrives. No-op for
   * non-TTY surfaces (Telegram, daemon, tests).
   */
  async arm(): Promise<void> {
    if (this.disposed || this.compositor) return;
    if (!this.isTTY) { await this.skillIdentity.introduce(this.coordinator, null, this.out); return; }
    let compositor: TerminalCompositor;
    if (this.borrowedCompositor) {
      // Persistent-compositor path (Stage 3b+). The InputSurface armed
      // its compositor at REPL startup and is loaning it for this turn.
      // We attach overlay/spinner state and flip the input mode to
      // 'streaming' so Enter queues (legacy mid-stream behavior); we do
      // NOT re-arm the underlying TerminalCompositor (already armed by
      // the surface) and we do NOT touch its prompt/scrollRegion/history/
      // autocompleteState — those were configured by the owner.
      compositor = this.borrowedCompositor;
      compositor.setInputMode('streaming');
      // Wire the skill's cancel callback onto the borrowed compositor so
      // Ctrl+C during a slash-skill fires the skill's onCancel instead of
      // the REPL's sigintHandler (which is what the compositor held before
      // the borrow).
      //
      // External constraint (ordered-operation sequence): we MUST capture
      // the owner's existing onCancel BEFORE overwriting it, because the
      // owner installed it via the TerminalCompositor constructor — there
      // is no other code path to recover it. dispose() restores this
      // captured handler so between-turns Ctrl+C continues working after
      // the skill exits.
      //
      // Capture is unconditional (even when this.onCancel is undefined)
      // so dispose() can always restore symmetrically. This matters
      // because subagent-render paths may legitimately have no per-skill
      // onCancel but still need the owner's handler preserved.
      this.priorOnCancel = compositor.getOnCancel();
      if (this.onCancel) {
        compositor.setOnCancel(this.onCancel);
      }
    } else {
      // Live-registry adapter for the slash colorizer, built via
      // `createSlashRegistryView()`. Membership delegates to the registry's
      // alias-aware `has()` (queried fresh per render) so plugins that register
      // slash commands mid-session — and aliased commands like `/quit` —
      // colorize correctly without a restart. Mirrors the surface used by
      // `InputSurface` and `readWithAutocompleteTty`.
      const slashRegistryView: SlashRegistryView = createSlashRegistryView();
      compositor = new TerminalCompositor({
        stdout: process.stdout,
        stdin: process.stdin,
        ...(this.onCancel ? { onCancel: this.onCancel } : {}),
        ...(this.onBackground ? { onBackground: this.onBackground } : {}),
        ...(this.history ? { history: this.history } : {}),
        ...(this.autocompleteState ? { autocompleteState: this.autocompleteState } : {}),
        // Conditional spread: the compositor's internal default (a dim chevron
        // glyph) is intentionally the fallback for surfaces that don't pass a
        // prompt — passing `undefined` explicitly here would *also* hit that
        // fallback (the ctor uses `?? default`), but the spread keeps the option
        // bag clean for downstream readers / log diffs / future strict-undefined
        // toggles in the compositor.
        ...(this.promptText !== undefined ? { promptText: this.promptText } : {}),
        formatInputBuffer: (segment) => colorizeInputBuffer(segment, slashRegistryView),
        ...(this.scrollRegion ? { scrollRegion: this.scrollRegion } : {}),
        captureMode: this.captureMode,
        goblinSpinner: detectGoblinSpinner(),
      });
      await compositor.arm();
    }
    this.compositor = compositor;

    // Wire the edit-preview ref so the hook can push diff previews into the
    // tool lane during this turn. No-op when ref is absent (non-REPL surfaces).
    if (this.addPreviewDiffRef) {
      this.addPreviewDiffRef.current = (toolUseId, diff) => {
        this.toolLane.addPreviewDiff(toolUseId, diff);
        this.overlayComposer?.markDirty('tool-lane');
        this.overlayComposer?.flush();
      };
    }

    // Construct the OverlayComposer with the overlay slot types in z-order.
    // The slots read live state at flush time, so there's no initialization
    // needed beyond construction and registration. 'interrupt' is bottom-most
    // so the live "interrupting…" affordance sits nearest the prompt.
    //
    // Note: 'stage-rail' has been removed from this overlay. The stage rail is
    // now a reserved footer row managed by LoopStageBar (same DECSTBM pattern as
    // BackgroundStatusBar) and painted independently of the compositor frame.
    // Note: 'subagent-status' has been removed from this overlay (#2661). The
    // status stack was redundant with the tool-lane Agent rows, which already
    // surface every running subagent with elapsed time, nesting, and labels.
    this.overlayComposer = new OverlayComposer(compositor, [
      'thinking-live',
      'markdown-pending',
      'tool-lane',
      'progress-banner',
      'interrupt',
    ]);

    // Register the overlay slots via the lifecycle module, which preserves
    // the exact slot order. Each slot's render() method reads the
    // corresponding live state from the renderer's fields at flush time.
    registerOverlaySlots(this.overlayComposer, {
      stageTracker: this.stageTracker,
      thinkingMode: this.thinkingMode,
      thinkingLane: this.thinkingLane,
      streamingMarkdownRef: this.streamingMarkdownRef,
      toolLane: this.toolLane,
      lastProgressByTask: this.lastProgressByTask,
      sources: this.sources,
      childActivity: this.childActivity,
      getInterrupting: () => this.interrupting,
      getSoftStopping: () => this.softStopping,
      ...(this.backgroundHint ? { getBackgroundHint: this.backgroundHint } : {}),
    });

    // Wire the flash tracker: completed tool glyphs pulse bold for 150ms.
    // Repaint callback reuses deferFlush (same deferred-flush pattern as
    // setInterrupting / setSoftStopping) to avoid double-setOverlay races.
    // Gated on reducedMotion, same as the spinner — users who prefer reduced
    // motion should not see any timed animation at all.
    if (!this.reducedMotion) {
      this.toolLaneFlash = new ToolLaneFlash(() => this.deferFlush('tool-lane'));
      this.toolLane.flash = this.toolLaneFlash;
    }
    // Reduced-motion suppresses the spinner ticker at the source. State-transition
    // repaints remain active — only the high-frequency 12.5 Hz animation is gated.
    compositor.setSpinner({ enabled: !this.reducedMotion, rotateVerbEveryMs: 3500 });
    this.pauseTickInterval = setInterval(() => this.checkPauseAnnotations(), 80).unref();
    // Re-derive the composed overlay (tool lane / thinking / progress) at the
    // current terminal width whenever the window resizes. The markdown stream
    // owns its own resize subscription; this covers the rest of the overlay
    // surface. Debounced + coalesced upstream by ResizeBus.
    this.resizeUnsub = subscribeToResize(this.overlayComposer, false);
    // Invariant: the skill identity (/name, purpose, args) renders exactly
    // once, as this durable scrollback introduction. The live progress banner
    // must not repeat it: #2895 also prefixed the banner with the identity,
    // which painted the same preview twice on every slash-skill dispatch
    // (full preview directly beneath the intro, then `/name` above the
    // activity rows).
    await this.skillIdentity.introduce(this.coordinator, compositor, this.out);
  }

  /**
   * Public accessor for the underlying TerminalCompositor. Returns null
   * before {@link arm} resolves, on non-TTY surfaces, or after {@link dispose}.
   * Used by the interactive turn handler so a `completionWriter` can route
   * slash-command output (e.g., `/clear`'s rotation message) above the live
   * overlay via `compositor.commitAbove(line)`.
   */
  getCompositor(): TerminalCompositor | null {
    return this.compositor;
  }

  /**
   * Mark an overlay slot dirty and schedule a deferred flush (next microtask).
   * Deferred flush avoids a double-setOverlay race with checkPauseAnnotations'
   * batched flush — the pattern used by setInterrupting, setSoftStopping, and
   * setBashOutputTail (see those methods for the full rationale).
   *
   * Uses `queueMicrotask` (not `setTimeout`) so the flush runs after all
   * synchronous code in the current call stack drains, but BEFORE any timer
   * callback (including the 80ms pause tick). This removes the setTimeout race
   * window where an interval callback could issue a second setOverlay() between
   * the deferred flush and the event that triggered it — the phantom-blank-row
   * class. JS is single-threaded: the microtask queued here runs at the end of
   * the current JS task before any I/O callbacks or timers.
   */
  private deferFlush(slot: string): void {
    if (!this.overlayComposer) return;
    this.overlayComposer.markDirty(slot);
    queueMicrotask(() => { if (!this.disposed) this.overlayComposer?.flush(); });
  }

  /**
   * Toggle the live "interrupting…" overlay affordance. Called from the REPL
   * SIGINT handler (via the published interrupt notifier) when Ctrl+C is
   * pressed mid-turn, giving immediate feedback that the interrupt registered
   * while the turn winds down.
   *
   * Invariant: the OverlayComposer is the single overlay owner — this flips the
   * 'interrupt' slot's state and triggers exactly one composed flush rather
   * than writing the compositor overlay directly (the corruption-fix contract).
   * Order: mutate state, THEN recompose — never the reverse.
   */
  setInterrupting(active: boolean): void {
    if (this.disposed) return;
    this.interrupting = active;
    this.deferFlush('interrupt');
  }

  /**
   * Flip the live "stopping…" progress-banner state on ESC. Mirrors
   * {@link setInterrupting} — the Ctrl+C affordance's sibling.
   */
  setSoftStopping(active: boolean): void {
    if (this.disposed) return;
    this.softStopping = active;
    this.deferFlush('progress-banner');
  }

  /**
   * Strip the terminal-state prose block (Done/Blocked/Asking/Interrupted)
   * from the markdown renderer's pending buffer so the verdict card is the
   * sole visible rendering. Call BEFORE dispose — dispose flushes the pending
   * buffer to scrollback.
   *
   * `headingOffset` is the character offset within the pending buffer where
   * the terminal-state heading starts (from `findTerminalStateHeadingOffset`
   * applied to the buffer, NOT to `responseText`).
   *
   * Returns `true` if the strip succeeded. No-op when the markdown renderer
   * is not alive or the offset is out of bounds.
   */
  stripPendingTerminalState(headingOffset: number): boolean {
    if (this.disposed) return false;
    const md = this.streamingMarkdownRef.current;
    if (!md) return false;
    return md.stripPendingFrom(headingOffset);
  }

  /**
   * Read the raw pending (uncommitted) buffer from the orchestrator's
   * markdown renderer. Returns '' when disposed or no renderer is alive.
   * Used by the turn handler to locate the terminal-state heading within
   * the buffer rather than the full responseText.
   */
  getPendingBuffer(): string {
    if (this.disposed) return '';
    return this.streamingMarkdownRef.current?.getPendingBuffer() ?? '';
  }

  /**
   * Delegate to this turn's ToolLane for live bash output tail. Issue #1506.
   * Safe to call after dispose (no-op).
   */
  /**
   * Return the most recent bash capture path seen across all turns on this
   * renderer, or `undefined` when no capture has been recorded yet. Used by
   * the Ctrl+G viewer to open the last large output without requiring the user
   * to know the path. Safe to call at any time (including after dispose).
   */
  getLastCapturePath(): string | undefined {
    return this.toolLane.getLastCapturePath();
  }

  setBashOutputTail(toolUseId: string, tail: string | undefined): void {
    if (this.disposed) return;
    this.toolLane.setBashOutputTail(toolUseId, tail);
    // Tail callbacks arrive asynchronously from the command stream. Defer
    // repaint to coalesce with any model event in the current turn.
    this.deferFlush('tool-lane');
  }

  /** Signal first streaming content — clears the TTFB waiting indicator. Idempotent. */
  notifyFirstContent(): void {
    if (this.disposed) return;
    const dirtied = applyFirstContent(
      this.ttfbDone,
      () => { this.ttfbDone = true; },
      this.overlayComposer,
    );
    if (dirtied) {
      // A block-boundary chunk can synchronously drain markdown before this
      // notification marks the banner dirty. Guarantee a repaint after the
      // current call stack drains, using queueMicrotask so the flush runs
      // before any timer callback (including the 80ms pause tick) — removing
      // the two-flush race that corrupted committed-band geometry with
      // phantom blank rows when a setTimeout and a tick landed in the same
      // JS event-loop turn.
      queueMicrotask(() => {
        if (!this.disposed) this.overlayComposer?.flush();
      });
    }
  }

  /**
   * Build a fresh OrchestratorCtx snapshot from the renderer's live
   * collaborators (compositor, overlay composer, shared tool lane, thinking
   * lane, progress map, …). Both the orchestrator branch and the subagent
   * branch (issue #389) compose overlays through this so EVERY repaint —
   * including those triggered by subagent state transitions — includes the
   * full frame: orchestrator thinking paragraph + shared tool lane + progress
   * banner. Cheap to rebuild per event (a shallow wrapper over shared refs);
   * the orchestrator path already did so inline before this extraction.
   */
  private buildOrchestratorCtx(): OrchestratorCtx {
    return makeOrchestratorCtx({
      out: this.out,
      isTTY: this.isTTY,
      compositor: this.compositor,
      overlayComposer: this.overlayComposer,
      toolLane: this.toolLane,
      thinkingLane: this.thinkingLane,
      thinkingMode: this.thinkingMode,
      streamingMarkdown: this.streamingMarkdownRef,
      coordinator: this.coordinator,
      lastProgressByTask: this.lastProgressByTask,
      sources: this.sources,
      childActivity: this.childActivity,
      ...(this.backgroundHint ? { getBackgroundHint: this.backgroundHint } : {}),
      ...(this.isTTY ? { stageTracker: this.stageTracker } : {}),
      ...(this.activeSkillName ? { activeSkillName: this.activeSkillName } : {}),
    });
  }

  /**
   * Process one OutputEvent. `meta.subagentId` identifies the source; absent
   * meta is treated as the orchestrator source (`__main__`).
   */
  process(event: OutputEvent, meta?: SubagentProgressMeta): void {
    if (this.disposed) return;
    const ctx: ProcessCtx = {
      out: this.out,
      isTTY: this.isTTY,
      compositor: this.compositor,
      overlayComposer: this.overlayComposer,
      toolLane: this.toolLane,
      thinkingLane: this.thinkingLane,
      streamingMarkdownRef: this.streamingMarkdownRef,
      stageTracker: this.stageTracker,
      coordinator: this.coordinator,
      childActivity: this.childActivity,
      inFlightTools: this.inFlightTools,
      rootTools: this.rootTools,
      sources: this.sources,
      subagentMarkdown: this.subagentMarkdown,
      lastProgressByTask: this.lastProgressByTask,
      thinkingMode: this.thinkingMode,
      activeSkillName: this.activeSkillName,
      onStageChange: this.onStageChange,
      buildOrchestratorCtx: () => this.buildOrchestratorCtx(),
      ...(this.completionWriter ? { completionWriter: this.completionWriter } : {}),
    };
    processEvent(ctx, event, meta);
  }

  /**
   * Flush any pending state and tear down the renderer. Idempotent.
   * Must be called in `finally` after the skill handler resolves.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // Reset the preview-diff ref to a no-op so the disposed turn's toolLane
    // reference is released and the hook cannot write into a stale lane.
    if (this.addPreviewDiffRef) this.addPreviewDiffRef.current = () => {};
    // Clear turn-local flags on the class BEFORE building the DisposeCtx
    // snapshot. The progress-banner and interrupt slots read these fields via
    // closures registered in arm(), not through the ref wrappers. Clearing only
    // refs inside disposeRenderer() would repaint stale stopping/interrupting
    // affordances during the final overlay flush on a borrowed compositor.
    this.softStopping = false;
    this.interrupting = false;
    // Cap the thinking-phase window at dispose time so the summary-mode
    // thinking indicator (`◦ thinking · Xs`) does not repaint during the
    // borrowed-compositor's final overlay flush. markEnded() is idempotent;
    // calling it here covers interrupted/errored turns where the normal
    // thinking→acting transition was never observed.
    this.thinkingLane.markEnded();
    this.skillIdentity.clear();
    // Clear the wait hint so an aborted/resumed turn cannot leave it stale on a
    // borrowed compositor.
    this.rootTools.reset();
    this.compositor?.setRootWaitActive?.(false);
    const ctx: DisposeCtx = {
      out: this.out,
      isTTY: this.isTTY,
      ownsCompositor: this.ownsCompositor,
      compositorRef: { current: this.compositor },
      overlayComposerRef: { current: this.overlayComposer },
      toolLane: this.toolLane,
      toolLaneFlash: this.toolLaneFlash,
      streamingMarkdownRef: this.streamingMarkdownRef,
      subagentMarkdown: this.subagentMarkdown,
      lastProgressByTask: this.lastProgressByTask,
      coordinator: this.coordinator,
      resizeUnsubRef: { current: this.resizeUnsub },
      pauseTickIntervalRef: { current: this.pauseTickInterval },
      softStoppingRef: { current: this.softStopping },
      priorOnCancelRef: { current: this.priorOnCancel },
      borrowedCompositorRef: { current: this.borrowedCompositor },
    };
    await disposeRenderer(ctx);
    // Write back the mutable refs that disposeRenderer may have nulled out.
    this.compositor = ctx.compositorRef.current;
    this.resizeUnsub = ctx.resizeUnsubRef.current;
    this.pauseTickInterval = ctx.pauseTickIntervalRef.current;
    this.softStopping = ctx.softStoppingRef.current;
    this.priorOnCancel = ctx.priorOnCancelRef.current;
    this.borrowedCompositor = ctx.borrowedCompositorRef.current;
  }

  /**
   * Bounded stalled-entry lifecycle checker. Called every 80ms by the pause tick interval.
   * checkProgressBannerStaleness (stream-renderer-dead-zone.ts) covers the
   * 8s–30s span of the dead zone by marking the progress-banner slot dirty once
   * a child crosses CHILD_QUIET_MS; checkPauseAnnotations
   * (stream-renderer-lifecycle.ts) then handles the post-30s stall state
   * machine. Both ride the same tick; neither adds a new timer. Return values
   * are intentionally discarded — nothing branches on whether either fired.
   */
  private checkPauseAnnotations(): void {
    const lifecycleCtx = {
      compositor: this.compositor,
      disposed: this.disposed,
      sources: this.sources,
      toolLane: this.toolLane,
      isTTY: this.isTTY,
      overlayComposer: this.overlayComposer,
      stageTracker: this.stageTracker,
      thinkingMode: this.thinkingMode,
      thinkingLane: this.thinkingLane,
      streamingMarkdownRef: this.streamingMarkdownRef,
      lastProgressByTask: this.lastProgressByTask,
      out: this.out,
      pauseTickInterval: this.pauseTickInterval,
      resizeUnsub: this.resizeUnsub,
      ttfbStartedAt: this.ttfbStartedAt,
      ttfbDone: this.ttfbDone,
      lastTtfbAnnotation: this.lastTtfbAnnotation,
      lastThinkingAnnotation: this.lastThinkingAnnotation,
    };
    checkProgressBannerStaleness(lifecycleCtx);
    // Live Ctrl+B hint: agent/Compose targets start and finish without a
    // banner event, so re-resolve on the tick and repaint only on change.
    const hint = this.backgroundHint?.();
    if (hint !== this.lastBackgroundHint && !this.disposed) {
      this.lastBackgroundHint = hint;
      this.overlayComposer?.markDirty('progress-banner');
    }
    checkPauseAnnotations(lifecycleCtx);
    this.lastTtfbAnnotation = lifecycleCtx.lastTtfbAnnotation;
    this.lastThinkingAnnotation = lifecycleCtx.lastThinkingAnnotation;
  }

}

// `Message` re-export so test imports keep type ergonomics tight without
// pulling from agent/types directly.
export type { Message };
