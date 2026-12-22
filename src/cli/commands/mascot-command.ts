/**
 * `afk mascot` — render the AFK goblin mascot.
 *
 *   afk mascot              → full mascot (idle)
 *   afk mascot --state <s>  → idle | working | alert
 *   afk mascot --mini       → 3-row mini mascot
 *   afk mascot --frames     → animate the mini mascot (Ctrl+C to exit)
 *
 * @module cli/commands/mascot-command
 */

import type { Command } from 'commander';
import { palette } from '../palette.js';
import { renderMascotLines, mascotSuppressed, type MascotState } from '../mascot.js';
import {
  renderMiniMascotLines,
  miniMascotFrameCount,
  MINI_MASCOT_HEIGHT,
} from '../mascot-mini.js';

const STATES: readonly MascotState[] = ['idle', 'working', 'alert'];
const FRAME_INTERVAL_MS = 200;

interface MascotOpts {
  state: string;
  mini?: boolean;
  frames?: boolean;
}

function animate(state: MascotState): void {
  const count = miniMascotFrameCount(state);
  let frame = 0;
  const out = process.stdout;
  out.write('\x1b[?25l'); // hide cursor
  out.write(renderMiniMascotLines(state, frame).join('\n') + '\n');
  const timer = setInterval(() => {
    frame = (frame + 1) % count;
    out.write(`\x1b[${MINI_MASCOT_HEIGHT}A`);
    out.write(
      renderMiniMascotLines(state, frame)
        .map((l) => `\r\x1b[2K${l}`)
        .join('\n') + '\n',
    );
  }, FRAME_INTERVAL_MS);
  process.once('SIGINT', () => {
    clearInterval(timer);
    out.write('\x1b[?25h'); // restore cursor
    process.exit(0);
  });
}

export function registerMascotCommand(program: Command): void {
  program
    .command('mascot')
    .description('Render the AFK mascot')
    .option('-s, --state <state>', `Mascot state (${STATES.join('|')})`, 'idle')
    .option('--mini', 'Render the 3-row mini mascot')
    .option('--frames', 'Animate the mini mascot through all frames (Ctrl+C to exit)')
    .action((opts: MascotOpts) => {
      if (!STATES.includes(opts.state as MascotState)) {
        console.error(palette.error(`Unknown state "${opts.state}". Expected one of: ${STATES.join(', ')}`));
        process.exitCode = 1;
        return;
      }
      if (mascotSuppressed()) {
        console.log(palette.meta('Mascot is suppressed (terminal too narrow or NO_COLOR set)'));
        return;
      }
      const state = opts.state as MascotState;
      if (opts.frames) {
        animate(state);
        return;
      }
      const lines = opts.mini ? renderMiniMascotLines(state) : renderMascotLines(state);
      process.stdout.write(lines.join('\n') + '\n');
    });
}
