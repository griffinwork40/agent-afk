/**
 * Render card for the network-retry tier's "waiting for connectivity" pause.
 *
 * Matches the visual style of {@link usageLimitBox} (warning-colored border,
 * bold chip) so the two pause cards look consistent in the REPL.
 *
 * @module cli/render/network-pause-box
 */

import { displayWidth } from '../display.js';
import { getTerminalWidth } from '../terminal-size.js';
import { palette } from '../palette.js';
import { maxInnerBoxWidth } from './utils.js';
import { drawBox } from './box.js';

/**
 * Render a "Network error — waiting for connectivity" pause card.
 *
 * @param opts.attempt   - 1-based retry attempt count (shown in copy).
 * @param opts.maxAttempts - Total attempts allowed before giving up.
 * @param opts.waitDeadline - Absolute deadline for the whole retry sequence.
 */
export function networkPauseBox(opts: {
  attempt: number;
  maxAttempts: number;
  waitDeadline: Date;
}): string {
  const { attempt, maxAttempts, waitDeadline } = opts;

  const deadlineStr = waitDeadline.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  const bodyLines: string[] = [
    'Network error — waiting for connectivity.',
    '',
    `Retrying automatically with backoff (attempt ${attempt} of ${maxAttempts}).`,
    `Will give up at ${deadlineStr} if connectivity is not restored.`,
    '',
    'Or act now:',
    '  \u2022 Press Enter to retry immediately',
    '  \u2022 Type  /model <name>  to switch model/provider',
    '  \u2022 Press Esc to stop waiting',
  ];

  const chip = ' Network paused ';
  const maxContentW = bodyLines.reduce((m, l) => Math.max(m, displayWidth(l)), 0);
  const rawInner = Math.max(40, displayWidth(chip), maxContentW) + 4;
  let innerW = Math.min(rawInner, Math.min(getTerminalWidth() - 4, 100));
  innerW = Math.min(innerW, maxInnerBoxWidth());

  return drawBox(bodyLines, {
    border: palette.warning,
    title: 'Network paused',
    width: innerW,
    padding: 2,
  });
}
