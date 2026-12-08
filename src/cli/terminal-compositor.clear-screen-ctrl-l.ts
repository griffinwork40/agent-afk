/**
 * Ctrl+L clear-screen — `clearScreen`, extracted from terminal-compositor.ts
 * (free-functions-on-host pattern; see sibling lifecycle/frame/paste modules).
 * The class owns all state; this function clears only the narrow
 * {@link ClearScreenHost} slice. No behavior change — the body is a
 * byte-for-byte move with `this.` rewritten to `self.`.
 */

import type { LogUpdateFn } from './terminal-compositor.types.js';

/**
 * Narrowest TerminalCompositor state slice {@link clearScreen} needs.
 * `logUpdate` is optional (absent on test stubs); `stdout` and `repaint` are
 * the terminal write path and frame-renderer entry point respectively.
 */
export interface ClearScreenHost {
  logUpdate: LogUpdateFn | null;
  stdout: { write(s: string): unknown };
  repaint(): void;
}

/**
 * Clear the terminal viewport and repaint the live frame (Ctrl+L binding).
 *
 * Invariant: the physical erase MUST precede repaint(). log-update's
 * CupFrameRenderer tracks the last rendered frame's top row; if repaint()
 * fires before the erase, it will attempt to cursor-up to a stale row
 * position on a screen that has already been cleared, producing garbled
 * output. The sequence is: (1) reset log-update geometry so the next
 * render() treats the screen as clean, (2) write the erase sequences to
 * stdout, (3) call repaint() which then paints at the correct (0,0) origin.
 * resetGeometry() is optional (absent on test stubs); if absent, the
 * erase-then-repaint still works — CupFrameRenderer simply erases the
 * stale ghost region before drawing. Mirrors reader.ts:566-576.
 */
export function clearScreen(self: ClearScreenHost): void {
  // Step 1: drop tracked geometry so the next render starts from row 0.
  self.logUpdate?.resetGeometry?.();
  // Step 2: cursor home + erase entire screen (viewport only — no scrollback
  // wipe here, unlike the /clear slash command which also sends CSI 3J).
  self.stdout.write('\x1b[H\x1b[2J');
  // Step 3: repaint the live frame at the now-clean origin.
  self.repaint();
}
