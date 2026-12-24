/**
 * Model-facing persistent-mode instructions. Own wording (not copied from any
 * vendor prompt). Contains only the FIXED per-turn deadline — never a ticking
 * "now" — so it changes only when the mode toggles or a new turn starts.
 *
 * @module agent/persistent/prompt
 */

import type { PersistentModeState } from './state.js';

export const PERSISTENT_INSTRUCTIONS = [
  '<persistent-mode>',
  'Persistent mode is on. The user wants this request carried through to the end, even if that takes hours.',
  '- Keep going until the goal is actually met. Check your own results, and when an approach stalls, try a different one.',
  '- When you are waiting on something slow outside your control (CI, builds, deploys, long jobs), call `clock_sleep` and then check again. Do not end your turn just to wait.',
  '- Use `send_user_message` for progress updates or answers the user should see now; it does not end your turn.',
  '- When you are finished, or cannot proceed without the user, call `persistent_done` with status `complete` or `blocked`, then give your final answer. If you end your turn without calling it you will be asked to continue.',
  '- Persistence gives you time, not extra authority. Stay inside what the user asked for. Before anything irreversible, external, or outside that scope, ask with `send_user_message` and carry on with work that does not depend on the answer.',
  '- `clock_curr_time` reports the current time and how much time is left.',
].join('\n');

/** The block for the current turn, or null when the mode is off / no turn deadline yet. */
export function buildPersistentPromptBlock(state: PersistentModeState | undefined): string | null {
  if (state === undefined || !state.isOn()) return null;
  const turn = state.turn();
  const deadline = turn !== undefined
    ? `Persistent-mode deadline: ${new Date(turn.deadlineMs).toISOString()}.`
    : 'Persistent-mode deadline: set when the next user turn starts.';
  return `${PERSISTENT_INSTRUCTIONS}\n${deadline}\n</persistent-mode>`;
}
