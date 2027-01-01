/**
 * handleKeypress — key-event dispatcher for readWithAutocompleteTty.
 *
 * Routes over the full key taxonomy in priority order:
 *   bracketed-paste markers → control sequences → navigation/editing →
 *   submit/abort → printable characters.
 *
 * Sub-concerns extracted into sibling modules:
 *   - Paste / clipboard:        {@link ./reader.keypress.paste.ts}
 *   - Navigation/editing:       {@link ./reader.keypress.nav.ts}
 *   - Submit/tab (Enter, Tab):  {@link ./reader.keypress.submit.ts}
 *
 * Invariant: no closure over `let` bindings from readWithAutocompleteTty.
 * All mutable state is threaded through `ReaderState`; all immutable
 * dependencies come through `KeypressCtx`.
 */

import { isPrintableGrapheme } from './printable.js';
import { handlePasteStart, handlePasteEnd, handleCtrlV } from './reader.keypress.paste.js';
import { handleNavKey, writeEofOutput } from './reader.keypress.nav.js';
import { handleReturnKey, handleTabKey } from './reader.keypress.submit.js';
import {
  enterReverseSearch,
  handleReverseSearchKey,
} from './reader.reverse-search.js';
import { InputCore } from '../input-core.js';
import { isCprSequence } from './emit-keypress.js';
import { parseSgrMouseSequence, isSgrMouseSequence, isLeftButtonPress } from './mouse-decode.js';
import { buildVisualPositionMap } from './echo.js';
import type { ReaderState } from './reader.state.js';
import type { RepaintCtx, repaint as _repaint, schedulePaint as _schedulePaint } from './reader.repaint.js';
import type { applySelection as _applySelection } from './reader.selection.js';
import type { KeyInfo, ReadWithAutocompleteOpts } from './types.js';

/** Callbacks wired to the promise resolution / rejection paths. */
export interface KeypressCallbacks {
  onSubmit(): void;
  onAbort(err: Error): void;
  /** Ctrl+D on an empty buffer resolves with empty text (not a rejection). */
  onEof(): void;
}

/** Full context required by handleKeypress. */
export interface KeypressCtx {
  opts: ReadWithAutocompleteOpts;
  stdout: NodeJS.WriteStream;
  /**
   * The stdin stream that readline is decoding keypress events from.
   * Threaded explicitly so `isCprSequence` can scope its guard check to the
   * same stream the compositor armed the guard on, rather than hardcoding
   * `process.stdin`.
   */
  stdin: NodeJS.ReadableStream;
  repaintCtx: RepaintCtx;
  callbacks: KeypressCallbacks;
  /** Burst detection window in milliseconds. */
  pasteWindowMs: number;
  /**
   * Whether mouse click-to-position is enabled for this read. Sourced from
   * `opts.mouseNav`. Threaded here so `handleKeypress` can drop all SGR mouse
   * sequences when mouse reporting is off (they must never reach the printable
   * path regardless).
   */
  mouseNav: boolean;
}

/**
 * Process a single keypress event emitted by `readline.emitKeypressEvents`.
 */
/**
 * Map a terminal (1-based col, 1-based row) click position to the nearest
 * grapheme-boundary buffer index.
 *
 * Contract: uses `buildVisualPositionMap` — the same measurement path as
 * `visualCursorPos` — so the column mapping is consistent with the repaint
 * layer. The click row is 1-based and terminal-absolute; we subtract the
 * prompt's row offset (derived from `prevStatusRows`) to get the 0-based
 * visual row within the buffer block. A click outside the buffer block
 * (row < 0 or row > totalRows) returns `null` so the caller can ignore it.
 */
function clickToBufferIndex(
  clickCol1: number,
  clickRow1: number,
  buffer: string,
  promptVisibleLen: number,
  cols: number,
  prevStatusRows: number,
): number | null {
  // Convert 1-based terminal coords to 0-based visual coords within the
  // buffer block. We do not know the absolute terminal row of the prompt, so
  // we use the relative click-row offset: if the click is on the same row as
  // the prompt start (row offset 0) it maps to visual row 0, etc.
  // Because we cannot know the absolute prompt row without a CPR, we treat the
  // click row as relative to the current cursor row: only row 0 (same row as
  // where the cursor currently is within the block) is supported when the
  // buffer fits on one visual row.  For a fully general multi-row mapping we
  // would need a CPR; this implementation handles the common single-row case
  // correctly and falls back to ignoring out-of-range row clicks.
  const map = buildVisualPositionMap(buffer, promptVisibleLen, cols);
  const targetRow = clickRow1 - 1 - prevStatusRows; // 0-based within block
  const clickCol = clickCol1 - 1; // 0-based column

  if (targetRow < 0 || targetRow > map.totalRows) return null;

  // Find the buffer index on `targetRow` whose column is closest to `clickCol`,
  // leftmost wins on ties. Walk all indices (including buffer.length).
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i <= buffer.length; i++) {
    if (map.rowAt[i] !== targetRow) continue;
    const dist = Math.abs(map.colAt[i]! - clickCol);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best === -1 ? null : best;
}

export function handleKeypress(
  char: string | undefined,
  key: KeyInfo,
  st: ReaderState,
  kCtx: KeypressCtx,
  repaintFn: typeof _repaint,
  schedulePaintFn: typeof _schedulePaint,
  applySelectionFn: typeof _applySelection,
): void {
  const { opts, stdout, stdin, repaintCtx, callbacks, pasteWindowMs, mouseNav } = kCtx;

  // SGR mouse guard: drop ALL mouse sequences before any other check so they
  // never reach the printable path. When mouseNav is enabled, also handle
  // left-button presses for click-to-position. This guard fires regardless of
  // mouseNav so that stray mouse sequences (e.g. from a terminal that emits
  // them by default) are silently absorbed rather than corrupting the buffer.
  const sequence = key?.sequence ?? '';
  if (isSgrMouseSequence(sequence)) {
    if (mouseNav) {
      const ev = parseSgrMouseSequence(sequence);
      if (ev !== null && isLeftButtonPress(ev)) {
        const cols = stdout.columns || 80;
        const idx = clickToBufferIndex(
          ev.col,
          ev.row,
          st.input.buffer,
          repaintCtx.promptVisibleLen,
          cols,
          st.prevStatusRows,
        );
        if (idx !== null) {
          st.input = InputCore.moveTo(st.input, idx);
          repaintFn(st, repaintCtx);
        }
      }
    }
    return;
  }

  // CPR keypress guard (Gap 2 — #3206): drop a late CPR reply that slipped
  // through after the compositor's per-request data listener timed out.
  // isCprSequence returns true only while the guard is armed (a CPR was
  // recently expected or just timed out) AND the sequence matches the CPR
  // reply pattern — so ordinary F3/Ctrl+F3 keypresses are unaffected outside
  // that narrow window.  See emit-keypress.ts for the F3 disambiguation note.
  // `stdin` comes from KeypressCtx so the guard check is scoped to the exact
  // stream the compositor armed the guard on (eliminating the prior implicit
  // coupling to process.stdin).
  if (isCprSequence(stdin, sequence)) return;

  // Track timing for burst detection (for fallback when bracketed paste is unavailable).
  const now = Date.now();
  const inBurst = (now - st.lastKeypressAt) < pasteWindowMs;
  st.lastKeypressAt = now;

  // Bracketed paste markers.
  if (sequence === '\x1b[200~') { handlePasteStart(st); return; }
  if (sequence === '\x1b[201~') { handlePasteEnd(st, repaintCtx, repaintFn, schedulePaintFn); return; }

  // Ctrl+C
  if (key?.ctrl && key?.name === 'c') {
    if (opts.onSigint) { opts.onSigint(); } else { callbacks.onAbort(new Error('SIGINT')); }
    return;
  }

  // Ctrl+D: EOF only when buffer is empty. Resolves (not rejects) with empty text.
  if (key?.ctrl && key?.name === 'd') {
    if (st.input.buffer.length === 0) {
      writeEofOutput(st, stdout);
      callbacks.onEof();
      st.prevBufferRows = 0;
    }
    return;
  }

  // Ctrl+V: paste image from clipboard.
  if (key?.ctrl && key?.name === 'v') { handleCtrlV(st, repaintCtx, schedulePaintFn); return; }

  // Ctrl+R: reverse incremental history search.
  // If the modal is already active, `handleReverseSearchKey` cycles to the next
  // older match. If not, activate the modal now.
  if (key?.ctrl && key?.name === 'r') {
    const entries = opts.history?.getEntries?.() ?? [];
    if (!st.reverseSearch.active) {
      enterReverseSearch(st.reverseSearch, st);
    }
    // Delegate — this will cycle to the next match (or do nothing if no history).
    handleReverseSearchKey(char, key, st.reverseSearch, st, entries, repaintCtx, repaintFn);
    return;
  }

  // While reverse-search is active, route all keys through the search handler.
  // The handler returns false only for Enter (accept+submit) and Ctrl-C (abort)
  // — in those cases fall through to let the outer dispatcher handle them.
  if (st.reverseSearch.active) {
    const entries = opts.history?.getEntries?.() ?? [];
    const consumed = handleReverseSearchKey(char, key, st.reverseSearch, st, entries, repaintCtx, repaintFn);
    if (consumed) return;
    // Key was not consumed (Enter or Ctrl-C) — fall through to normal handling.
  }

  if (key?.name === 'escape') {
    if (st.ac.dropdownOpen) {
      // Pin the dismissal to the current (buffer, cursor) signature so
      // repaint() leaves the menu closed even though detectTrigger still
      // matches (e.g. `/ship ` ends in whitespace and triggers the flag
      // menu unconditionally). Any subsequent edit or cursor move
      // invalidates the signature and re-arms autocomplete.
      st.ac.suppressedSignature = `${st.input.cursor}:${st.input.buffer}`;
      st.ac.dropdownOpen = false;
      st.ac.candidates = [];
      repaintFn(st, repaintCtx);
    }
    return;
  }

  // Navigation and editing bindings (arrow keys, Ctrl+A/E/B/F/P/N/W/U/K/X/L,
  // Alt+B/F, backspace, delete). Returns true when consumed.
  if (handleNavKey(key, st, stdout, repaintCtx, repaintFn, opts.history)) return;

  // Enter/Return: submit, soft-newline, backslash-continuation, paste-through.
  if (handleReturnKey(key, sequence, st, opts, inBurst, callbacks, repaintFn, schedulePaintFn, applySelectionFn, repaintCtx)) return;

  if ((key?.shift && key?.name === 'tab') || key?.sequence === '\x1b[Z') {
    opts.onShiftTab?.();
    return;
  }

  // Tab: dropdown accept / ghost-accept for mid-sentence slash tokens.
  if (key?.name === 'tab') {
    handleTabKey(st, repaintFn, applySelectionFn, repaintCtx);
    return;
  }

  // Printable char: prefer `char` (arg 1), fall back to key.sequence.
  // isPrintableGrapheme (shared with the compositor's handlePrintable)
  // admits multi-UTF-16-unit emoji that the old `length === 1` test
  // silently dropped on this fallback path.
  const noModifier = !key?.ctrl && !key?.meta;
  const printable =
    noModifier && typeof char === 'string' && isPrintableGrapheme(char)
      ? char
      : noModifier && typeof key?.sequence === 'string' && isPrintableGrapheme(key.sequence)
        ? key.sequence
        : null;
  if (printable !== null) {
    st.input = InputCore.insert(st.input, printable);
    opts.history?.resetRecall();
    // Suppress repaint while pasting; end marker will trigger full repaint
    if (!st.pasting) {
      if (inBurst) { schedulePaintFn(st, repaintCtx); } else { repaintFn(st, repaintCtx); }
    }
  }
}
