/**
 * Recognizes the notes the harness adds to user-side messages between tool
 * rounds, so compaction does not carry them over as the user's own words.
 *
 * @module agent/providers/shared/harness-notes
 */
import { SOFT_DEADLINE_NOTE } from './soft-deadline.js';
import { ROUND_DELIVERY_NOTICE_PREFIX, WIND_DOWN_NOTE } from './tool-loop-cap.js';
import { VITALS_PREFIX } from './vitals.js';

/** One-line notes, known by how they start. */
const LINE_NOTE_PREFIXES = [VITALS_PREFIX, ROUND_DELIVERY_NOTICE_PREFIX];

/**
 * True when `text` is nothing but a harness note. Text that only begins with
 * one counts as the user's: carrying a note needlessly is safer than dropping
 * what the user said, and that also covers a note missing from this list.
 */
export function isHarnessNote(text: string): boolean {
  if (text === WIND_DOWN_NOTE || text === SOFT_DEADLINE_NOTE) return true;
  return !text.includes('\n') && LINE_NOTE_PREFIXES.some((prefix) => text.startsWith(prefix));
}
