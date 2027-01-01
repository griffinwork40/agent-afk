/**
 * The titled rule that marks where automatic compaction replaced history.
 * Same form as the resume banner (`  ─── Resuming session (N turns) ───`).
 *
 * @module cli/render/compaction-rule
 */

import { displayWidth, truncateDisplayWidth } from '../display.js';
import { palette } from '../palette.js';
import { getTerminalWidth } from '../terminal-size.js';
import { capToMeasure, contentBand } from './measure.js';

const FULL = { open: '  ─── ', close: ' ───' };
/** Used only when the first segment does not fit inside {@link FULL}. */
const COMPACT = { open: '  ─ ', close: ' ─' };

/**
 * Widest a committed rule may be. One column short of the content band: a glyph
 * in the terminal's last column leaves a pending wrap that some terminals
 * mishandle. The band margin itself is painted by the compositor.
 */
function ruleBudget(): number {
  return capToMeasure(contentBand(getTerminalWidth()).width - 1);
}

/**
 * Fit `segments` (most important first) into one unstyled rule of at most
 * `maxWidth` display columns.
 *
 * Contract: segments are dropped whole, from the right. The first is never
 * dropped: when it alone is too wide the dashes shrink to one per side, and
 * after that the text is cut with an ellipsis.
 */
export function fitCompactionRule(segments: readonly string[], maxWidth: number): string {
  for (let count = segments.length; count > 0; count--) {
    const rule = FULL.open + segments.slice(0, count).join(' · ') + FULL.close;
    if (displayWidth(rule) <= maxWidth) return rule;
  }
  const first = segments[0] ?? '';
  const room = maxWidth - displayWidth(COMPACT.open + COMPACT.close);
  const rule = COMPACT.open + truncateDisplayWidth(first, Math.max(1, room)) + COMPACT.close;
  return truncateDisplayWidth(rule, maxWidth);
}

/** The dim rule, fitted to the current terminal. */
export function compactionRule(segments: readonly string[], maxWidth: number = ruleBudget()): string {
  return palette.dim(fitCompactionRule(segments, maxWidth));
}
