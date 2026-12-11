/**
 * cup-frame-renderer.escapes.ts
 *
 * Pure escape-sequence constants and builder functions for CUP-based frame
 * rendering. All exports are side-effect-free string producers — no state,
 * no I/O.
 */

// ---------------------------------------------------------------------------
// Synchronized output — supported by xterm/iTerm2/Apple Terminal. Wrapping a
// frame write in these escapes prevents visible tearing when rendering multiple
// lines in a single operation.
// ---------------------------------------------------------------------------
export const SYNC_START = '\x1b[?2026h';
export const SYNC_END = '\x1b[?2026l';

// ---------------------------------------------------------------------------
// CUP: absolute cursor position. Rows and columns are 1-based.
// ---------------------------------------------------------------------------
/** Build a CUP (Cursor Position) escape to move the cursor to (row, col). */
export const cup = (row: number, col: number): string => `\x1b[${row};${col}H`;

// ---------------------------------------------------------------------------
// Erase: clear an entire line without moving the cursor.
// ---------------------------------------------------------------------------
/** Erase entire line at the current cursor position (cursor does not move). */
export const ERASE_LINE = '\x1b[2K';

// ---------------------------------------------------------------------------
// Cursor visibility — avoids a direct dep on cli-cursor (which is only a
// transitive dep under log-update and not directly accessible under pnpm's
// strict hoisting). The escape codes are stable VT100/xterm sequences.
// ---------------------------------------------------------------------------
export const CURSOR_HIDE = '\x1b[?25l';
export const CURSOR_SHOW = '\x1b[?25h';

// ---------------------------------------------------------------------------
// Cursor save/restore — the single source of truth for the form afk emits.
//
// External constraint (Apple Terminal / DEC VT spec): emit DECSC/DECRC
// (`ESC 7` / `ESC 8`), never the SCO pair `CSI s` / `CSI u`. Terminal.app
// ignores `CSI u` after `CSI r` homes the cursor, so StatusLine.stop() left
// the cursor at row 1 and the shell prompt erased the screen. DECSC/DECRC is
// the VT100 form (ansi-escapes picks it for Terminal.app too). It also saves
// SGR, charset and origin mode; every pair here only paints between save and
// restore, so nothing relies on rendition persisting past the restore. Pairs
// must never nest: xterm and tmux share one save slot with `CSI s`.
// ---------------------------------------------------------------------------
export const CURSOR_SAVE = '\x1b7';
export const CURSOR_RESTORE = '\x1b8';
