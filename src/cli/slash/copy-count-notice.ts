/**
 * Transient "✂ N chars" notice shown after a successful clipboard copy.
 *
 * Shared by /copy and /fork. Uses the compositor's notice row, which survives
 * repaints and is cleared by the next keystroke. No-op without an armed
 * compositor: both commands already print the copy result to scrollback.
 */

import { palette } from '../palette.js';
import type { SlashContext } from './types.js';

const COPY_MARK = '✂ ';

/** Show the notice for `text`, which the caller has just copied successfully. */
export function showCopyCountNotice(ctx: SlashContext, text: string): void {
  const compositor = ctx.getCompositor?.();
  if (!compositor) return;
  // The row is shared with the Shift+Tab mode notice, the only explanation of
  // unrestricted mode. A /copy queued mid-turn runs without a keystroke, so it
  // can find that notice still unread: leave it. An older copy count is fair game.
  const current = compositor.modeNotice;
  if (current !== null && !current.includes(COPY_MARK)) return;
  compositor.setModeNotice(palette.dim(`${COPY_MARK}${text.length.toLocaleString()} chars`));
}
