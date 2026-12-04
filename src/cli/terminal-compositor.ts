/**
 * TerminalCompositor
 *
 * Orchestrates the terminal while an agent turn is streaming. Owns a single
 * `log-update` instance and renders one frame per repaint: an optional
 * overlay (live in-progress markdown) followed by a persistent input line
 * at the bottom. Committed blocks are written to stdout above the log-update
 * region so they scroll normally.
 *
 * Lifecycle: construct → arm() before a turn → setOverlay/commitAbove as the
 * stream produces events → disarm() in finally. Between arm and disarm the
 * compositor holds raw mode + a keypress listener. ESC or Ctrl+C fires
 * onCancel once; Enter on a non-empty buffer flips `queued=true`; Backspace
 * and printable characters edit the buffer and clear the queued flag so
 * further editing unqueues cleanly.
 */

import { env } from '../config/env.js';
import { assertGeometryConsistent } from './terminal-compositor.geometry-assert.js';
import { palette } from './palette.js';
import { InputCore, type InputCoreState } from './input-core.js';
import type { AutocompleteState } from './input/autocomplete-state.js';
import type { IHistoryRing } from './input/types.js';
import type { ImageAttachment } from './input/attachments.js';
import { SpinnerController } from './input/spinner.js';
import { waitHintText } from './input/work-derived-verb.js';
import { CaretBlinkController, DEFAULT_CARET_BLINK_INTERVAL_MS } from './input/caret-blink.js';
import type { StdinClaimHandle } from './input/stdin-claim.js';
import {
  type BandRowMeta,
  type CompositorInputMode,
  type CompositorScrollRegionGuard,
  type KeyInfo,
  type LogUpdateFn,
  type PickerController,
  type SubmissionPayload,
  type TerminalCompositorOptions,
  type SuggestEngine,
  type SuggestContext,
} from './terminal-compositor.types.js';
import * as Paste from './terminal-compositor.paste.js';
import * as Autocomplete from './terminal-compositor.autocomplete.js';
import * as Ghost from './terminal-compositor.ghost.js';
import * as Render from './terminal-compositor.render.js';
import * as CommittedBand from './terminal-compositor.committed-band.js';
import * as Frame from './terminal-compositor.frame.js';
import * as InputMode from './terminal-compositor.input-mode.js';
import * as InputDispatch from './terminal-compositor.input-dispatch.js';
import * as Lifecycle from './terminal-compositor.lifecycle.js';
import * as Reset from './terminal-compositor.reset.js';
import * as QueuedAccess from './terminal-compositor.queued-access.js';
import * as Api from './terminal-compositor.api.js';
import * as ModeNotice from './terminal-compositor.mode-notice.js';
import type { BandReflowCache } from './terminal-compositor.band-reflow.js';

// Re-export public types so existing importers of './terminal-compositor.js'
// continue to work without any import-path changes.
export type {
  CompositorInputMode,
  CompositorScrollRegionGuard,
  PickerController,
  SubmissionPayload,
  SuggestContext,
  SuggestEngine,
  TerminalCompositorOptions,
};

export class TerminalCompositor {
  /** @internal Relaxed from `private` — read by sibling free-function modules via Host interfaces. */
  readonly stdout: NodeJS.WriteStream;
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  readonly stdin: NodeJS.ReadStream;
  /**
   * Per-turn cancel + background + shift-tab handlers — see
   * {@link TerminalCompositorOptions.onCancel} et al. Mutable so the
   * persistent InputSurface can swap them between turns (e.g.
   * `handleSigint` between turns vs `() => session.interrupt()`
   * mid-turn).
   */
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  onCancel?: () => void;
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  onSoftStop?: () => void;
  /**
   * Once-only guard for the soft-stop path: ESC in streaming mode fires
   * `onSoftStop` exactly once per turn. Reset in `resetState()` and on
   * idle→streaming transition so each new turn can be soft-stopped.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  softStopped = false;
  /**
   * Post-ESC coalesce epoch. Armed by an ESC soft-stop (handleEscape) and — unlike
   * {@link softStopped}, which is cleared at the first teardown `→ idle` — held
   * until the coalesced redirect payload actually DRAINS to a running turn
   * ({@link ./terminal-compositor.input-mode.ts | setInputMode}'s `→ idle` shift).
   * While armed, every streaming-mode Enter MERGES into {@link postEscPayload}
   * instead of pushing a separate FIFO entry, so a user who ESCs then types a
   * redirect + "." pokes (because the redirect hasn't visibly started yet) gets ONE
   * next turn — not a one-drain-per-turn backlog stranded one turn behind. This is
   * the residual #81/#403/#467 never covered: those coalesced only within the
   * narrow softStopped window, so a poke landing after teardown stranded as its own
   * turn (the lone-"." symptom). Reset in `resetState()` and on idle→streaming.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  postEscCoalesce = false;
  /**
   * Merge target for the {@link postEscCoalesce} epoch: the single coalesced
   * post-ESC payload currently in {@link pendingSubmissions}, or null before the
   * first post-ESC Enter / after it drains. Tracked by REFERENCE (not a FIFO
   * index) so it survives pre-ESC payloads draining ahead of it — the index-based
   * `softStopQueueBase` it replaces went stale after any `shift()`.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  postEscPayload: SubmissionPayload | null = null;
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  onBackground?: () => void;
  /**
   * Double-Esc-at-empty-idle handler — the "edit a previous message" rewind
   * trigger. Fired by `handleEscape` when two Escapes land within
   * {@link DOUBLE_ESC_WINDOW_MS} at an empty idle prompt. Wired via
   * {@link setOnRewindRequest} at REPL arm time; the surface resolves the
   * in-flight readLine with `/rewind`.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  onRewindRequest?: () => void;
  /** Per-read single-Escape override for cancellable borrowed idle prompts. */
  onIdleEscape?: () => void;
  /**
   * Fired at the top of every `setInputMode` call that changes the mode,
   * before the previous mode is read. Installed via
   * {@link setOnInputModeTransition}; used by the bash-output-viewer to close
   * itself (restoring the saved mode) before the transition proceeds, so a
   * subsequent `enterPickerMode` cannot throw.
   * @internal Relaxed from `private` for the input-mode module (InputModeHost).
   */
  onInputModeTransition?: () => void;
  /**
   * Timestamp (ms) of the last Escape at an empty idle prompt, for double-tap
   * detection in `handleEscape`. 0 = disarmed.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  lastIdleEscAt = 0;
  /**
   * Per-turn pause-interrupt handler — see
   * {@link TerminalCompositorOptions.onPauseInterrupt}. Invoked when the user
   * submits a line while {@link paused} is true; ends the usage-limit wait so
   * the queued buffer flushes as the next turn.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  onPauseInterrupt?: () => void;
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  onShiftTab?: () => void;
  /** @internal Mid-turn Tab handler for task viewing. Per-turn (set/cleared by the turn handler). */
  onTaskView?: () => boolean;
  /**
   * Ctrl+O "open $EDITOR" handler — see
   * {@link TerminalCompositorOptions.onOpenEditor}. Installed once at REPL
   * arm time (the handoff is REPL-global, not per-turn).
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  onOpenEditor?: () => void;
  /**
   * Ctrl+G "open bash output viewer" handler — see
   * {@link TerminalCompositorOptions.onOpenOutputViewer}. Installed once at
   * REPL arm time; absent on surfaces without a ToolLane.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  onOpenOutputViewer?: () => void;
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  onCycleDiffCap?: () => void;
  /**
   * Resolved prompt accessor. Always a function — strings supplied at
   * construction are wrapped in a constant-returning closure so the
   * downstream code path is uniform.
   */
  /** @internal Relaxed from `private` — read by sibling free-function modules via Host interfaces. */
  readonly promptTextFn: (buffer: string) => string;
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  readonly history?: IHistoryRing;
  /** @internal Relaxed from `private` — read/mutated-in-place by sibling free-function modules via Host interfaces. */
  readonly autocompleteState?: AutocompleteState;
  /** @internal Relaxed from `private` — read by sibling free-function modules via Host interfaces. */
  readonly formatInputBuffer?: (segment: string) => string;
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  readonly scrollRegion?: CompositorScrollRegionGuard;
  /**
   * Working anchor row — see {@link TerminalCompositorOptions.anchorRow}.
   * Mutable because eviction in {@link repaint} shifts it upward as
   * content is pushed into scrollback. Cleared in {@link resetState}
   * so a stale post-eviction value never survives a disarm/rearm cycle
   * on the same instance; the next {@link arm} call restores it from
   * {@link declaredAnchorRow}. `undefined` means "no protection"
   * (legacy behavior — frame can grow up to row 1).
   */
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  anchorRow: number | undefined;
  /**
   * Caller-declared anchor row — the "source of truth" intent captured
   * from the constructor and overwritten by {@link setAnchorRow}. Never
   * mutated by eviction. {@link arm} restores {@link anchorRow} from
   * this value on every (re)arm so the working ceiling starts each
   * lifecycle from the caller's declared intent, not the previous
   * cycle's evicted residue.
   */
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  declaredAnchorRow: number | undefined;

  /**
   * Submission handler — see {@link TerminalCompositorOptions.onSubmit}.
   * Mutable so the InputSurface can install/clear it without
   * reconstructing the compositor.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  onSubmit?: (payload: SubmissionPayload) => void;
  /**
   * Image attachments accumulated via bracketed paste / Ctrl+V during
   * the current compose window. Cleared (alongside `input` + `queued`)
   * whenever {@link onSubmit} fires.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  attachments: ImageAttachment[] = [];
  /**
   * Bracketed-paste state. `pasting` is true while the keystream is
   * between `\x1b[200~` (start) and `\x1b[201~` (end) markers.
   * `pasteStartBufferLen` snapshots the buffer length at paste start
   * so the end marker can detect "zero characters added" — the
   * signature of a Cmd+V on a clipboard whose only payload is image
   * bytes (no text representation). `pasteStartCursor` snapshots the
   * insertion point so the end marker can slice the pasted span out
   * of the buffer and (if it exceeds the truncation thresholds)
   * replace it with a `[Pasted text #N +M lines]` placeholder.
   */
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  pasting = false;
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  pasteStartBufferLen = 0;
  /** @internal Read by the paste module (PasteHost) and the input-dispatch module (KeyDispatchHost). */
  pasteStartCursor = 0;
  /**
   * Side-table for truncated pastes — see the paste module
   * (`terminal-compositor.paste.ts`). When a bracketed paste exceeds the
   * line or char thresholds, the full pasted content is stored here
   * keyed by an auto-incrementing id, and the input buffer keeps only
   * a compact `[Pasted text #N +M lines]` placeholder.
   *
   * Re-expanded on submit (idle-mode Enter, streaming → idle flush,
   * getBuffer()) so the model receives the full text. Cleared on full
   * buffer reset (submit clears + resetState() between arm cycles).
   * Orphaned entries (placeholder deleted by the user) leak only
   * within a single compose window — submit clears the whole table.
   *
   * Each paste gets an opaque 8-hex-char nonce as its key so a user
   * who manually types a `[Pasted text #…]` literal cannot expand
   * real paste content. Reset by `resetState()`.
   *
   * @internal Read/mutated by the paste module (PasteHost).
   */
  pasteRegistry = new Map<string, string>();
  /**
   * Guard against concurrent `osascript` spawns from rapid Ctrl+V /
   * Cmd+V key repeats. Ported from `reader.ts` — a single in-flight
   * clipboard read is sufficient; subsequent presses are dropped
   * until the active probe completes.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  clipboardInFlight = false;
  /**
   * Paint-clear status line surfaced when a clipboard probe found no
   * image. Shown above the input row exactly once; consumed (cleared)
   * on the next repaint so the message disappears as soon as the
   * user does anything.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  clipboardFailureMsg: string | null = null;
  /**
   * Transient Shift+Tab permission-mode notice, rendered in the live frame
   * instead of scrollback; see terminal-compositor.mode-notice.ts.
   * @internal Relaxed from `private` for the frame/input-dispatch/reset modules.
   */
  modeNotice: string | null = null;
  /**
   * Input mode — see {@link CompositorInputMode}. Default `'streaming'`
   * matches the historical single-mode behavior all existing callers
   * (turn-handler, tests) rely on; only the persistent InputSurface
   * flips to `'idle'` explicitly.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  inputMode: CompositorInputMode = 'streaming';
  /**
   * Active picker controller — non-null IFF `inputMode === 'picker'`.
   * Set by `enterPickerMode()`, cleared by `exitPickerMode()`. While
   * non-null, the compositor's input/buffer/dropdown rendering is
   * suppressed and all keystrokes route to `pickerController.onKey`.
   *
   * Invariant: `inputMode === 'picker'` ⇔ `pickerController !== null`.
   * Both are flipped together inside `enterPickerMode`/`exitPickerMode`
   * so no caller can observe one without the other.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  pickerController: PickerController | null = null;
  /**
   * Saved input mode at the moment `enterPickerMode()` was called.
   * Restored by `exitPickerMode()` so picker-mode is a transparent
   * borrow of the input region (no permanent mode change).
   * @internal Relaxed from `private` for the input-mode module (InputModeHost).
   */
  pickerSavedMode: CompositorInputMode = 'streaming';

  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  armed = false;
  /** @internal Relaxed from `private` for the frame module (FrameHost). */
  suspended = false;  // true while suspendInput() is in effect
  /** @internal Counted handoff (issue #2382): stdout write observer; non-null only while suspended. */
  suspendObserver: import('./terminal-compositor.lifecycle.suspend-observer.js').SuspendObserverHandle | null = null;
  /**
   * Queue-and-replay buffer for commitAbove calls that arrive while the
   * compositor is suspended. commitAbove appends; resumeInput drains through
   * the normal commit path; disarm while suspended archives directly to
   * scrollback. Cleared by resetState() as defence-in-depth.
   * @internal Relaxed from `private` for the committed-band and lifecycle modules.
   */
  suspendCommitQueue: string[] = [];
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  canceled = false;
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  backgrounded = false;
  /**
   * Chord leader state for the Ctrl+X two-key chord sequence.
   * Set to 'x' when Ctrl+X is pressed; cleared when the second key fires or
   * any other key is pressed. Undefined between chords.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  pendingChordKey: string | undefined = undefined;
  /**
   * True while the current turn is parked in a usage-limit pause (set by the
   * turn handler on the `paused` provider event, cleared on `resumed` / turn
   * end). While set, a submitted line in {@link handleEnter} additionally
   * fires {@link onPauseInterrupt} so the queued buffer is not stranded behind
   * the auto-resume wait. Reset in `resetState()` (defence-in-depth).
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  paused = false;
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  wasRaw = false;
  /** Held while armed; released on disarm().
   * @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  stdinClaim: StdinClaimHandle | null = null;
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  logUpdate: LogUpdateFn | null = null;

  /** @internal Relaxed from `private` for the frame module (FrameHost). */
  overlay = '';
  /** @internal Relaxed from `private` — read/written by sibling free-function modules via Host interfaces. */
  input: InputCoreState = InputCore.seed('');
  /**
   * `true` IFF {@link pendingSubmissions} is non-empty — a maintained mirror
   * kept in sync at every queue mutation. Read by the renderer (the
   * `[queued]` / `[N queued]` suffix) and {@link getBuffer}. Stored as a plain
   * boolean (not a getter) so the sibling Host-interface field shape is
   * unchanged.
   * @internal Relaxed from `private` — read/written by sibling free-function modules via Host interfaces.
   */
  queued = false;
  /**
   * FIFO queue of messages the user typed + Entered mid-turn (streaming mode).
   * Each Enter commits the live buffer here and clears the input so the next
   * message composes fresh; the queue drains one payload per turn when the
   * surface flips to `'idle'` (see the flush in
   * `./terminal-compositor.input-mode.ts`). Payloads are self-contained —
   * paste placeholders are expanded and attachments snapshotted at commit
   * time, so a queued message never depends on later live-buffer state.
   * Reset by `resetState()`.
   * @internal Relaxed from `private` — read/written by sibling free-function modules via Host interfaces.
   */
  pendingSubmissions: SubmissionPayload[] = [];
  /** Payload identities owned by an in-flight Ctrl+B flush on this compositor. */
  readonly queuedReservations = new Set<SubmissionPayload>();

  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  handleKeypress: ((char: string | undefined, key: KeyInfo) => void) | null = null;
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  resizeUnsub: (() => void) | null = null;
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  resizeImmediateUnsub: (() => void) | null = null;
  /**
   * Snapshot of `stdout.rows` at the moment disarm() runs. arm() compares
   * this against live `stdout.rows` to detect a SIGWINCH that arrived while
   * disarmed (e.g. closing a tmux pane between agent turns). When they
   * differ, arm() calls resetGeometry() and optionally sets pendingResizeErase
   * for EXPAND ghost-erase before the first repaint.
   *
   * Zero means "no snapshot" (fresh compositor, or after resetState()).
   * @internal Relaxed from `private` for the lifecycle module (LifecycleHost).
   */
  disarmRows = 0;
  /** @internal — mirrors disarmRows for column-narrowing inflation in handleDisarmWindowResize. */
  disarmCols = 0;

  /** @internal Relaxed from `private` for the frame module (FrameHost). */
  readonly spinnerController: SpinnerController;
  /**
   * Pre-resolved work verb for the current in-flight tool wave, or `undefined`
   * when idle. Written only by {@link setActiveToolName} (which receives the
   * verb already resolved by {@link InFlightToolTracker.currentVerb}) and read
   * only by the spinner's `workVerb` provider, so it carries no layout or
   * geometry consequences — the spinner row already has a variable-width verb.
   */
  private activeToolName: string | undefined;
  /** Root-session wait_for in flight; read only by the spinner's contextTip. */
  private rootWaitActive = false;
  /**
   * Owns the input caret's blink phase + timer. Started in arm() / resumeInput(),
   * stopped in disarm() / suspendInput(), reset-to-solid on each non-paste
   * keystroke. `caretVisible` (read by the frame renderer) reflects its phase.
   * @internal Relaxed from `private` for the lifecycle module (LifecycleHost).
   */
  readonly caretBlinkController: CaretBlinkController;
  /**
   * Monotonic LOGICAL-paint counter, bumped once per repaint REQUEST — both an
   * immediate {@link repaint} and a coalesced {@link scheduleRepaint} (whose
   * physical frame write is deferred to a microtask) increment it. Read by the
   * lifecycle keypress handler (`LifecycleHost.repaintCount`) to tell whether
   * dispatchKey already requested a paint this keystroke, so the caret-blink
   * un-hide repaint is issued only when nothing else painted — avoiding a double
   * frame on an off-phase keystroke. Counting the coalesced request here (not
   * just the physical write) is what keeps a deferred edit-paint registering as
   * "painted" for caret purposes, so a burst's non-leading keys don't each
   * trigger a spurious synchronous un-hide repaint. Plain counter; wraparound is
   * unreachable in a session (Number.MAX_SAFE_INTEGER frames).
   * @internal Relaxed from `private` for the lifecycle module (LifecycleHost).
   */
  repaintCount = 0;
  // Contract (same-tick keystroke repaint coalescing): a synchronous burst of
  // keypresses (rapid typing in one event-loop tick) must cost 2 physical frame
  // writes, not one-per-key. The FIRST edit-repaint in a tick paints
  // synchronously (leading edge — preserves every single-keystroke synchronous
  // write/getBuffer contract the test suite asserts); subsequent edit-repaints
  // in the SAME tick set `pendingTrailingRepaint` and coalesce into ONE trailing
  // paint fired on a queueMicrotask. `burstActive` marks that a microtask window
  // is open for the current tick; it is reset when that microtask drains. Only
  // the keystroke edit path (applyEdit → scheduleRepaint) coalesces — every
  // other caller (spinner tick, setOverlay, commitAbove, resize, mode
  // transitions, Ctrl+L, dropdown/ghost apply) calls repaint() directly and
  // stays synchronous. Any direct repaint() clears `pendingTrailingRepaint`
  // (buffer STATE is always mutated synchronously, so a direct paint of current
  // state supersedes a pending coalesced one). flushPendingRepaint() is the
  // synchronous escape hatch lifecycle points call to force the trailing paint
  // before an await; it is idempotent and a no-op once disarmed, so a stale
  // pending paint can never fire against a torn-down compositor. Both flags are
  // cleared by resetState() (disarm/rearm) so a stale burst window never
  // survives a lifecycle boundary.
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  pendingTrailingRepaint = false;
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  burstActive = false;
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  committing = false;
  /**
   * Set to `true` by `commitAbove` when a block is successfully committed
   * during the current arm cycle. Guards `growthDeficit` in `repaint()` so
   * evict-on-growth only fires when there IS committed transcript content
   * above the frame to protect. Without this gate the initial arm repaint
   * would set `prevTopRow` and then ANY frame growth (spinner appearing,
   * first overlay line) would trigger eviction of blank viewport rows,
   * jumping the user's transcript up on every chrome change. Reset by
   * `resetState()` so each arm cycle starts clean.
   */
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  hasCommitted = false;

  /**
   * Frame placement regime — controls whether the live frame bottom-pins to
   * the viewport floor or follows the cursor position (just below the banner).
   * Starts as `'cursor-follow'` so a fresh session's prompt renders right below
   * the welcome banner with no empty gap. Flipped to `'bottom-pinned'` by the
   * first `commitAbove` (committed-band-commit.ts) and reset back to
   * `'cursor-follow'` by `resetState()` for each arm cycle.
   *
   * See {@link import('./terminal-compositor.types.js').FramePlacementMode}.
   *
   * @internal Relaxed from `private` for the frame module (FrameHost).
   */
  placementMode: import('./terminal-compositor.types.js').FramePlacementMode = 'cursor-follow';

  // History: the committed-band re-pin closes the "weird gap" residual of PR
  // #557 — committed text painted above a tall frame was orphaned when the frame
  // collapsed beneath it. Full root-cause + design: docs/scrollback.md
  // ("Fixed: shrink gap (committed-band re-pin)").
  //
  // Invariant: committedBand is non-empty ONLY while committed content is
  // displayed in-viewport between `anchorRow` and the live frame top. It holds
  // the FULL contiguous on-screen committed run (not just the latest block) so
  // a collapse re-pins all of it adjacent to the frame. Set by commitAbove
  // Phase 3 (which merges the prior band with each new block); rows shifted on
  // evict-on-growth; capped at the anchor-floor→frame room and cleared once it
  // scrolls past the anchor floor and by resetState(). On SIGWINCH the band
  // content is PRESERVED (not cleared) so repositionCommittedBand() can re-pin
  // it at the new geometry; the old on-screen copy is erased via
  // pendingResizeErase (expand) or scrolled by the terminal (shrink). Rows are
  // 1-based screen positions; 0 means "unset". See repositionCommittedBand().
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  committedBand: string[] = [];
  // #540 axis-2 (retained logical source): per-physical-row provenance, index-
  // aligned 1:1 with committedBand (committedBandMeta.length === committedBand
  // .length, always). Each entry is the FULL pre-hard-wrap logical line that
  // physical row is a fragment of, plus an isHead flag marking a logical line's
  // first physical row (see BandRowMeta). committedBand stays POST-hard-wrap
  // physical rows for the LIVE band's one-terminal-row-per-entry math; this
  // retains the logical form the physical rows cannot reconstruct (a soft-wrap
  // break and a hard paragraph break are indistinguishable once flattened), so
  // the three scrollback-flush sites (committed-band-commit band-hold archive,
  // frame-preserve eviction, lifecycle flushPendingCommittedBand) can emit
  // LOGICAL lines — which the terminal soft-wraps and reflows cleanly on a
  // width change — instead of pre-wrapped physical rows that fragment
  // (docs/tui-resize-reflow.md, the width-resize-fragment-* PTY guards). Kept
  // in lockstep with committedBand at every mutation: reflow re-derives it,
  // commit Phase 3 merge/cap slices it in parallel, frame-preserve eviction
  // slices it in parallel. clearCommittedBand()/resetState() empty it.
  /** @internal Relaxed from `private` for the committed-band + frame + reflow modules. */
  committedBandMeta: BandRowMeta[] = [];
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  committedBandTopRow = 0;
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  committedBandBottomRow = 0;
  // The real (unpadded) frame top the LAST repaint() established, captured from
  // CupFrameRenderer.measure(frame, absoluteBottom).topRow — the exact physical
  // row Phase-2's repaint will reproduce. Unlike logUpdate.topRow (which reports
  // the transient shrink-PADDED top and reads LOWER than reality right after a
  // frame shrink), this is the geometry commitAbove's routing must use so
  // decideCommitMode computes fitsAboveFrame correctly. Using the stale padded
  // value routes a block that FITS into band-hold, which then overwrites
  // repositioned prior content without archiving it — the "two boxes + blank
  // void" streaming-table bug (see committed-band-commit.ts prevTopRow site +
  // terminal-compositor.commit-geometry.test.ts). 0 until the first repaint.
  /** @internal Relaxed from `private` for the frame + committed-band modules. */
  lastMeasuredFrameTop = 0;
  /** Real frame bottom row (targetBottomRow) of the last repaint; 0 until the
   *  first repaint. Read by content-hug commit geometry to measure how far the
   *  frame sits above the viewport floor. @internal */
  lastMeasuredFrameBottom = 0;
  /** Opt-in content-hug placement ({@link TerminalCompositorOptions.contentHug}). @internal */
  readonly contentHug: boolean;
  /** Content-hug: the band length Phase 3 of the IN-FLIGHT commit will leave,
   *  so the Phase-2 repaint positions the frame below the not-yet-painted
   *  rows. null outside a commit. See terminal-compositor.content-hug.ts. @internal */
  pendingContentRows: number | null = null;
  // Invariant: committedBandPaintedRows counts how many of committedBand's rows
  // are MATERIALIZED on the terminal right now — always the BOTTOM
  // committedBandPaintedRows rows (nearest the frame), since every paint site
  // (commitAbove Phase 3, repositionCommittedBand, preserveRowsBeforeFrameRender)
  // CUP-paints the band's suffix. The complementary PREFIX
  // committedBand.slice(0, length - committedBandPaintedRows) is PENDING: held
  // only in this in-memory model, never written to the terminal and never
  // archived to scrollback. The band-hold storage branch in commitAbove (taken
  // when a block is committed under a full-viewport overlay, newTopRow <= 1)
  // sets this to 0 — the whole block is pending until repositionCommittedBand
  // paints it on collapse. disarm() reads this to flush only the genuinely
  // unpainted prefix into scrollback before tearing down (the painted suffix is
  // already on screen, so re-emitting it would duplicate it). Always satisfies
  // 0 <= committedBandPaintedRows <= committedBand.length; reset to 0 by
  // clearCommittedBand() and (transitively) resetState().
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  committedBandPaintedRows = 0;
  // Content-hug archive-and-retain: count of LEADING committedBand rows already
  // in native scrollback (kept so a shrink can re-show them). Always 0 in
  // bottom-pinned mode; 0 <= value <= committedBand.length. Reset with the band.
  // Invariant + helpers: terminal-compositor.band-archived-prefix.ts.
  /** @internal Relaxed from `private` for the committed-band + frame + lifecycle modules. */
  committedBandArchivedPrefix = 0;
  // Memoization for terminal-compositor.band-reflow.ts's reflowCommittedBandToWidth:
  // records the (band-reference, paintedRows, width) triple the LAST reflow call
  // produced, so a steady-width repeat repaint (no commit, no resize since) skips
  // re-wrapping. Any real mutation of committedBand/committedBandPaintedRows
  // invalidates it automatically (see the Contract on reflowCommittedBandToWidth).
  // Reset to null by clearCommittedBand() and (transitively) resetState().
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  bandReflowCache: BandReflowCache | null = null;
  // Resize ghost-erase state. On SIGWINCH the immediate handler snapshots the
  // pre-resize on-screen footprint of the compositor (old live-frame rows +
  // committed-band rows) into `pendingResizeErase`; the next repaint physically
  // erases that band before painting the new geometry (see flushResizeGhostErase
  // and repaint()). `lastKnownRows` is the `stdout.rows` value as of the last
  // paint — it lets the handler tell an EXPAND (terminal freezes existing
  // content at its old absolute rows and opens blank rows below, orphaning the
  // old frame/band as ghosts) from a SHRINK (terminal scrolls content up, so
  // those absolute rows now address reflowed content and must NOT be erased).
  // Both are 1-based screen rows; reset on disarm via resetState().
  /** @internal Relaxed from `private` for the frame module (FrameHost). */
  lastKnownRows = 0;
  /**
   * The `stdout.columns` value as of the last repaint — used by the SIGWINCH
   * immediate handler to compute how many physical rows the pre-resize painted
   * content occupies after a narrowing reflow. With AFK_CENTER_CONTENT the
   * painted width of each row is `margin + content` (which can exceed the new
   * terminal width), so the on-screen footprint after reflow is taller than
   * `lastKnownRows - top` would suggest. 0 until the first repaint; reset on
   * disarm via resetState().
   * @internal Relaxed from `private` for the frame module (FrameHost).
   */
  lastKnownCols = 0;
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  pendingResizeErase: { top: number; bottom: number; origin?: 'width-only' | 'expand' } | null = null;
  /**
   * True while a CPR (Cursor Position Report, ESC[6n) reply is in-flight
   * after a tmux EXPAND SIGWINCH. Frame.repaint() skips the physical write
   * while this flag is set so the stale-row repaint cannot race the delta
   * correction applied once the CPR reply arrives.
   * @internal Relaxed from `private` for the lifecycle module (LifecycleHost).
   */
  cprPending = false;
  /**
   * Burst-tracking context for the "measure until quiescent" CPR algorithm.
   * Created when the first CPR of a burst is requested; cleared once the burst
   * resolves (quiescent reply, re-query cap, or timeout). See CprHost.cprBurst.
   * @internal Relaxed from `private` for the lifecycle module (LifecycleHost).
   */
  cprBurst: {
    dirty: boolean;
    originalExpectedRow: number;
    currentRows: number;
    growTotal: number;
    shrinkTotal: number;
    requeryCt: number;
    widthOnlyOrigin: boolean;
  } | null = null;
  // Invariant (F2 — fail-safe commit mode on stale geometry): set by the
  // SIGWINCH-immediate handler alongside logUpdate.resetGeometry() and cleared
  // only once the debounced post-resize repaint has re-established real
  // geometry (repositionCommittedBand ran against the new width/height). While
  // true, commitAbove's prevTopRow computation must NOT trust the
  // committedBandBottomRow+1 floor (committed-band-commit.ts) — that floor
  // reproduces the PRE-resize row number, which is stale-but-nonzero and would
  // defeat the prevTopRow<=1 band-hold safety fallback (BLOCKER-1,
  // commit-mode.ts), causing decideCommitMode to take the fits-path/
  // merge-then-cap branch against geometry that no longer describes the
  // screen — silently truncating the prior band as "already scrolled" rows
  // that never scrolled (DEFECT 2). See commitAbove's prevTopRow site.
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  bandGeometryStale = false;
  /**
   * Resize-specific geometry-stale flag — set ONLY by the SIGWINCH handler
   * (`handleResizeImmediate`, `handleDisarmWindowResize`), never by
   * `resumeInput()`.  Used by `preserveRowsBeforeFrameRender` to suppress
   * the legacy deficit-eviction path while a resize burst is in flight (#3212).
   * Cleared by `repositionCommittedBand` in parallel with `bandGeometryStale`.
   * @internal
   */
  resizeGeometryStale = false;
  // Stale-guard for endTurnFlush (lifecycle.ts): set true when a commit
  // lands (committed-band-commit.ts, alongside hasCommitted); cleared by
  // clearCommittedBand(). Prevents redundant lifecycle redraws when the
  // compositor state has not changed since the last flush. Mirrors the
  // bandGeometryStale guard pattern (commit-geometry.ts:109).
  /** @internal Relaxed from `private` for the lifecycle module (LifecycleHost). */
  lifecycleStateDirty = false;
  // True for the full duration of commitAbove (Phases 1–3). Suppresses the
  // shrink re-pin during the Phase-2 repaint — Phase 3 paints the band itself
  // and sets its rows, so re-pinning mid-commit would act on a stale band.
  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  commitInFlight = false;

  // One-shot hook consumed by the next scrollback write. See setCommitBarrier.
  private commitBarrier: (() => void) | null = null;

  private readonly debugCompositor: boolean = !!env.AFK_DEBUG_COMPOSITOR;

  // ── Ghost-text (inline suggestion) state ────────────────────────────────
  //
  // Invariant: `ghostEngine` and `ghostGetContext` are either both set or
  // both absent — they are populated together from `opts.suggest` in the
  // constructor and never mutated after that. `activeGhost` holds the most
  // recent suggestion accepted as display-ready; it is cleared whenever the
  // buffer changes in a way that would make the suggestion stale (no longer
  // a strict prefix of the new buffer) and populated asynchronously on
  // async Tier-2 resolve (guarded by buffer-identity check to prevent stale
  // renders). Both are cleared on disarm/resetState.
  /** @internal Relaxed from `private` — read by sibling free-function modules via Host interfaces. */
  readonly ghostEngine: SuggestEngine | undefined;
  /** @internal Relaxed from `private` — read by sibling free-function modules via Host interfaces. */
  readonly ghostGetContext: (() => SuggestContext) | undefined;
  /**
   * Currently active ghost string (the FULL candidate — buffer is a prefix of it).
   * @internal Relaxed from `private` — read/written by sibling free-function modules via Host interfaces.
   */
  activeGhost: string | null = null;

  /** Session-scoped ghost-text pause. Toggled by `/ghost off` / `/ghost on`. */
  ghostPaused = false;

  /** @internal Relaxed from `private` for the committed-band module (CommittedBandHost). */
  debugLog(stage: string, extra: Record<string, unknown> = {}): void {
    if (!this.debugCompositor) return;
    const t = process.hrtime.bigint();
    const kv = Object.entries(extra)
      .map(([k, v]) => {
        const s = typeof v === 'string' ? JSON.stringify(v.length > 60 ? v.slice(0, 57) + '...' : v) : String(v);
        return `${k}=${s}`;
      })
      .join(' ');
    process.stderr.write(`[compositor] t=${t} ${stage}${kv ? ' ' + kv : ''}\n`);
  }

  constructor(opts: TerminalCompositorOptions) {
    this.stdout = opts.stdout;
    this.stdin = opts.stdin;
    this.onCancel = opts.onCancel;
    this.onSoftStop = opts.onSoftStop;
    this.onBackground = opts.onBackground;
    this.onPauseInterrupt = opts.onPauseInterrupt;
    this.onShiftTab = opts.onShiftTab;
    this.onTaskView = opts.onTaskView;
    this.onOpenEditor = opts.onOpenEditor;
    this.onOpenOutputViewer = opts.onOpenOutputViewer;
    this.onCycleDiffCap = opts.onCycleDiffCap;
    // Normalize promptText to a buffer-aware function: string → constant
    // closure; function → use as-is; falsy → dim-chevron fallback.
    const promptOpt = opts.promptText;
    if (typeof promptOpt === 'function') {
      this.promptTextFn = promptOpt;
    } else if (typeof promptOpt === 'string') {
      this.promptTextFn = () => promptOpt;
    } else {
      const fallback = '  ' + palette.dim('⎯') + ' ';
      this.promptTextFn = () => fallback;
    }
    this.history = opts.history;
    this.autocompleteState = opts.autocompleteState;
    this.formatInputBuffer = opts.formatInputBuffer;
    this.scrollRegion = opts.scrollRegion;
    this.contentHug = opts.contentHug ?? false;
    this.spinnerController = new SpinnerController({
      captureMode: opts.captureMode ?? false,
      goblin: opts.goblinSpinner ?? false,
      onTick: () => this.repaint(),
      // Pull-based so the spinner reads the live verb during its existing frame
      // tick — no extra timer, no extra repaint path. Returns undefined when no
      // tool is in flight, which routes the spinner back to its flavour pool.
      // The verb is pre-resolved by InFlightToolTracker.currentVerb() so no
      // per-frame tool-name lookup is needed here.
      workVerb: () => this.activeToolName,
      contextTip: () => waitHintText({ waiting: this.rootWaitActive, queued: this.hasPendingSubmission() }),
    });
    // Caret blink defaults OFF: enablement (incl. reduced-motion) is resolved
    // by the interactive caller and passed as `caretBlink`, mirroring how the
    // spinner's motion gating is resolved caller-side (stream-renderer). This
    // keeps every direct/test construction free of an auto-started recurring
    // timer. captureMode suppresses the ticker even when enabled.
    this.caretBlinkController = new CaretBlinkController({
      enabled: opts.caretBlink ?? false,
      captureMode: opts.captureMode ?? false,
      intervalMs: opts.caretBlinkIntervalMs ?? DEFAULT_CARET_BLINK_INTERVAL_MS,
      onTick: () => this.repaint(),
    });
    this.onSubmit = opts.onSubmit;
    this.anchorRow = opts.anchorRow;
    this.declaredAnchorRow = opts.anchorRow;
    this.ghostEngine = opts.suggest?.engine;
    this.ghostGetContext = opts.suggest?.getContext;
  }

  isArmed(): boolean {
    return this.armed;
  }

  /**
  /**
   * Update the anchor row at runtime — see
   * {@link TerminalCompositorOptions.anchorRow}. Callers (typically the
   * surface that wraps this compositor) use this to install or replace
   * the safe ceiling after construction.
   *
   * Updates BOTH the working {@link anchorRow} (effective immediately)
   * AND {@link declaredAnchorRow} (the snapshot restored on rearm) so
   * the caller's most-recent explicit intent survives disarm/rearm
   * cycles on the same instance. This is distinct from the eviction
   * shift in {@link repaint}, which mutates only the working anchor —
   * a post-eviction value is per-cycle state, not declared intent.
   *
   * Passing `undefined` disables protection (legacy behavior — frame
   * grows to row 1 without evicting).
   */
  setAnchorRow(row: number | undefined): void { this.anchorRow = row; this.declaredAnchorRow = row; }

  /**
   * Temporarily yield stdin raw-mode and the keypress listener so an
   * external readline interface (e.g. `rl.question()` used by the
   * elicitation handler) can receive keystrokes cleanly. Body extracted
   * to terminal-compositor.lifecycle.ts — see {@link Lifecycle.suspendInput}.
   *
   * The compositor remains "armed" (armed=true) throughout — `resumeInput()`
   * restores the listener and raw mode without going through the full
   * arm/disarm cycle. Idempotent: calling when already suspended is a
   * no-op. Must be paired with a matching `resumeInput()`.
   */
  suspendInput(): void {
    Lifecycle.suspendInput(this);
  }

  /**
   * Restore the keypress listener and raw mode after a `suspendInput()`
   * call. Body extracted to terminal-compositor.lifecycle.ts — see
   * {@link Lifecycle.resumeInput}. Idempotent: calling when not suspended
   * is a no-op.
   */
  resumeInput(): void {
    Lifecycle.resumeInput(this);
  }

  /**
   * Install or clear the submission handler. The InputSurface uses
   * this to wire `surface.readLine()` to the compositor's Enter
   * pipeline without reconstructing the compositor.
   *
   * Passing `null` clears the handler — Enter then falls back to
   * the today-behavior (queue in streaming mode; no-op in idle mode
   * since there is no handler to resolve).
   */
  setOnSubmit(handler: ((payload: SubmissionPayload) => void) | null): void { Api.setOnSubmit(this, handler); }

  /**
   * Install or clear the cancel handler — see
   * {@link TerminalCompositorOptions.onCancel}. The persistent
   * InputSurface uses this to swap between `handleSigint` (idle) and
   * `() => session.interrupt()` (mid-stream) at turn boundaries.
   */
  setOnCancel(handler: (() => void) | null): void { Api.setOnCancel(this, handler); }

  /**
   * Read the currently-installed cancel handler. Used by borrow-style
   * consumers (e.g. {@link StreamRenderer}) to capture the owner's
   * onCancel before swapping in a per-skill closure, then restore the
   * captured handler at dispose time. Without this, a borrow that calls
   * `setOnCancel(null)` on dispose would clear the owner's handler too
   * (the owner installed it via the constructor, not via setOnCancel,
   * so there is no other path to recover it) — leaving the compositor
   * with `onCancel === undefined`, which silently no-ops Ctrl+C in idle
   * mode (terminal-compositor.ts:1106-1108).
   */
  getOnCancel(): (() => void) | undefined { return Api.getOnCancel(this); }

  /**
   * Install or clear the double-Esc rewind handler (the "edit a previous
   * message" trigger). Wired once by the persistent InputSurface at REPL arm
   * time; fired from `handleEscape` on a double-Esc at an empty idle prompt.
   */
  setOnRewindRequest(handler: (() => void) | null): void { Api.setOnRewindRequest(this, handler); }

  setOnIdleEscape(handler: (() => void) | null): void { Api.setOnIdleEscape(this, handler); }

  /**
   * Install or clear the input-mode transition handler — see
   * {@link onInputModeTransition}. Installed by the Ctrl+G output-viewer
   * callback on each open, to close that viewer on the next mode change.
   */
  setOnInputModeTransition(handler: (() => void) | null): void { Api.setOnInputModeTransition(this, handler); }

  /**
   * Install or clear the Ctrl+O "open $EDITOR" handler — see
   * {@link TerminalCompositorOptions.onOpenEditor}. Like Shift+Tab, the
   * persistent InputSurface installs this once at REPL start (the editor
   * handoff is REPL-global, not per-turn).
   */
  setOnOpenEditor(handler: (() => void) | null): void { Api.setOnOpenEditor(this, handler); }

  /**
   * Rent the input region to a picker overlay — see
   * {@link PickerController}. Body extracted to
   * terminal-compositor.input-mode.ts — see {@link InputMode.enterPickerMode}.
   *
   * @throws if a picker is already active (callers must `exitPickerMode`
   * before installing a new controller).
   */
  enterPickerMode(controller: PickerController): void { Api.enterPickerMode(this, controller); }

  /**
   * Exit picker mode and restore the previous input mode. Body extracted to
   * terminal-compositor.input-mode.ts — see {@link InputMode.exitPickerMode}.
   *
   * No-op when no picker is active (idempotent — safe to call from
   * cleanup paths that don't know whether `enterPickerMode` was reached).
   */
  exitPickerMode(): void { Api.exitPickerMode(this); }

  /**
   * Force a repaint while the picker is active. Body extracted to
   * terminal-compositor.input-mode.ts — see {@link InputMode.repaintPicker}.
   *
   * No-op when no picker is active (defence-in-depth — a late repaint
   * from a cancelled picker won't double-render the input row).
   */
  repaintPicker(): void { Api.repaintPicker(this); }

  /** Current terminal height used to size transient picker overlays. */
  terminalRows(): number { return Api.terminalRows(this); }

  /**
   * Transition input mode. Default is `'streaming'`; the persistent
   * InputSurface flips to `'idle'` between turns and back to
   * `'streaming'` at turn start. Body extracted to
   * terminal-compositor.input-mode.ts — see {@link InputMode.setInputMode}
   * for the full ordered-operation and flush-semantics invariants.
   */
  setInputMode(mode: CompositorInputMode): void { Api.setInputMode(this, mode); }

  /**
   * Current input mode. Surfaced for tests + the InputSurface idle
   * check. Body extracted to terminal-compositor.input-mode.ts —
   * see {@link InputMode.getInputMode}.
   */
  getInputMode(): CompositorInputMode { return Api.getInputMode(this); }

  /**
   * Acquire raw mode + keypress listener + resize subscribers and render
   * the first frame. Body extracted to terminal-compositor.lifecycle.ts —
   * see {@link Lifecycle.arm} for the full arm-ordering invariant and
   * SIGWINCH ghost-erase rationale.
   */
  async arm(): Promise<void> { assertGeometryConsistent('arm', this); return Lifecycle.arm(this); }

  /**
   * Stage 3 (#540 — single end-of-turn flush): commit the entire retained
   * committed band to native scrollback as one contiguous write at turn
   * finalization (geometry stable: overlay cleared, spinner off).
   *
   * Call this from the stream-renderer dispose() pipeline BEFORE {@link disarm},
   * after the overlay has been cleared and all commits have landed. This makes
   * `flushPendingCommittedBand` in `disarm()` a guaranteed no-op and ensures
   * all committed content reaches scrollback as a single contiguous block rather
   * than through the ad-hoc per-commit eviction paths. See
   * terminal-compositor.lifecycle.ts → {@link Lifecycle.endTurnFlush} for the
   * full contract and C1 (scrollback-is-append-only) safety proof.
   *
   * No-op when not armed, no logUpdate, or band is empty — safe to call
   * unconditionally in the dispose pipeline.
   */
  endTurn(): void {
    this.runCommitBarrier();
    Lifecycle.endTurnFlush(this);
  }

  /**
   * Release raw mode + keypress listener + resize subscribers, finalize
   * the frame, and reset state. Body extracted to
   * terminal-compositor.lifecycle.ts — see {@link Lifecycle.disarm} for
   * the drain-ordering and suggest-engine-dispose invariants.
   */
  disarm(): void {
    assertGeometryConsistent('disarm', this);
    this.runCommitBarrier();
    Lifecycle.disarm(this);
  }

  /**
   * Invariant (append-only scrollback ordering): an overlay producer that is
   * HOLDING content destined for scrollback (shown live first, committed
   * later) registers a barrier here. The compositor runs it exactly once,
   * before the next commitAbove / endTurn / disarm, so the held content
   * always lands in scrollback ABOVE anything committed after it was shown.
   * The barrier is cleared BEFORE it runs, so the barrier may itself call
   * commitAbove without recursing. Pass null to withdraw it (the holder
   * committed on its own). At most one barrier: setting replaces.
   */
  setCommitBarrier(fn: (() => void) | null): void {
    this.commitBarrier = fn;
  }

  private runCommitBarrier(): void {
    const barrier = this.commitBarrier;
    if (!barrier) return;
    this.commitBarrier = null;
    barrier();
  }

  setOverlay(text: string): void {
    // Skip the repaint when the overlay text is identical — at sustained
    // streaming rates (live-thinking chunks land ~50 Hz) the same text often
    // arrives back-to-back from upstream coalescing, and the spinner row,
    // input line, and dropdown each drive their own repaint paths when their
    // own state changes, so a no-op overlay write produces no visible delta.
    if (text === this.overlay) return;
    this.debugLog('setOverlay', { framesLen: text.length, anchorRow: this.anchorRow ?? null });
    this.overlay = text;
    this.repaint();
  }

  // ora's imperative cursor + linesToClear tracking collides with log-update's
  // region tracking when both run concurrently. The SpinnerController owns the
  // spinner state + frame ticker (80ms warm, 250ms idle); the compositor owns
  // the frame and pulls the spinner/tip rows from it at repaint time, so the
  // spinner row lives inside the same render frame and the race is eliminated. The TTY guard stays here
  // — the controller is terminal-agnostic and assumes an interactive surface.
  setSpinner(config: { enabled: boolean; rotateVerbEveryMs?: number }): void {
    if (!this.stdout.isTTY) return;
    this.spinnerController.set(config);
  }

  /**
   * Record the tool currently in flight so the spinner's verb can describe real
   * work instead of rotating random flavour words.
   *
   * Deliberately does NOT repaint: the spinner's existing frame tick picks the new
   * verb up on its next frame, and the caller (StreamRenderer) is already firing
   * a repaint for the same transition. Painting here too would add a second
   * frame write per tool event for no visible gain.
   *
   * Pass `undefined` on tool completion to fall back to the flavour pool.
   */
  setActiveToolName(toolName: string | undefined): void {
    this.activeToolName = toolName;
  }

  /** Root wait_for in-flight flag for the queue-to-stop hint. No repaint (same rationale as above). */
  setRootWaitActive(active: boolean): void {
    this.rootWaitActive = active;
  }

  // Committed-band lifecycle extracted to terminal-compositor.committed-band.ts
  // (free-functions-on-host). The band state (committedBand, *Row, commit-state
  // flags, pendingResizeErase) stays on this class because the resize/scrollback
  // test suite reaches into it; these delegators forward to the module.

  commitAbove(text: string): void {
    assertGeometryConsistent('commitAbove', this);
    // Held content (see setCommitBarrier) commits first, so it stays above
    // this text in scrollback.
    this.runCommitBarrier();
    // Materialize any pending coalesced keystroke frame FIRST: commitAbove
    // clears + re-tracks the live frame region, and the on-screen input line
    // must reflect the current buffer (not a mid-burst intermediate) before it
    // is captured/re-pinned. flushPendingRepaint is a no-op when nothing is
    // pending, so this is free on the common (non-typing) commit path.
    this.flushPendingRepaint();
    // Content centering (AFK_CENTER_CONTENT): centering is applied at PAINT
    // TIME (repositionCommittedBand, commitPhase3Band, scrollback flush),
    // NOT baked into the stored text. Baking margin spaces into the committed
    // band causes wrapping chaos on terminal resize (tmux split, window drag):
    // 40 padding spaces computed at 180 cols are still in every line after a
    // resize to 90 cols, eating half the width and triggering re-wrap havoc.
    // Storing raw (unpadded) content lets reflow and paint derive the correct
    // margin from the CURRENT width.
    CommittedBand.commitAbove(this, text);
  }

  /** @internal Relaxed from `private` for the frame module (FrameHost). */
  clearCommittedBand(): void {
    CommittedBand.clearCommittedBand(this);
  }

  /** @internal Counted handoff (issue #2382): forget the band model without erasing on-screen rows. */
  forgetCommittedBand(): void {
    CommittedBand.forgetCommittedBand(this);
  }



  /**
   * Physically erase the pre-resize on-screen footprint snapshotted by the
   * SIGWINCH immediate handler. Body extracted to
   * terminal-compositor.committed-band.ts — see {@link CommittedBand.flushResizeGhostErase}.
   *
   * @internal Relaxed from `private` for the frame module (FrameHost).
   */
  flushResizeGhostErase(): void {
    CommittedBand.flushResizeGhostErase(this);
  }

  /**
   * Forget geometry and committed output before a caller wipes the viewport
   * and homes the cursor. Does not repaint or tear down the arm cycle.
   */
  prepareForScreenWipe(): void {
    CommittedBand.resetCommittedBand(this);
    // The banner is gone even on a later re-arm: reset both anchor values.
    this.setAnchorRow(1);
    this.logUpdate?.resetGeometry?.();
  }

  /**
   * Re-pin the most-recent above-frame committed block so its bottom line stays
   * immediately above the live frame top after a repaint. Body extracted to
   * terminal-compositor.committed-band.ts — see {@link CommittedBand.repositionCommittedBand}.
   *
   * @internal Relaxed from `private` for the frame module (FrameHost).
   */
  repositionCommittedBand(
    desiredTopRow: number,
    preRenderFrameTop: number,
    targetBottomRow: number,
  ): void {
    CommittedBand.repositionCommittedBand(this, desiredTopRow, preRenderFrameTop, targetBottomRow);
  }

  /**
   * Snapshot the current buffer as submission-shaped text + the queued flag.
   * Body extracted to terminal-compositor.paste.ts — see {@link Paste.getBuffer}
   * for the placeholder-expansion semantics and the post-submit caution.
   */
  getBuffer(): { text: string; queued: boolean } { return Api.getBuffer(this); }

  /**
   * Number of messages queued for submission — typed + Entered during a
   * streaming turn and not yet drained. 0 between turns once the queue
   * empties. Surfaced for tests and any caller that wants to show queue depth.
   */
  getPendingCount(): number { return Api.getPendingCount(this); }

  /**
   * Snapshot of every queued message (FIFO, newline-joined) without
   * consuming the queue — `undefined` when nothing is queued or any queued
   * payload carries image attachments (those must drain as their own turn).
   * Paired with {@link dropQueued} for the Ctrl+B flush: peek, deliver, then
   * drop only once delivery is confirmed.
   */
  peekQueuedText(): QueuedAccess.QueuedSnapshot | undefined { return Api.peekQueuedText(this); }

  /** Whether a committed, undelivered, non-blank message is queued (tool yield contract). */
  hasPendingSubmission(): boolean { return Api.hasPendingSubmission(this); }

  reserveQueued(snapshot: QueuedAccess.QueuedSnapshot): void { Api.reserveQueued(this, snapshot); }

  releaseQueued(snapshot: QueuedAccess.QueuedSnapshot): void { Api.releaseQueued(this, snapshot); }

  /**
   * Drop the snapshotted queued messages after their text was delivered out-of-band.
   * Returns the number dropped. Maintains the `queued` mirror and clears the
   * post-ESC coalesce epoch — see the invariant on the underlying helper.
   */
  dropQueued(snapshot: QueuedAccess.QueuedSnapshot): number { return Api.dropQueued(this, snapshot); }

  /**
   * Snapshot the current attachment list. Returned array is a shallow
   * copy — callers can persist or mutate without affecting the
   * compositor's internal state. Empty when no bracketed-paste /
   * Ctrl+V probe has fired since the last submission.
   */
  getAttachments(): ImageAttachment[] { return Api.getAttachments(this); }

  /**
   * Whether the caret glyph is in its visible phase this frame. Read by the
   * frame renderer (RenderHost.caretVisible) to paint a solid vs. blanked
   * caret. Always true unless the caret-blink ticker is running and currently
   * in its off-phase. @internal Relaxed for the render module (RenderHost).
   */
  get caretVisible(): boolean {
    return this.caretBlinkController.visible;
  }

  // Body extracted to terminal-compositor.render.ts (free-functions-on-host).
  /** @internal Relaxed from `private` for the frame module (FrameHost). */
  renderInputLine(): string { return Api.renderInputLine(this); }

  /**
   * Recompute autocomplete candidates from the current buffer/cursor and
   * store results back into the shared AutocompleteState. Called on every
   * printable keypress, backspace, and left/right so the dropdown stays
   * consistent with the buffer content during the agent turn.
   */
  // Body extracted to terminal-compositor.autocomplete.ts (free-functions-on-host).
  /** @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost). */
  updateAutocomplete(): void { Api.updateAutocomplete(this); }

  /**
   * Update the active ghost text for the current buffer state. Body extracted
   * to terminal-compositor.ghost.ts — see {@link Ghost.updateGhost} for the
   * keystroke-path and stale-async-guard invariants.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  updateGhost(): void { Api.updateGhost(this); }

  /**
   * Ask the suggestion engine for an empty-prompt proposal for the turn now
   * starting. Fire-and-forget; safe to call when suggestions are disabled (it
   * no-ops). Body in terminal-compositor.ghost.ts.
   * @internal Called by InputSurface.readLine at the per-turn prompt handoff,
   * and only when that read opts in (`primePromptSuggestion: true`).
   */
  primePromptGhost(): void { Api.primePromptGhost(this); }

  /**
   * Drop a primed empty-prompt suggestion so it does not reappear (ESC at an
   * empty idle prompt). Returns true when a suggestion was actually dismissed.
   * Body in terminal-compositor.ghost.ts.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  dismissPromptGhost(): boolean { return Api.dismissPromptGhost(this); }

  /**
   * Render autocomplete dropdown rows for the compositor frame. Body extracted
   * to terminal-compositor.render.ts — see {@link Render.renderDropdownRows}
   * for the bottom-pinned row-ordering invariant.
   *
   * @internal Relaxed from `private` for the frame module (FrameHost).
   */
  renderDropdownRows(): string[] { return Api.renderDropdownRows(this); }

  /**
   * Render the selected-candidate `↳ <when-to-use>` hint row. Body extracted
   * to terminal-compositor.render.ts — see {@link Render.renderHintRow} for
   * the frame-height-stability invariant (always non-null while the dropdown
   * is open, so the row count stays constant across ↑/↓ navigation).
   *
   * @internal Relaxed from `private` for the frame module (FrameHost).
   */
  renderHintRow(): string | null { return Api.renderHintRow(this); }

  /**
   * Show/replace (or clear, with `null`) the transient mode notice row.
   * Returns false when disarmed so the caller can fall back to scrollback.
   */
  setModeNotice(text: string | null): boolean { return ModeNotice.setModeNotice(this, text); }

  /** @internal Public for sibling free-function modules (via Host interfaces) and test casts. */
  repaint(): void {
    assertGeometryConsistent('repaint', this);
    // Bump BEFORE painting so the lifecycle keypress handler's post-dispatch
    // comparison sees the increment from any repaint dispatchKey triggered.
    this.repaintCount++;
    // A direct (synchronous) paint always renders CURRENT state, which
    // supersedes any pending coalesced edit-paint — clear the pending flag so
    // the trailing microtask does not fire a redundant second frame.
    this.pendingTrailingRepaint = false;
    Frame.repaint(this);
  }

  /**
   * Coalescing entry point for the per-keystroke edit path (applyEdit). The
   * FIRST call in an event-loop tick paints synchronously (leading edge);
   * subsequent calls in the SAME tick defer to ONE trailing paint on a
   * microtask, so a burst of N keystrokes costs 2 physical frame writes instead
   * of N. See the Contract on {@link pendingTrailingRepaint}. Every logical
   * request bumps {@link repaintCount} (caret-blink coherence); only the leading
   * edge and the single trailing flush perform a physical {@link Frame.repaint}.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  scheduleRepaint(): void {
    // Logical paint request — always counted so the caret-blink un-hide check
    // in the lifecycle keypress handler treats a coalesced paint as "painted".
    this.repaintCount++;
    if (!this.burstActive) {
      // Leading edge: first edit-repaint this tick paints immediately, and we
      // open a microtask window that will flush any trailing paint at tick end.
      this.burstActive = true;
      this.pendingTrailingRepaint = false;
      Frame.repaint(this);
      queueMicrotask(() => {
        this.burstActive = false;
        this.flushPendingRepaint();
      });
      return;
    }
    // Subsequent edit-repaint in the same tick: mark dirty; the open microtask
    // window will paint the final frame once.
    this.pendingTrailingRepaint = true;
  }

  /**
   * Force the pending coalesced trailing repaint to fire NOW, synchronously.
   * Lifecycle points that must observe a current frame before yielding to an
   * await (mode transitions, commit, resize, teardown) call this so a deferred
   * edit-paint is not stranded behind the await. Idempotent (a no-op when
   * nothing is pending) and disarm-safe (a no-op once torn down), so a stale
   * pending paint can never render against a disarmed compositor.
   * @internal Public for the lifecycle/input-mode modules and test casts.
   */
  flushPendingRepaint(): void {
    if (!this.pendingTrailingRepaint) return;
    this.pendingTrailingRepaint = false;
    // Disarm-safety: never paint a torn-down compositor. Frame.repaint guards
    // on `armed` too, but clearing the flag above + this early return make the
    // cancellation explicit and keep the method a pure no-op post-disarm.
    if (!this.armed) return;
    // Physical paint of the already-counted trailing request — do NOT re-bump
    // repaintCount (the logical request was counted at scheduleRepaint time).
    Frame.repaint(this);
  }

  /**
   * Clear the terminal viewport and repaint the live frame (Ctrl+L binding).
   *
   * // Invariant: the physical erase MUST precede repaint(). log-update's
   * // CupFrameRenderer tracks the last rendered frame's top row; if repaint()
   * // fires before the erase, it will attempt to cursor-up to a stale row
   * // position on a screen that has already been cleared, producing garbled
   * // output. The sequence is: (1) reset log-update geometry so the next
   * // render() treats the screen as clean, (2) write the erase sequences to
   * // stdout, (3) call repaint() which then paints at the correct (0,0) origin.
   * // resetGeometry() is optional (absent on test stubs); if absent, the
   * // erase-then-repaint still works — CupFrameRenderer simply erases the
   * // stale ghost region before drawing. Mirrors reader.ts:566-576.
   * @internal Public for the input-dispatch module (KeyDispatchHost).
   */
  clearScreen(): void {
    // Step 1: drop tracked geometry so the next render starts from row 0.
    this.logUpdate?.resetGeometry?.();
    // Step 2: cursor home + erase entire screen (viewport only — no scrollback
    // wipe here, unlike the /clear slash command which also sends CSI 3J).
    this.stdout.write('\x1b[H\x1b[2J');
    // Step 3: repaint the live frame at the now-clean origin.
    this.repaint();
  }

  /**
   * Reset all per-cycle state back to its armed-cycle defaults (overlay, input,
   * paste/attachment, committed-band, resize ghost-erase, picker). Body extracted
   * to terminal-compositor.reset.ts — see {@link Reset.resetState} for the
   * per-field disarm/rearm invariants (working-anchor clear, ghost-not-engine,
   * and the clipboardInFlight + committed-band carve-outs).
   * @internal Relaxed from `private` for the lifecycle module (LifecycleHost).
   */
  resetState(): void {
    Reset.resetState(this);
  }

  /**
   * Apply a pure InputCore transition (clears queued, refreshes autocomplete +
   * ghost, repaints; no-op when the state reference is unchanged). Body extracted
   * to terminal-compositor.input-dispatch.ts — see {@link InputDispatch.applyEdit}
   * for the bracketed-paste per-character suppression guard.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  applyEdit(next: InputCoreState): boolean { return Api.applyEdit(this, next); }

  /**
   * Seed the editable input buffer with `text` (cursor at end), as if the
   * user had typed it. Used by the rewind reload-for-edit path
   * (`readLine({ initialBuffer })`) to load a discarded message back into the
   * prompt. Routes through {@link applyEdit} so autocomplete/ghost/repaint
   * refresh exactly like history recall (input-dispatch's `InputCore.seed`).
   */
  prefillInput(text: string): void { Api.prefillInput(this, text); }

  /**
   * Apply the currently highlighted dropdown candidate to the buffer. Body
   * extracted to terminal-compositor.autocomplete.ts — see
   * {@link Autocomplete.applyDropdownSelection}. Returns `true` when a
   * candidate was applied, `false` when the dropdown is closed/empty.
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  applyDropdownSelection(): boolean { return Api.applyDropdownSelection(this); }

  /**
   * Accept ghost text -- full or one word.
   *
   * Full accept (no arg / default): replace the buffer with the complete ghost,
   * clear the ghost, repaint. See {@link Ghost.applyGhostAccept}.
   *
   * Word accept: extend the buffer through the next word boundary, keep the
   * remaining ghost visible. See {@link Ghost.applyGhostWordAccept}.
   *
   * @internal Relaxed from `private` for the input-dispatch module (KeyDispatchHost).
   */
  applyGhostAccept(): boolean { return Api.applyGhostAccept(this); }
  applyGhostWordAccept(): boolean { return Api.applyGhostWordAccept(this); }

}
