/**
 * Transient "✂ N chars" notice shown after a successful clipboard copy.
 *
 * Shared by /copy and /fork. Uses the compositor's notice row, which survives
 * repaints and is cleared by the next keystroke. No-op without an armed
 * compositor: both commands already print the copy result to scrollback.
 */

import { splitGraphemes } from '../display.js';
import { palette } from '../palette.js';
import type { SlashContext } from './types.js';

const COPY_MARK = '✂ ';

/**
 * Count the grapheme clusters in `text`.
 *
 * Uses `Intl.Segmenter` (via the shared `splitGraphemes` helper) so that emoji
 * and other multi-code-unit sequences count as one character, matching what the
 * user sees on screen rather than the UTF-16 unit count returned by `.length`.
 */
export function countGraphemes(text: string): number {
  return splitGraphemes(text).length;
}

/**
 * Format a grapheme count for display, e.g. `1234` → `"1,234"`.
 *
 * Both the transient notice and the permanent success line use this helper so
 * the number is formatted identically in both places (issue #6084 item 2).
 */
export function formatCopyCount(n: number): string {
  return n.toLocaleString();
}

/** Show the notice for `text`, which the caller has just copied successfully. */
export function showCopyCountNotice(ctx: SlashContext, text: string): void {
  const compositor = ctx.getCompositor?.();
  if (!compositor) return;
  // The row is shared with the Shift+Tab mode notice, the only explanation of
  // unrestricted mode. A /copy queued mid-turn runs without a keystroke, so it
  // can find that notice still unread: leave it. An older copy count is fair game.
  const current = compositor.modeNotice;
  if (current !== null && !current.includes(COPY_MARK)) return;
  compositor.setModeNotice(palette.dim(`${COPY_MARK}${formatCopyCount(countGraphemes(text))} chars`));
}
