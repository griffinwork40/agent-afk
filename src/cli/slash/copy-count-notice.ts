/**
 * Transient "✂ N chars" notice shown after a successful clipboard copy.
 *
 * Shared by /copy and /fork. Uses the compositor's notice row, which survives
 * repaints and is cleared by the next keystroke. No-op without an armed
 * compositor: both commands already print the copy result to scrollback.
 */

import { palette } from '../palette.js';
import type { SlashContext } from './types.js';

/** Show the notice for `text`, which the caller has just copied successfully. */
export function showCopyCountNotice(ctx: SlashContext, text: string): void {
  ctx.getCompositor?.()?.setModeNotice(palette.dim(`✂ ${text.length.toLocaleString()} chars`));
}
