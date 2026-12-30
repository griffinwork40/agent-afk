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
 *
 * Split on all line separators that the `m` flag treats as line boundaries:
 * \n (LF), \r (CR), \r\n (CRLF), U+2028 (LS), U+2029 (PS). Rejoin with \n so
 * the stored content is normalised to LF — the only separator the reader
 * splits on (#6091).
 */
export function escapeFieldValue(value: string): string {
  return value
    .split(/\r\n|\r|\u2028|\u2029|\n/)
    .map((line, i) => (i > 0 && KEY_LINE_RE.test(line) ? ` ${line}` : line))
    .join('\n');
}
