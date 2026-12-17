/**
 * Types and constants extracted from terminal-compositor.ts.
 *
 * Kept in a separate file so the ~2 KB of interface declarations do not
 * clutter the stateful TerminalCompositor class. Everything here is
 * import-side-effect-free and has no dependency on `this` — pure
 * module-level declarations only, genuinely just types/consts (#826: the 7
 * function declarations that used to live here — formatElapsed,
 * eraseAndPaintRow, buildBandMeta, scrollbackFlushLines,
 * snapFlushCountToLogicalBoundary, buildScrollbackArchiveEscape,
 * formatTipRow — moved to terminal-compositor.scrollback.ts, which imports
 * {@link BandRowMeta} back from here as a type-only import. BandRowMeta
 * itself stays in this file because terminal-compositor.ts imports it
 * directly).
 */

import type { LoadingTip } from './loading-tips.js';
import type { ImageAttachment } from './input/attachments.js';
import type { AutocompleteState } from './input/autocomplete-state.js';
import type { IHistoryRing } from './input/types.js';
import type { SuggestEngine, SuggestContext } from './input/suggest.js';

export type { SuggestEngine, SuggestContext };

export interface LogUpdateFn {
  render: (content: string, targetBottomRow: number, anchorFloor?: number) => void;
  clear: (extraRows?: number) => void;
  done: () => void;
  /**
   * Optional accessor exposed by CupFrameRenderer. Returns the row where
   * the most-recently rendered frame's top sits, or 0 if no frame has
   * been rendered since the last clear. Used by `commitAbove`'s phase 3
   * to write the committed text at `topRow - lineCount..topRow - 1`
   * (immediately above the new live frame) so it's visible without
   * scrolling in addition to being preserved in scrollback by phase 1.
   */
  readonly topRow?: number;
  /**
   * Optional method exposed by CupFrameRenderer. Drops tracked previous-
   * frame coordinates so the next render() skips its erase pass and does
   * a fresh full-paint at current `stdout.rows`/`columns`. Wired to the
   * immediate (non-debounced) ResizeBus channel to invalidate geometry
   * synchronously on SIGWINCH — before any spinner tick or subagent
   * event in the 150ms debounce window can call repaint() with stale
   * coordinates.
   */
  resetGeometry?: () => void;
  /**
   * Optional method exposed by CupFrameRenderer. Predicts the physical top row
   * the next `render(content, targetBottomRow)` will use (after hard-wrapping
   * at `stdout.columns`), without rendering or mutating tracked state. Used by
   * `repaint()`/`repaintPickerFrame()` to size committed-band eviction + re-pin
   * against the PHYSICAL frame footprint rather than the logical line count,
   * which under-counts whenever a frame line soft-wraps (review #592). Absent on
   * test stubs — callers fall back to the logical line count.
   */
  measure?: (content: string, targetBottomRow: number) => { topRow: number; lineCount: number };
  /**
   * Optional one-shot override for the erase-loop ceiling in the next
   * `render()` call. When set, the erase pass covers old rows up to this
   * row (inclusive) instead of the new frame's `bottomRow`. The compositor
   * sets this before a repaint where `targetBottomRow` will shrink
   * (cursor-follow dropdown collapse) so the erase pass reaches the old
   * frame's full footprint. Consumed by `render()` after use.
   */
  setEraseBottomOverride?: (row: number) => void;
}

export interface KeyInfo {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

// Braille spinner frames from ora's `dots` preset.
export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

/**
 * Per-physical-row provenance for the committed band (#540 axis-2).
 *
 * `committedBand` holds POST-hard-wrap PHYSICAL rows — one terminal row per
 * entry — because the LIVE band's CUP/scroll row math needs exactly one
 * terminal row per array element (a wide logical line's wrapped tail must not
 * be "eaten" by the next commit's paint). But the pre-wrap LOGICAL form is not
 * reconstructible from those physical rows: a soft-wrap break and a hard
 * paragraph break are indistinguishable once flattened, so joining rows back
 * would fuse genuinely separate lines and a widen could never re-wrap them.
 *
 * We therefore retain the logical source PER PHYSICAL ROW, index-aligned 1:1
 * with `committedBand` (`committedBandMeta.length === committedBand.length`,
 * always). `logicalText` is the FULL logical line this physical row is a
 * fragment of; `isHead` marks the FIRST physical row of that logical line.
 * The 1:1 alignment makes every band mutation a parallel slice — the cap /
 * eviction / reflow paths that slice `committedBand` mirror the slice on the
 * meta with identical index math, so the retention can never desync even when
 * a slice lands mid-logical-line (the surviving continuation rows keep
 * `isHead:false`, which the scrollback-flush helper reads to emit them
 * verbatim rather than re-emitting the whole logical line — see
 * {@link scrollbackFlushLines}).
 *
 * The scrollback-flush sites consult this to emit LOGICAL lines (which the
 * terminal soft-wraps and can later reflow cleanly on a width change) instead
 * of the pre-hard-wrapped physical rows (which the terminal can only reflow
 * per-row → the width-resize fragmentation of #540). The LIVE band keeps using
 * the physical `committedBand` rows unchanged.
 */
export interface BandRowMeta {
  /** The full logical (pre-hard-wrap) line this physical row is a fragment of. */
  logicalText: string;
  /** True iff this is the FIRST physical row of its logical line. */
  isHead: boolean;
}

export interface SpinnerState {
  frameIndex: number;
  verb: string;
  nextVerbRotateAt: number;
  startedAt: number;
  /**
   * Snapshot of the tip pool, harvested at setSpinner-time. Frozen for the
   * lifetime of the spinner — re-harvesting per frame would race against
   * mid-turn registry mutations (plugin (re)loads) and isn't worth it; tips
   * are advisory and a few-second staleness is invisible.
   */
  tipPool: readonly LoadingTip[];
  /**
   * Currently-displayed tip. Computed on every tick via `selectTip` —
   * cheap, time-stable, and the tick is the only place we need to refresh
   * after warmup. Null until warmup elapses or while the pool is empty.
   */
  currentTip: LoadingTip | null;
}

/**
 * Minimal structural type for the DECSTBM guard supplied by StatusLine.
 * Mirrors the contract used in repl-renderer.ts. When provided, the
 * compositor wraps its `commitAbove` write so the `\n` produces a
 * scrollback-bound full-screen scroll rather than a sub-region scroll
 * that would silently discard displaced lines.
 */
export interface CompositorScrollRegionGuard {
  withFullScrollRegion<T>(fn: () => T): T;
  /** Returns the number of rows reserved below the scroll region (e.g. for BackgroundStatusBar). */
  getExtraRows(): number;
}

/**
 * Input mode controls how Enter resolves.
 *
 * - `'streaming'` (default) — Enter on a non-empty buffer COMMITS it to the
 *   pending-submission FIFO and clears the input so the next message composes
 *   fresh (multi-message type-ahead). Used by the agent-turn compositor where
 *   the user queues messages while the agent finishes; each drains as its own
 *   turn (see below).
 * - `'idle'` — Enter on a non-empty buffer fires `onSubmit(buffer)`
 *   immediately and clears the buffer. Used by the persistent
 *   InputSurface between turns (Stage 3b+) so the same compositor
 *   serves both phases without a disarm/rearm cycle.
 * - `'picker'` — the input region is rented out to a transient
 *   arrow-key picker (see {@link PickerController}). All keystrokes
 *   are routed to the picker's `onKey`; the input buffer is hidden
 *   and untouched until `exitPickerMode()` restores the previous
 *   `idle`/`streaming` mode. Used by `ask_question` choice/multi_choice
 *   elicitations to render an inquirer-style in-place selector.
 *
 * Transitioning to `'idle'` while the FIFO is non-empty drains ONE payload
 * via `onSubmit` (oldest first) — the "stream ended, your queued message just
 * auto-submitted" path. Each subsequent turn's end drains the next, so N
 * queued messages run as N sequential turns.
 *
 * `'idle' → 'streaming'` is a no-op transition (no flush).
 */
export type CompositorInputMode = 'idle' | 'streaming' | 'picker';

/**
 * Frame placement regime. Controls whether the live frame bottom-pins to the
 * viewport floor or follows the cursor position (just below the banner).
 *
 * - `'cursor-follow'` — fresh session, no committed content yet. The input
 *   prompt renders right below the banner (`anchorRow`) instead of at the
 *   viewport bottom, eliminating the large empty gap between the banner and
 *   the prompt. Dropdown / overlay grow downward from the prompt.
 *
 * - `'bottom-pinned'` — standard regime after the first `commitAbove`. The
 *   input stays at `absoluteBottom`; committed content and overlay grow
 *   upward into the viewport above it.
 *
 * - `'content-hug'` — opt-in replacement for `bottom-pinned`
 *   ({@link TerminalCompositorOptions.contentHug}). The frame sits directly
 *   below the committed content (`floor + committedBand.length`) and only
 *   bottom-pins once content + frame fill the viewport. Any unused rows lie
 *   BELOW the prompt, so a frame shrink never opens a blank gap between
 *   committed content and the prompt, and blank rows never reach scrollback.
 *   See terminal-compositor.content-hug.ts.
 *
 * Transition: `cursor-follow` → `bottom-pinned` (or `content-hug` when opted
 * in) fires once in `commitAbove` when `hasCommitted` first becomes `true`.
 * Reset to `cursor-follow` by `resetState()` so each arm cycle starts fresh.
 */
export type FramePlacementMode = 'cursor-follow' | 'bottom-pinned' | 'content-hug';

/**
 * Picker controller — supplied by `enterPickerMode()` to delegate
 * rendering and keystroke handling to a transient overlay.
 *
 * Invariant: while a picker is active (`inputMode === 'picker'`),
 * the compositor stops rendering its own input/buffer/dropdown rows
 * and ALL keystrokes are forwarded to `onKey`. The picker decides
 * what each keystroke means (Up/Down/Space/Enter/Escape, etc.) and
 * calls `repaintPicker()` on the compositor when its state changes.
 *
 * Contract:
 * - `renderRows()` returns the full set of lines the picker wants
 *   rendered in the input region. The compositor stacks them above
 *   the bottom row, replacing what would otherwise be the input
 *   line + dropdown + hint. Order: top of frame → bottom row.
 * - `onKey(char, key)` receives every raw keystroke. The picker is
 *   responsible for cancellation (Esc/Ctrl+C) and confirmation
 *   (Enter); the compositor never short-circuits these in picker
 *   mode. To exit, the picker calls `compositor.exitPickerMode()`.
 */
export interface PickerController {
  renderRows: () => readonly string[];
  onKey: (char: string | undefined, key: { name?: string; ctrl?: boolean; shift?: boolean; meta?: boolean; sequence?: string }) => void;
  /**
   * When true, the frame assembler skips band-width truncation for this
   * picker's rows. Required for two distinct cases:
   *
   * 1. Editable overlays (e.g. {@link ./render/text-input.ts#runTextInput}):
   *    rows embed an inline caret; truncating from the right hides the caret
   *    and all text after the cursor when the user types a long answer.
   *
   * 2. Pre-formatted viewers (e.g. bash-output-viewer): rows are already
   *    sized to the viewport and must not be clipped by a narrower band width.
   *
   * Absent / false for static pickers (choice lists) where truncation
   * prevents autowrap inside the content band.
   */
  skipBandTruncation?: boolean;
}

/**
 * Payload delivered to {@link TerminalCompositorOptions.onSubmit}.
 * Text + attachment array; mirrors the
 * {@link ./input/types.js#ReadWithAutocompleteResult} shape so callers
 * that migrate from `readWithAutocomplete` to the persistent
 * compositor can swap the data source without touching downstream
 * code that processes the submission.
 *
 * `text` is the canonical submission body — the string sent to the
 * model. When a bracketed paste was truncated into a placeholder, the
 * placeholder has been expanded back to the full pasted content in
 * `text`.
 *
 * `displayText` is the placeholder-preserving variant intended for the
 * scrollback echo. Only present when truncation actually happened;
 * absent on submissions that round-tripped without any paste
 * placeholders. Callers that don't differentiate (and the existing
 * majority that just want a single string) can use
 * `payload.displayText ?? payload.text`.
 */
export interface SubmissionPayload {
  text: string;
  displayText?: string;
  attachments: readonly ImageAttachment[];
}

export interface TerminalCompositorOptions {
  stdout: NodeJS.WriteStream;
  stdin: NodeJS.ReadStream;
  /**
   * Fires on ESC (streaming mode only) or Ctrl+C (any mode).
   *
   * Mode-dependent dispatch — see {@link CompositorInputMode}:
   *   - In `'streaming'` mode, ESC and Ctrl+C set `canceled = true`
   *     (once-only) + queue the buffer + fire onCancel. Used to
   *     interrupt the agent and capture the typed-but-not-submitted
   *     text as the next turn's seed.
   *   - In `'idle'` mode, only Ctrl+C fires (ESC is reserved for
   *     closing the dropdown). No once-only guard, no buffer queue —
   *     the persistent compositor must remain cancelable across
   *     many idle Ctrl+C presses (e.g. the REPL's
   *     "press Ctrl+C again to quit" affordance). The surface
   *     typically installs `handleSigint` here.
   */
  onCancel?: () => void;
  /**
   * Fires on ESC in `'streaming'` mode as a soft-stop signal — distinct
   * from `onCancel` (Ctrl+C / hard-abort path). Once-only per turn: a
   * second ESC press while streaming is ignored (guard `softStopped`).
   *
   * Semantics:
   *   - Halts the provider event stream cleanly (caller calls
   *     `session.interrupt()`).
   *   - Preserves already-completed tool calls in session state.
   *   - Renders "Stopped — work so far kept." via the compositor.
   *   - Does NOT set `canceled` — the turn is recoverable; next Enter
   *     starts a new turn in the same session.
   *
   * ESC in `'idle'` mode is NOT routed here — in idle, ESC only dismisses
   * the autocomplete dropdown (no-op if dropdown is closed).
   */
  onSoftStop?: () => void;
  onBackground?: () => void;
  /**
   * Fires when the user submits a line WHILE the turn is parked in a
   * usage-limit pause (`paused === true`). Distinct from `onSoftStop` so the
   * gentle "ending the wait" copy stays separate from the ESC stop notice.
   * The handler ends the provider's auto-resume wait (caller calls
   * `session.interrupt()`); the just-queued buffer then flushes as the next
   * turn via the same idle-transition path ESC uses. No-op outside a pause.
   */
  onPauseInterrupt?: () => void;
  /**
   * Fires on Shift+Tab. Replaces the historical reader.ts onShiftTab
   * binding (plan-mode toggle) so the persistent compositor offers
   * the same gesture across both idle and streaming phases.
   */
  onShiftTab?: () => void;
  /**
   * Fires on plain Tab during streaming mode when a task-view handler is
   * wired. Per-turn: installed at turn start when subagents are available,
   * cleared at turn end. Absent between turns so Tab retains its normal
   * autocomplete/ghost-accept behavior.
   */
  onTaskView?: () => boolean;
  /**
   * Fires on Ctrl+O — the "open $EDITOR" chord. Wired by the REPL to the
   * same handoff the /editor slash command runs: seed a temp file with the
   * current buffer, hand the terminal to $VISUAL/$EDITOR, and load the result
   * back into the input box on a clean exit (no auto-submit). The handler owns
   * the suspend/spawn/restore dance internally, so the compositor just fires
   * this and returns from dispatch. REPL-global (fires in idle mode where a
   * prompt is composed); absent on surfaces without an external editor handoff.
   */
  onOpenEditor?: () => void;
  /**
   * Ctrl+X D handler — cycle the body-line cap for future diff output through
   * compact → expanded → full → compact; existing scrollback is unchanged.
   * Wired at REPL-arm time by `surface-setup.ts`; absent without a tool lane.
   * The handler owns state mutation and the selected-state notice; dispatch fires it.
   * Only fired in idle mode (gated in input-dispatch).
   */
  onCycleDiffCap?: () => void;
  /**
   * Ctrl+G handler — open the in-TUI bash output viewer on the most recent
   * capture file. Wired at REPL-arm time by `surface-setup.ts`; absent on
   * surfaces that don't have a ToolLane (daemon, Telegram, non-TTY).
   * The handler owns the async picker lifecycle; dispatch just fires it.
   */
  onOpenOutputViewer?: () => void;
  /**
   * One-shot submission handler invoked when a message "submits" —
   * either immediately on Enter in `'idle'` mode, or deferred until
   * the mode transitions to `'idle'` (draining one queued payload,
   * oldest first) in `'streaming'` mode.
   *
   * Receives the text buffer plus any clipboard image attachments
   * collected via bracketed-paste / Ctrl+V during the submission's
   * compose window. Attachments are passed BY VALUE (frozen array
   * copy) so the handler can persist them past the compositor's
   * synchronous clear.
   *
   * Optional — when omitted, streaming-mode Enter still commits to the
   * pending-submission FIFO (observable via {@link getPendingCount} and the
   * `queued` flag from {@link getBuffer}), but nothing drains, since draining
   * requires a handler. The existing arm/disarm-per-turn callers in the repo
   * do not set this; only the persistent InputSurface installs it.
   */
  onSubmit?: (payload: SubmissionPayload) => void;
  /**
   * Prompt prefix rendered at the start of the input row.
   *
   * Accepts either:
   *   - a `string` — fixed for the compositor's lifetime (per-turn callers
   *     use this; the prompt only changes between turns and they
   *     reconstruct the compositor anyway).
   *   - a `(buffer: string) => string` — re-queried on every
   *     {@link renderInputLine} call with the live input buffer so prompt modes,
   *     plan-mode toggles, and model swaps reflect immediately. Zero-argument
   *     closures remain compatible because they may ignore the argument.
   *
   * Falsy / unset → dim chevron fallback (`'  ⎯ '`).
   */
  promptText?: string | ((buffer: string) => string);
  /**
   * When provided, ↑/Ctrl+P and ↓/Ctrl+N navigate history during the
   * agent turn, consistent with the between-turn prompt surface.
   */
  history?: IHistoryRing;
  /**
   * When provided, the compositor reads/writes this shared autocomplete
   * state so the dropdown is consistent across user-turn and agent-turn.
   * On each printable keypress the compositor re-derives candidates from
   * the current buffer and renders them inside the log-update frame below
   * the input row.
   */
  autocompleteState?: AutocompleteState;
  /**
   * When provided, the compositor passes pre-cursor and post-cursor
   * substrings of the input buffer through this function before rendering
   * the input line. Lets callers wire `colorizeInputBuffer(...)` (or any
   * other transformation) without coupling the compositor to the slash
   * registry or the colorizer module.
   *
   * The caret-position substring is rendered as an inverse-video block
   * separately and is NOT passed through this function — a slash token
   * straddling the cursor will not colorize until the cursor moves past
   * its tail. Matches the architect-pattern callback the user-turn render
   * path could reuse if it were ever rewritten on top of log-update.
   */
  formatInputBuffer?: (segment: string) => string;
  /**
   * When provided, `commitAbove` wraps its raw `stdout.write(text + '\n')`
   * in `scrollRegion.withFullScrollRegion(...)` so the scrollback-bound
   * write happens under full-screen scroll semantics instead of inside
   * the StatusLine's DECSTBM sub-region (which would silently drop
   * displaced lines on xterm/iTerm2/Apple Terminal).
   */
  scrollRegion?: CompositorScrollRegionGuard;
  /**
   * When true, suppress the spinner repaint loop (and any other
   * timer-driven repainter that would write to stdout in the background).
   * Used when stdout is being recorded by `script(1)` / `asciinema` and the
   * cursor-up + erase-line escapes from log-update survive as visible
   * bytes in the captured artifact. See `_lib/capture-mode.ts` for the
   * detection contract.
   *
   * Does NOT change the input-handling, scrollback-commit, or
   * state-transition-driven overlay paths — only the spinner ticker
   * and the caret-blink ticker (see {@link caretBlink}).
   * Default `false` (live-TTY behavior unchanged).
   */
  captureMode?: boolean;
  /**
   * Goblin-themed spinner (olive frames + goblin verb pool) while the agent
   * works. Default `false` — the interactive surfaces resolve
   * {@link goblinSpinnerEnabled} (opt-out via `AFK_GOBLIN_SPINNER=0`) and pass
   * it through to the {@link SpinnerController}; tests/non-interactive
   * constructions leave it off so the classic dim spinner is unchanged. Purely
   * cosmetic — no timer or row-budget impact.
   */
  goblinSpinner?: boolean;
  /**
   * Live narration pull for the spinner row (see SpinnerControllerOptions.narration).
   * Omitted = no narration slot; the spinner behaves exactly as before.
   */
  narration?: () => string | undefined;
  /**
   * Enable the blinking input caret (pulse on/off like a terminal cursor).
   * Default `false` — the caller that owns an interactive surface
   * (`InputSurface.armCompositor`) resolves
   * `detectCaretBlink() && !detectReducedMotion()` and passes it; tests and
   * non-interactive constructions leave it off, so no blink timer is ever
   * created (this is what keeps the existing compositor suite free of
   * auto-started recurring timers). When true, {@link captureMode} still
   * suppresses the ticker so recordings show a steady caret.
   */
  caretBlink?: boolean;
  /**
   * Blink half-period in ms (dwell time per on/off phase). Default 530 (the
   * classic terminal cursor cadence). Exposed mainly so tests can drive a tiny
   * interval; intentionally NOT surfaced as an env var.
   */
  caretBlinkIntervalMs?: number;
  /**
   * Upper-bound row protection for the live frame. When set, the compositor
   * treats rows `1..anchorRow-1` as containing pre-arm scrollback content
   * (welcome banner, update-notice, etc.) that must NOT be overwritten by
   * the CUP-positioned frame. When the frame would otherwise grow above
   * `anchorRow`, `repaint` evicts the deficit number of rows into terminal
   * scrollback (via DECSTBM-region `\n` writes) BEFORE rendering, and
   * shifts `anchorRow` upward to track the new safe ceiling.
   *
   * When omitted, behavior matches pre-fix semantics — frame is free to
   * grow up to row 1, overwriting whatever was painted above by callers
   * that bypassed `commitAbove` (e.g. raw `console.log` welcome banner).
   * Set by callers (`InputSurface.armCompositor`) that know what they
   * printed before arming.
   *
   * Mutable post-construction via {@link TerminalCompositor.setAnchorRow}.
   */
  anchorRow?: number;
  /**
   * Opt into `'content-hug'` placement after the first commit (instead of
   * `'bottom-pinned'`): the live frame follows the committed content and
   * bottom-pins only once the viewport is full. Default `false` (legacy
   * bottom-pinned). The interactive REPL enables it. See
   * terminal-compositor.content-hug.ts.
   */
  contentHug?: boolean;
  /**
   * When provided, the compositor wires in ghost-text (fish-shell-style
   * inline completion) for the input line.
   *
   * `engine` — a `SuggestEngine` (create with `createSuggestEngine()`).
   * The compositor calls `engine.getDeterministicGhost` synchronously on
   * every keystroke and `engine.getGhost` fire-and-forget for async Tier-2
   * suggestions. The engine is disposed in `disarm()`.
   *
   * `getContext` — a closure that returns the current `SuggestContext`
   * (model, cwd, history, etc.) re-evaluated at suggestion time. Keeps the
   * compositor decoupled from any specific config module — it only calls
   * `engine` methods and reads the injected context.
   *
   * When omitted (the default), ghost text is entirely disabled —
   * no new behaviour compared to before this field existed.
   */
  suggest?: {
    engine: SuggestEngine;
    getContext: () => SuggestContext;
  };
}
