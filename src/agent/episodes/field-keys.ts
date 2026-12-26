/**
 * Field keys of the stored episode text, shared by its writer and parser.
 *
 * @module agent/episodes/field-keys
 */

/** Keys that open a `key: value` line in stored episode content. */
export const EPISODE_FIELD_KEYS = [
  'goal', 'approach', 'outcome', 'pivots', 'decisions',
  'open', 'files', 'tags', 'branch', 'narrative', 'synthesized',
] as const;

const KEY_LINE_RE = new RegExp(`^(?:${EPISODE_FIELD_KEYS.join('|')}):`);

/**
 * Prefix one space to any continuation line that would read as a new field, so
 * a pasted prompt containing e.g. `files: x` cannot replace the real files
 * line. Every other line is kept verbatim.
 */
export function escapeFieldValue(value: string): string {
  return value
    .split('\n')
    .map((line, i) => (i > 0 && KEY_LINE_RE.test(line) ? ` ${line}` : line))
    .join('\n');
}
