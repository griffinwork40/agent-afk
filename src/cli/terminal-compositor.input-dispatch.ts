/**
 * Input dispatch — the ordered keypress guard-chain (`dispatchKey`) and its 12
 * leaf handlers (picker, bracketed-paste markers, ESC soft-stop, Ctrl+C
 * interrupt, Ctrl+V clipboard image, vertical nav / history recall, Enter,
 * Backspace, cursor/edit bindings, Ctrl+B background, Tab, printable) —
 * extracted from terminal-compositor.ts. Follows the free-functions-on-host
 * pattern used by the sibling paste/autocomplete/render/committed-band modules:
 * the TerminalCompositor owns all input state; these functions read and MUTATE
 * the narrow {@link KeyDispatchHost} slice it passes as `self`. No behavior
 * change — bodies are byte-for-byte moves with `this.` rewritten to `self.`,
 * the intra-cluster handler calls in `dispatchKey` made direct module calls,
 * and `Autocomplete.MAX_DROPDOWN_ROWS` imported as the bare named const.
 *
 * The handlers are pure leaves — only `dispatchKey` calls them, in a fixed
 * priority order that IS the input contract (see the Invariant in dispatchKey).
 * The class keeps a one-line `dispatchKey` delegator so the keypress listener
 * installed in `arm()` is unchanged; everything below moved here.
 */

import { InputCore, type InputCoreState } from './input-core.js';
import { isPrintableGrapheme } from './input/printable.js';
import { readClipboardImageProbe } from './input/clipboard-image.js';
import { MAX_DROPDOWN_ROWS } from './terminal-compositor.autocomplete.js';
import * as Paste from './terminal-compositor.paste.js';
import type { AutocompleteState } from './input/autocomplete-state.js';
import type { IHistoryRing } from './input/types.js';
import type { ImageAttachment } from './input/attachments.js';
import type { CompositorInputMode, KeyInfo, PickerController, SubmissionPayload } from './terminal-compositor.types.js';
import { handleOpenOutputViewer } from './terminal-compositor.input-dispatch.viewer-key.js';
import { handleOpenEditor } from './terminal-compositor.input-dispatch.editor-key.js';
import {
  handleEnter,
  handleBackspace,
} from './terminal-compositor.input-dispatch.enter.js';
import { handleCursorAndEdit } from './terminal-compositor.input-dispatch.cursor.js';
import { clearModeNoticeOnKey } from './terminal-compositor.mode-notice.js';
import { CPR_REPLY_RE } from './terminal-compositor.lifecycle.cpr.js';

/**
 * Max gap (ms) between the two Escapes of a double-Esc rewind trigger at an
 * empty idle prompt. Short enough that a deliberate double-tap registers but a
 * stray lone Esc followed much later by another does not.
 */
const DOUBLE_ESC_WINDOW_MS = 600;

/**
 * Narrowest TerminalCompositor state slice the input-dispatch functions touch.
 * Buffer/flag/paste fields are mutated in place; `repaint`/`applyEdit`/
 * `updateAutocomplete`/`applyDropdownSelection`/`applyGhostAccept` are class
 * methods the handlers call back into. Field mutability mirrors the writes the
 * handlers perform — e.g. `attachments` is reassignable (handleEnter clears it
 * with `= []`), `pasteStartCursor` is written (handlePasteMarkers), while
 * read-only collaborators (`history`, the `on*` handlers,
 * `autocompleteState`) keep a readonly reference (their objects are still
 * mutated/invoked through it).
 */
export interface KeyDispatchHost {
  /** Re-render the live frame synchronously. */
  repaint(): void;
  /**
   * Coalescing repaint for the per-keystroke edit path: leading edge paints
   * synchronously, subsequent same-tick edits defer to one trailing microtask
   * paint. See {@link TerminalCompositor.scheduleRepaint}.
   */
  scheduleRepaint(): void;
  /**
   * Clear the terminal viewport (erase entire screen + cursor home) and
   * repaint the live compositor frame. Used by the Ctrl+L binding.
   *
   * External constraint (ordered-operation invariant): the physical screen
   * erase must precede repaint() — if repaint fires first its cursor-math
   * is wrong relative to the cleared screen. Mirrors reader.ts:566-576.
   */
  clearScreen(): void;
  /** Apply a pure InputCore transition (clears queued, refreshes autocomplete/ghost, repaints). */
  applyEdit(next: InputCoreState): boolean;
  /** Recompute autocomplete dropdown state for the current buffer. */
  updateAutocomplete(): void;
  /** Refresh the active ghost suggestion for the current buffer (Tier-1 sync + Tier-2 async kick-off). */
  updateGhost(): void;
  /** Drop a primed empty-prompt suggestion; true when one was dismissed. */
  dismissPromptGhost(): boolean;
  /** Apply the highlighted dropdown candidate; false when the dropdown is closed/empty. */
  applyDropdownSelection(): boolean;
  /** Accept ghost text: full (applyGhostAccept) or one word (applyGhostWordAccept). */
  applyGhostAccept(): boolean;
  applyGhostWordAccept(): boolean;

  /** Whether the compositor holds raw mode + a keypress listener (dispatch gate). */
  readonly armed: boolean;
  /** Live input buffer state. */
  input: InputCoreState;
  /** Maintained mirror of `pendingSubmissions.length > 0` (renderer/getBuffer read it). */
  queued: boolean;
  /**
   * FIFO of messages typed + Entered mid-turn, awaiting drain. Enter (streaming
   * mode) pushes the committed buffer here; the idle flush shifts one per turn.
   */
  pendingSubmissions: SubmissionPayload[];
  /** Input mode — `'streaming'` | `'idle'` | `'picker'`. */
  readonly inputMode: CompositorInputMode;
  /** Active picker controller (non-null iff inputMode === 'picker'). */
  readonly pickerController: PickerController | null;

  /** Bracketed-paste burst guard (between `\x1b[200~` and `\x1b[201~`). */
  pasting: boolean;
  /** Buffer length snapshotted at bracketed-paste start. */
  pasteStartBufferLen: number;
  /** Insertion cursor snapshotted at bracketed-paste start. */
  pasteStartCursor: number;
  /** Side-table mapping placeholder id → original pasted content. */
  readonly pasteRegistry: Map<string, string>;

  /** Guard against concurrent osascript clipboard probes. */
  clipboardInFlight: boolean;
  /** Paint-clear notice surfaced when a clipboard probe found no image. */
  clipboardFailureMsg: string | null;
  /** Transient mode or copy-count notice; cleared by the next keystroke except Shift+Tab. */
  modeNotice: string | null;
  /** Image attachments accumulated this compose window (reassigned on submit). */
  attachments: ImageAttachment[];

  /** Autocomplete dropdown/ghost state — mutated in place; reference is readonly. */
  readonly autocompleteState?: AutocompleteState;
  /** Currently active ghost string (buffer is a prefix of it). */
  activeGhost: string | null;
  readonly ghostEngine: import('./terminal-compositor.types.js').SuggestEngine | undefined;
  /** History ring for ↑/↓ recall; reference is readonly. */
  readonly history?: IHistoryRing;

  /** Once-only soft-stop guard for ESC in streaming mode. */
  softStopped: boolean;
  /** Timestamp (ms) of the last Esc at an empty idle prompt — double-tap detection. */
  lastIdleEscAt: number;
  /**
   * Post-ESC coalesce epoch — armed at ESC soft-stop, held until the coalesced
   * redirect payload drains (authoritative field docs on the class in
   * terminal-compositor.ts). While true, handleEnter MERGES each new message
   * into {@link postEscPayload} rather than pushing a separate FIFO entry, so
   * post-ESC pokes fold into ONE next turn instead of stranding one-per-turn.
   */
  postEscCoalesce: boolean;
  /** Merge target for the {@link postEscCoalesce} epoch (by reference), or null before the first post-ESC Enter / after it drains. */
  postEscPayload: SubmissionPayload | null;
  /** Hard-abort flag set by Ctrl+C in streaming mode. */
  canceled: boolean;
  /** True while the turn is parked in a usage-limit pause — see {@link TerminalCompositor.paused}. */
  paused: boolean;

  /** Per-turn handlers (read + invoked; the class owns reassignment between turns). */
  readonly onCancel?: () => void;
  readonly onSoftStop?: () => void;
  readonly onBackground?: () => void;
  readonly onIdleEscape?: () => void;
  /** Double-Esc-at-empty-idle rewind handler — see {@link TerminalCompositor.onRewindRequest}. */
  readonly onRewindRequest?: () => void;
  /** Submitted-line-during-pause handler — see {@link TerminalCompositorOptions.onPauseInterrupt}. */
  readonly onPauseInterrupt?: () => void;
  readonly onShiftTab?: () => void;
  readonly onTaskView?: () => boolean;
  readonly onOpenEditor?: () => void;
  readonly onOpenOutputViewer?: () => void;
  readonly onCycleDiffCap?: () => void;
  /** Draft-emptied notification; see {@link TerminalCompositor.onInputCleared}. */
  readonly onInputCleared?: () => void;
  readonly onSubmit?: (payload: SubmissionPayload) => void;
  /**
   * True while a CPR reply is in-flight (tmux EXPAND delta correction).
   * dispatchKey() drops any keypress whose sequence matches the CPR reply
   * pattern (ESC[row;colR) as a belt-and-suspenders guard against readline
   * surfacing the CPR bytes as a keypress after the data-listener consumed
   * them too late.
   */
  readonly cprPending: boolean;
  /** Chord leader state: 'x' when Ctrl+X was pressed and we await the second key. */
  pendingChordKey: string | undefined;
}

/**
 * Apply a pure InputCore transition. If the state reference changed, refresh
 * autocomplete + ghost and repaint; otherwise it's a no-op (e.g. moveLeft at
 * 0). Returns whether the state reference changed.
 *
 * Editing the live buffer does NOT touch {@link KeyDispatchHost.pendingSubmissions}:
 * committed messages live in their own FIFO, independent of the in-progress
 * buffer. (Pre-multi-queue this cleared a `queued` flag because the buffer WAS
 * the single queued message; commit-on-Enter retired that coupling.)
 */
export function applyEdit(self: KeyDispatchHost, next: InputCoreState): boolean {
  if (next === self.input) return false;
  const cleared = self.input.buffer.length > 0 && next.buffer.length === 0;
  self.input = next;
  // During a bracketed-paste burst, suppress per-character work —
  // a 10KB paste would otherwise trigger 10K log-update frames AND
  // 10K detectTrigger scans. The paste end marker (`\x1b[201~`)
  // runs maybeTruncatePaste + one final repaint, which also picks
  // up any autocomplete state from the final buffer. Mirrors the
  // `pasting` guard in reader.ts and keeps multi-KB pastes responsive.
  if (self.pasting) return true;
  self.updateAutocomplete();
  // Ghost-text update: synchronous Tier-1 check + async Tier-2 kick-off.
  // Paste bursts already returned early above (the `if (self.pasting)`
  // guard), so this per-character ghost refresh never fires mid-paste —
  // it would be stale by paste end anyway.
  self.updateGhost();
  // Coalesce per-keystroke repaints: the first edit in an event-loop tick
  // paints synchronously (leading edge — buffer STATE is already mutated above,
  // so single-keystroke sync contracts hold); subsequent edits in the same tick
  // defer to ONE trailing microtask paint. A rapid-typing burst of N keys thus
  // costs 2 frame writes instead of N. Autocomplete/ghost state is updated
  // synchronously above regardless, so a coalesced frame always renders the
  // latest buffer + dropdown state.
  self.scheduleRepaint();
  // Last: the listener may resolve the pending read, so state must be settled.
  if (cleared) self.onInputCleared?.();
  return true;
}

export function dispatchKey(self: KeyDispatchHost, char: string | undefined, key: KeyInfo): void {
  if (!self.armed) return;

  // CPR-reply guard (belt-and-suspenders): drop any keypress that looks like
  // a Cursor Position Report reply (ESC[row;colR). The primary interception
  // happens in the `data` listener installed by requestCprAndApplyDelta, but
  // readline may have already buffered and parsed the bytes before that
  // listener could consume them — especially when cprPending is false (the
  // reply arrived after the timeout cleared the flag). Either way, a CPR
  // sequence must never reach the prompt as literal text.
  // CPR_REPLY_RE.test() is cheaper than parseCprReply() here: we only need
  // a boolean match, not the parsed row/col fields.
  if (CPR_REPLY_RE.test(key?.sequence ?? '')) return;

  // Any keystroke but Shift+Tab dismisses the mode notice (Shift+Tab replaces
  // it). Runs first so every handler below repaints without it.
  clearModeNoticeOnKey(self, key);

  // Invariant: key handling is a strictly ordered chain of guard
  // clauses. Each handler returns `true` the moment it consumes the
  // key (mirroring the original method's per-branch `return`), and the
  // ORDER of the calls below IS the input contract — picker first,
  // paste markers before Enter (so a mid-paste `\r` is not submitted),
  // modifier-aware navigation before plain arrows, etc. Reordering
  // these calls changes input semantics. Each handler carries the
  // ordering rationale for its own branch inline.
  if (handlePickerKey(self, char, key)) return;

  // Chord cancellation: if a chord leader is pending and the incoming key is NOT
  // the expected completion (Ctrl+X → 'x' already set, next key is not the second
  // key of the chord), clear it here — BEFORE any early-return handler consumes
  // the key — so Escape/Enter/Backspace/arrows always disarm a stale chord.
  // handleChordCtrlX still runs for the actual Ctrl+X press and the second key.
  if (self.pendingChordKey !== undefined) {
    const isChordCompletion =
      (self.pendingChordKey === 'x' && key?.name === 'd' && !key?.ctrl && !key?.meta) ||
      (key?.ctrl && key?.name === 'x'); // Ctrl+X itself — re-arms or passes through
    if (!isChordCompletion) {
      self.pendingChordKey = undefined;
      // fall through — the key still dispatches normally
    }
  }

  const sequence = key?.sequence ?? '';
  if (handlePasteMarkers(self, sequence)) return;
  if (handleEscape(self, key)) return;
  if (handleInterrupt(self, key)) return;
  if (handleClipboardImageKey(self, key)) return;
  if (handleVerticalNav(self, key)) return;
  if (handleEnter(self, key, sequence)) return;
  if (handleBackspace(self, key)) return;
  if (handleCursorAndEdit(self, key)) return;
  if (handleBackground(self, key)) return;
  if (handleOpenEditor(self, key)) return;
  if (handleOpenOutputViewer(self, key)) return;
  if (handleChordCtrlX(self, key)) return;
  if (handleTab(self, key)) return;
  handlePrintable(self, char, key);
}

function handlePickerKey(self: KeyDispatchHost, char: string | undefined, key: KeyInfo): boolean {
  // ── Picker mode short-circuit ────────────────────────────────────
  //
  // Invariant: while a picker is active, every keystroke MUST route to
  // the picker (Up/Down navigate, Space toggles, Enter confirms, Esc
  // cancels). The buffer + autocomplete + Enter/Esc defaults below
  // are all suppressed — the picker owns the input region for its
  // lifetime. Even bracketed-paste markers are swallowed (pasting
  // text into a picker is meaningless and would otherwise leak into
  // the hidden buffer for the next non-picker turn).
  //
  // The short-circuit MUST sit before any other branch so e.g. ESC
  // is not intercepted by the dropdown-dismiss path (the dropdown
  // is force-closed at enterPickerMode so it can't be open here,
  // but defence-in-depth: ordering is the contract).
  if (self.inputMode === 'picker' && self.pickerController) {
    self.pickerController.onKey(char, key);
    return true;
  }
  return false;
}

/**
 * Probe the clipboard for an image and attach it. One probe runs at a time,
 * so key repeats cannot spawn concurrent clipboard readers. When nothing is
 * attached, 'flag-missing' shows the reader's reason; 'silent' shows nothing
 * (a speculative probe alongside pasted text).
 */
function probeClipboardImage(self: KeyDispatchHost, onMissing: 'silent' | 'flag-missing'): void {
  if (self.clipboardInFlight) return;
  self.clipboardInFlight = true;
  readClipboardImageProbe().then((result) => {
    if (result.ok) {
      self.clipboardFailureMsg = null;
      self.attachments.push(result.attachment);
      self.repaint();
    } else if (onMissing === 'flag-missing') {
      self.clipboardFailureMsg = result.message;
      self.repaint();
    }
  }).catch(() => { /* ignore — best-effort clipboard probe */ })
    .finally(() => { self.clipboardInFlight = false; });
}

function handlePasteMarkers(self: KeyDispatchHost, sequence: string): boolean {
  // ── Bracketed paste markers ──────────────────────────────────────
  //
  // Most modern terminals send `\x1b[200~ ... \x1b[201~` around a
  // paste so the app can distinguish typed input from clipboard
  // content. Ported from reader.ts:380-430 — same image-detection
  // logic so Cmd+V on a clipboard image "just works": the paste
  // window arrives with zero characters (image bytes have no text
  // representation), and we speculatively probe the clipboard with
  // osascript to pull the image out.
  //
  // The non-empty paste branch also probes the clipboard — Finder's
  // copy puts both text and image on the pasteboard simultaneously,
  // so a "just text" paste shouldn't drop the image silently.
  if (sequence === '\x1b[200~') {
    self.pasting = true;
    self.pasteStartBufferLen = self.input.buffer.length;
    // Snapshot the cursor so the end marker can slice out the
    // pasted span. During paste, the cursor only advances (one
    // grapheme per inserted char + one per `\n`); nothing edits
    // chars before pasteStartCursor.
    self.pasteStartCursor = self.input.cursor;
    return true;
  }
  if (sequence === '\x1b[201~') {
    self.pasting = false;
    if (self.input.buffer.length === self.pasteStartBufferLen) {
      // Zero-char paste = image-only clipboard. Surface "no image"
      // notice if the probe finds nothing, since the user clearly
      // tried to paste SOMETHING.
      probeClipboardImage(self, 'flag-missing');
    } else {
      // Non-empty paste — collapse oversized pastes into a compact
      // `[Pasted text #N +M lines]` placeholder BEFORE the first
      // post-paste repaint so the user never sees the full multi-KB
      // span flash in the input row. The placeholder is plain text
      // in the buffer (cursor math works the usual way); the full
      // content rides in pasteRegistry and is re-expanded at submit.
      Paste.maybeTruncatePaste(self);
      // Recompute autocomplete against the post-paste buffer (which may
      // now hold a collapsed placeholder) BEFORE the single post-paste
      // repaint. applyEdit suppresses updateAutocomplete during the paste
      // burst and maybeTruncatePaste mutates self.input directly, so
      // without this a dropdown opened before the paste (e.g. a slash
      // menu) would render stale until the next keystroke.
      self.updateAutocomplete();
      self.repaint();
      // Speculatively probe in case Finder put both text AND image
      // on the pasteboard. Silent on miss; the text pasted normally,
      // no need to surface a clipboard error.
      probeClipboardImage(self, 'silent');
    }
    return true;
  }
  return false;
}

function handleEscape(self: KeyDispatchHost, key: KeyInfo): boolean {
  if (key?.name !== 'escape') return false;
  const ac = self.autocompleteState;
  // ESC: close dropdown if open. In streaming mode, fire soft-stop
  // (once-only per turn via `softStopped` guard) — ESC is the
  // user-recoverable stop that preserves already-completed work. In
  // idle mode, ESC is reserved for UI dismissal only.
  //
  // ESC vs Ctrl+C: both now stop a turn gracefully (Ctrl+C routes to
  // onCancel → handleSigint, whose in-turn branch triggers the SAME
  // soft-stop as ESC), but they reach it by different paths and Ctrl+C
  // additionally arms the "press again to exit" window so a second
  // Ctrl+C quits. ESC routes straight to `onSoftStop`; it does NOT arm
  // the exit window and does NOT touch `canceled`, so a lone ESC never
  // edges the REPL toward quitting. The `canceled` flag is only the
  // compositor's once-only guard for the Ctrl+C branch below; it is not
  // read by the turn handler (soft-stop vs completed-turn is decided by
  // the turn handler's `softStopRequested`, which BOTH paths now set).
  if (ac?.dropdownOpen) {
    // Dismiss dropdown and record the suppression signature so it
    // stays closed until the buffer changes. Do NOT `return` here:
    // ghost-text autocomplete repopulates `dropdownOpen` on nearly every
    // keystroke, so while the agent streams the dropdown is almost always
    // open at the moment the user hits ESC to stop it. Returning early
    // swallowed that ESC and forced a second press to reach the soft-stop
    // path below — the "double-press to cancel" bug. Falling through lets a
    // single ESC both dismiss the dropdown AND fire soft-stop in streaming
    // mode; the idle-mode guard on the next line still keeps ESC a pure
    // UI-dismissal when not streaming, and the `softStopped` once-only guard
    // still prevents a second ESC from re-firing onSoftStop.
    ac.suppressedSignature = `${self.input.cursor}:${self.input.buffer}`;
    ac.dropdownOpen = false;
    ac.candidates = [];
    self.repaint();
  }
  if (self.inputMode === 'idle') {
    if (self.onIdleEscape) {
      self.onIdleEscape();
      return true;
    }
    // Idle ESC is normally a pure UI-dismissal no-op. Exception: a DOUBLE Esc
    // at an EMPTY prompt opens the rewind picker ("edit a previous message").
    // Detect the double-tap here; a lone Esc just arms the window. A non-empty
    // draft disarms — ESC stays a no-op and leaves the typed text untouched
    // (same "graceful stop preserves the draft" contract as streaming mode).
    if (self.input.buffer.length === 0) {
      // ESC is the UI-dismissal key, and an empty-prompt suggestion is exactly
      // a UI element the user may want gone. Drop it in the ENGINE, not just
      // from `activeGhost` — the proposal is re-read on every edit that lands
      // at an empty buffer, so a ghost-only clear would resurface it on the
      // next keystroke-and-backspace. Does not consume the ESC: the double-tap
      // window below still arms, so Esc-Esc keeps opening the rewind picker.
      if (self.dismissPromptGhost()) self.repaint();
      const now = Date.now();
      if (
        self.lastIdleEscAt !== 0 &&
        now - self.lastIdleEscAt <= DOUBLE_ESC_WINDOW_MS
      ) {
        self.lastIdleEscAt = 0;
        if (self.onRewindRequest) self.onRewindRequest();
      } else {
        self.lastIdleEscAt = now;
      }
    } else {
      self.lastIdleEscAt = 0;
    }
    return true;
  }
  // Soft-stop: once-only per turn. Second ESC while streaming is
  // a no-op — the stream is already halting.
  if (self.softStopped) return true;
  // Contract: ESC soft-stop does NOT touch the submission queue or the live
  // buffer. Enter is the ONLY queue trigger. So:
  //   - Already-queued messages (pendingSubmissions, user pressed Enter):
  //     left untouched. They auto-submit as sequential turns via the
  //     idle-transition flush (setInputMode → idle), one payload per turn.
  //   - The live buffer (text the user only TYPED, no Enter): stays an
  //     editable draft. setInputMode never clears it, so the typed
  //     characters persist into the idle input row and wait for an explicit
  //     Enter. This is the "ESC with nothing submitted leaves what I typed
  //     in the input field" behavior.
  // We deliberately do NOT auto-commit a typed-but-unconfirmed buffer here:
  // committing it would fling it as a turn the user never submitted. Ctrl+C
  // (handleInterrupt below) follows the same no-auto-commit rule.
  self.softStopped = true;
  // Arm the post-ESC coalesce epoch. Unlike `softStopped` (cleared at the first
  // teardown → idle), this is held until the coalesced redirect payload drains,
  // so pokes typed AFTER teardown but before the redirect runs still merge in
  // (the residual the softStopped-window coalesce missed — the lone-"." symptom).
  // A fresh epoch starts with NO merge target: any pre-ESC payloads already on
  // the FIFO stay as their own entries (handleEscape contract — "already-queued
  // messages: left untouched"), and the first post-ESC Enter creates the target.
  self.postEscCoalesce = true;
  self.postEscPayload = null;
  if (self.onSoftStop) self.onSoftStop();
  return true;
}

function handleInterrupt(self: KeyDispatchHost, key: KeyInfo): boolean {
  // Ctrl+C → onCancel (= the REPL's handleSigint), in any mode. The
  // first/second-press dispatch lives in handleSigint:
  //   - 1st Ctrl+C during a turn = ESC soft-stop (stop cleanly, keep
  //     work, preserve the draft); 2nd within the exit window quits.
  //   - In idle, 1st arms the exit window, 2nd quits.
  // We deliberately do NOT auto-queue the buffer here (parity with ESC
  // soft-stop, handleEscape): a graceful stop must leave a typed-but-
  // unconfirmed buffer as an editable draft (queued stays as-is), not
  // fling it as a turn the user never submitted. `canceled` stays a
  // once-only guard so a flurry of presses inside ONE streaming turn
  // fires onCancel once; the second quit-press arrives in idle (the
  // turn ends on interrupt) where the guard does not apply.
  if (key?.ctrl && key?.name === 'c') {
    if (self.inputMode === 'idle') {
      if (self.onCancel) self.onCancel();
      return true;
    }
    if (self.canceled) return true;
    self.canceled = true;
    if (self.onCancel) self.onCancel();
    return true;
  }
  return false;
}

function handleClipboardImageKey(self: KeyDispatchHost, key: KeyInfo): boolean {
  // Ctrl+V: explicit "read clipboard image" — alternative to Cmd+V
  // for users on terminals where bracketed-paste is disabled or who
  // prefer the keyboard binding. Ported from reader.ts:464-479.
  // In-flight guard prevents concurrent osascript spawns from key
  // repeats. reader.ts's schedulePaint() is replaced here by a plain
  // self.repaint(): this paint fires from the clipboard probe's async
  // `.then` (its own event-loop turn, one probe at a time via the
  // in-flight guard), so there is no synchronous burst to coalesce — a
  // direct repaint is correct. (Per-keystroke TYPING repaints ARE
  // coalesced, but through applyEdit → scheduleRepaint, not this path.)
  if (key?.ctrl && key?.name === 'v') {
    probeClipboardImage(self, 'flag-missing');
    return true;
  }
  return false;
}

function handleVerticalNav(self: KeyDispatchHost, key: KeyInfo): boolean {
  const ac = self.autocompleteState;
  // Invariant: dropdown nav direction is coupled to the REVERSED render
  // order in renderDropdownRows() (terminal-compositor.render.ts), which
  // pins the input at the bottom and grows the dropdown UPWARD — so
  // candidate index 0 renders at the BOTTOM (closest to the input) and
  // higher indices ascend visually away from it. To make the arrow keys
  // move the highlight in the direction the user presses, ↑ must move the
  // selection toward HIGHER indices (visually up, away from input) and ↓
  // toward LOWER indices (visually down, toward input). That is why ↑
  // increments and ↓ decrements here — the inverse of a conventional
  // top-anchored list. If you "simplify" ↑ back to a decrement, navigation
  // becomes visually flipped again (↓ appears to move up). The history
  // fallbacks below (dropdown closed) keep their conventional mapping:
  // ↑ recalls older entries, ↓ advances to newer ones.
  //
  // ↑ / Ctrl+P: move the highlight UP the dropdown (higher index), or
  // recall history when the dropdown is closed.
  if ((key?.ctrl && key?.name === 'p') || key?.name === 'up') {
    if (ac?.dropdownOpen) {
      if (ac.selectedIndex < ac.candidates.length - 1) {
        ac.selectedIndex++;
        if (ac.selectedIndex >= ac.viewportStart + MAX_DROPDOWN_ROWS) {
          ac.viewportStart = ac.selectedIndex - MAX_DROPDOWN_ROWS + 1;
        }
        self.repaint();
      }
      return true;
    }
    // ↑ on an EMPTY buffer with queued messages: pull the most-recently
    // committed message (LIFO, newest first) back into the live buffer for
    // editing. Non-destructive successor to the old Backspace-dequeue — the
    // message returns as an editable draft (re-Enter re-commits it to the
    // FIFO) instead of being silently discarded. Gated on an empty buffer so
    // an in-progress draft is never clobbered; once the buffer is non-empty,
    // ↑ falls through to history navigation below.
    //
    // Seeds the EXPANDED `text` (not `displayText`): the pasteRegistry was
    // cleared when the message was committed, so a surviving placeholder
    // token would no longer expand on re-commit. Attachments snapshotted at
    // commit time are restored to the live list so re-Enter re-captures them.
    if (self.pendingSubmissions.length > 0 && self.input.buffer.length === 0) {
      const payload = self.pendingSubmissions.pop()!;
      // If this was the post-ESC epoch's merge target, clear the reference so
      // the next Enter treats the edited buffer as a FRESH payload (the `else
      // if (postEscCoalesce)` branch) instead of re-merging this stale, now-
      // popped text via the `idx < 0` defensive path. The epoch itself stays armed.
      if (payload === self.postEscPayload) self.postEscPayload = null;
      self.queued = self.pendingSubmissions.length > 0; // maintain the mirror
      self.attachments = [...payload.attachments];
      self.history?.resetRecall();
      self.applyEdit(InputCore.seed(payload.text));
      return true;
    }
    // History recall (↑) — only when history is wired in. Routes through
    // applyEdit() so the recalled buffer gets the same autocomplete refresh +
    // repaint as a typed edit. Committed messages in pendingSubmissions are
    // independent of buffer edits and untouched by history nav (commit-on-Enter
    // retired the old buffer-IS-the-queued-message coupling).
    if (self.history) {
      const recalled = self.history.back(self.input.buffer);
      if (recalled !== null) {
        self.applyEdit(InputCore.seed(recalled));
      }
    }
    return true;
  }

  // ↓ / Ctrl+N: move the highlight DOWN the dropdown (lower index, toward
  // the input — see the geometry Invariant on the ↑ branch above), or
  // advance history when the dropdown is closed.
  if ((key?.ctrl && key?.name === 'n') || key?.name === 'down') {
    if (ac?.dropdownOpen) {
      if (ac.selectedIndex > 0) {
        ac.selectedIndex--;
        if (ac.selectedIndex < ac.viewportStart) ac.viewportStart = ac.selectedIndex;
        self.repaint();
      }
      return true;
    }
    // History forward (↓) — only when history is wired in. Routes through
    // applyEdit() like the ↑ branch; committed messages in pendingSubmissions
    // are untouched by history nav.
    if (self.history) {
      const recalled = self.history.forward();
      if (recalled !== null) {
        self.applyEdit(InputCore.seed(recalled));
      }
    }
    return true;
  }
  return false;
}

function handleBackground(self: KeyDispatchHost, key: KeyInfo): boolean {
  // Ctrl+B → background ONE foreground target (agent, else Compose) of the
  // current turn. Streaming-mode only — there's no turn to background
  // between turns. Deliberately NO once-per-turn guard: each press is
  // forwarded so repeated presses in the same turn can move the next target
  // (agent, then Compose). The per-turn handler resolves the target and is a
  // no-op when nothing eligible is live; the target registries' claim-once
  // semantics make a repeated press on an already-moved target harmless.
  if (key?.ctrl && key?.name === 'b') {
    if (self.inputMode === 'idle') return true;
    if (self.onBackground) self.onBackground();
    return true;
  }
  return false;
}

function handleTab(self: KeyDispatchHost, key: KeyInfo): boolean {
  // Tab applies the highlighted dropdown candidate. When no dropdown is
  // open, Tab is swallowed (we deliberately do NOT insert a literal tab
  // into the buffer — matches reader.ts:769-772 behavior).
  //
  // Shift+Tab fires onShiftTab. The persistent InputSurface installs
  // this once at REPL start to toggle plan mode (reader.ts's historic
  // binding) — works in both idle and streaming modes since plan
  // mode is REPL-global, not turn-scoped.
  if (key?.name === 'tab' && key?.shift) {
    if (self.onShiftTab) self.onShiftTab();
    return true;
  }
  if (key?.name === 'tab') {
    // Precedence: dropdown first, mid-turn task view second, ghost third.
    // onTaskView returns true when it launched the view (running subagents
    // found), false when no subagents are running — in which case we fall
    // through to ghost-accept so Tab still works normally.
    if (!self.applyDropdownSelection()) {
      if (self.inputMode === 'streaming' && self.onTaskView) {
        if (!self.onTaskView()) self.applyGhostAccept();
      } else {
        self.applyGhostAccept();
      }
    }
    return true;
  }
  return false;
}

function handleChordCtrlX(self: KeyDispatchHost, key: KeyInfo): boolean {
  // ── Ctrl+X chord leader ──────────────────────────────────────────
  //
  // Ctrl+X acts as a chord leader: press Ctrl+X, then D in idle mode
  // to cycle the diff body-line cap (compact → expanded → full → compact).
  //
  // If Ctrl+X was already pressed and the next key is not D, the pending
  // chord is cleared and the key falls through to normal dispatch.
  // This matches GNU readline's chord semantics for Ctrl+X combos.
  //
  // Guard: Ctrl+X D fires ONLY in idle mode — the readline line-end binding
  // (Ctrl+E) is unaffected since we use Ctrl+X as leader, not Ctrl+E.
  if (key?.ctrl && key?.name === 'x') {
    self.pendingChordKey = 'x';
    return true; // consumed — awaiting second key
  }
  if (self.pendingChordKey === 'x') {
    self.pendingChordKey = undefined;
    if (key?.name === 'd' && self.inputMode !== 'streaming') {
      self.onCycleDiffCap?.();
      return true;
    }
    // Any other key after Ctrl+X: clear chord, fall through to normal dispatch.
    return false;
  }
  return false;
}

function handlePrintable(self: KeyDispatchHost, char: string | undefined, key: KeyInfo): void {
  // Ignore remaining nav/modifier combos that aren't cancel-combos.
  const ignored = ['tab', 'pageup', 'pagedown'];
  if (key?.name && ignored.includes(key.name)) return;
  if (key?.ctrl || key?.meta) return;

  // Printable: prefer `char`; fall back to key.sequence when char is absent
  // (some terminals emit only sequence for certain keys). isPrintableGrapheme
  // admits multi-UTF-16-unit emoji that the old `length === 1` test dropped.
  const printable =
    typeof char === 'string' && isPrintableGrapheme(char)
      ? char
      : typeof key?.sequence === 'string' && isPrintableGrapheme(key.sequence)
        ? key.sequence
        : null;
  if (printable !== null) {
    self.history?.resetRecall();
    self.applyEdit(InputCore.insert(self.input, printable));
  }
}
