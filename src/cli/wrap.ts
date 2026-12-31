/**
 * Word-wrap helper that preserves ANSI escape sequences.
 *
 * Thin wrapper around `wrap-ansi` with project defaults.
 */

import wrapAnsi from 'wrap-ansi';

/**
 * Wrap `text` to at most `width` display columns, preserving ANSI styling.
 *
 * @param text  - Source string (may include chalk / ANSI codes).
 * @param width - Target column width; non-finite or ≤0 returns `text` unchanged.
 * @param opts.breakLongWords - When true, a single token longer than `width` is
 *   broken at the column boundary instead of overflowing past it. Default false
 *   (soft word-wrap, the historical behavior). Set this for any sink that paints
 *   raw lines with no terminal CUP re-wrap, so a bare URL / long identifier
 *   cannot run off the right edge. Normal words (≤ width) wrap identically.
 */
export function wrapToWidth(
  text: string,
  width: number,
  opts: { breakLongWords?: boolean } = {},
): string {
  if (!Number.isFinite(width) || width <= 0) {
    return text;
  }
  if (width === Number.POSITIVE_INFINITY) {
    return text;
  }
  const w = Math.floor(width);
  return text
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => {
      // wrap-ansi's trim mode removes source indentation along with wrap-boundary
      // whitespace. Protect only the source line's leading spaces with a private-use
      // marker absent from that line, then restore them after wrapping. This keeps
      // intentional list/blockquote indentation while removing generated edge spaces.
      const indentMarker = Array.from({ length: 256 }, (_, i) => String.fromCodePoint(0xE000 + i))
        .find((candidate) => !line.includes(candidate));
      const protectedLine = indentMarker
        ? line.replace(/^((?:\x1B\[[0-9;]*m)*)( +)/, (_match, ansi: string, spaces: string) =>
            ansi + indentMarker.repeat(spaces.length),
          )
        : line;
      const wrapped = wrapAnsi(protectedLine, w, {
        hard: opts.breakLongWords ?? false,
        trim: true,
        wordWrap: true,
      });
      return indentMarker ? wrapped.replaceAll(indentMarker, ' ') : wrapped;
    })
    .join('\n');
}

/**
 * Hard-wrap `text` to exactly `width` display columns by CHARACTER, matching a
 * terminal's auto-wrap: long unbreakable tokens ARE split at the column
 * boundary (no word awareness), and ANSI styling is preserved across rows.
 *
 * Use when the resulting row COUNT and per-row content must match what the
 * terminal will physically render — e.g. cursor-addressed (CUP) painting and
 * scroll-count math, where treating a wrapped line as a single row corrupts the
 * layout. `wrapToWidth` (word-wrap, `hard: false`) does NOT split long tokens,
 * so it under-counts physical rows and must not be used for that purpose.
 *
 * Non-finite or ≤0 `width` returns `text` unchanged.
 */
export function hardWrapToWidth(text: string, width: number): string {
  if (!Number.isFinite(width) || width <= 0 || width === Number.POSITIVE_INFINITY) {
    return text;
  }
  const { masked, restore } = maskLoneRegionalIndicators(text);
  return restore(wrapAnsi(masked, Math.floor(width), { hard: true, trim: false, wordWrap: false }));
}

/**
 * Return `true` when `line` occupies exactly `width` display columns by
 * wrap-ansi's internal `string-width` measure — i.e. the cursor is in
 * pending-wrap state at the right margin after the line is painted.
 *
 * CupFrameRenderer uses this to decide whether to append EL0 (`\x1b[K`)
 * after a rendered line.  It must use the SAME width library that
 * `hardWrapToWidth` / `wrap-ansi` uses internally (currently `string-width`
 * 9.0.0 resolved by `wrap-ansi` 11.0.0).
 *
 * Lone regional indicators are masked first, as in `hardWrapToWidth`: wrap-ansi
 * 11 counts them as 2 cells but terminals paint 1, so an unmasked row would look
 * full-width one cell early, skip its EL0, and leave a stale cell (#5112).
 *
 * Known gap: a digit, `#` or `*` followed by U+FE0F without the U+20E3 keycap is
 * still counted as 2 cells here, while xterm.js paints 1.
 *
 * The predicate is: appending a one-cell ASCII sentinel and re-wrapping at
 * `width` causes a split (`\n` appears) iff the original line is ≥ `width`
 * cells by wrap-ansi's measure.  Lines shorter than `width` absorb the
 * sentinel without wrapping; lines at exactly `width` or wider cause a split.
 */
export function isFullWidthByWrap(line: string, width: number): boolean {
  if (!Number.isFinite(width) || width <= 0) return false;
  return wrapAnsi(maskLoneRegionalIndicators(line).masked + 'x', Math.floor(width), {
    hard: true,
    trim: false,
    wordWrap: false,
  }).includes('\n');
}

const REGIONAL_INDICATOR_BASE = 0x1f1e6;
const REGIONAL_INDICATOR_COUNT = 26;

// A pair (one flag emoji), or a lone indicator. The pair may have CSI / OSC
// sequences between its halves: wrap-ansi still measures it as one cluster.
const REGIONAL_INDICATORS_RE =
  /[\u{1F1E6}-\u{1F1FF}](?:\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B\n]*(?:\x07|\x1B\\))*[\u{1F1E6}-\u{1F1FF}]|[\u{1F1E6}-\u{1F1FF}]/gu;

/**
 * Swap each lone (unpaired) regional indicator for a 1-cell private-use
 * character, so wrap-ansi 11 / string-width 9 measures it as the 1 cell that
 * terminals paint instead of 2. Flag pairs are 2 cells either way and are kept.
 *
 * Each of the 26 indicators gets its own stand-in, from a block that does not
 * occur in `text`, so `restore` is a plain per-character lookup. It must not
 * depend on position or order: wrap-ansi inserts style codes, expands tabs, and
 * repeats a hyperlink's URI on every row it spans.
 */
function maskLoneRegionalIndicators(text: string): {
  masked: string;
  restore: (wrapped: string) => string;
} {
  const unchanged = { masked: text, restore: (wrapped: string) => wrapped };
  if (!/[\u{1F1E6}-\u{1F1FF}]/u.test(text)) return unchanged;

  // Private Use Area: U+E000–U+F8FF, one cell each.
  const used = new Set(text);
  let base = 0xe000;
  const blockIsUsed = (): boolean =>
    Array.from({ length: REGIONAL_INDICATOR_COUNT }, (_, i) => String.fromCodePoint(base + i))
      .some((ch) => used.has(ch));
  while (blockIsUsed()) {
    base += REGIONAL_INDICATOR_COUNT;
    // No free block: wrap a little early rather than corrupt the text.
    if (base + REGIONAL_INDICATOR_COUNT - 1 > 0xf8ff) return unchanged;
  }

  const shift = (ch: string, from: number, to: number): string =>
    String.fromCodePoint((ch.codePointAt(0) ?? from) - from + to);
  const standIns = new RegExp(
    `[${String.fromCodePoint(base)}-${String.fromCodePoint(base + REGIONAL_INDICATOR_COUNT - 1)}]`,
    'g',
  );
  return {
    masked: text.replace(REGIONAL_INDICATORS_RE, (match) =>
      // One code point (two UTF-16 units) is a lone indicator; longer is a pair.
      match.length === 2 ? shift(match, REGIONAL_INDICATOR_BASE, base) : match,
    ),
    restore: (wrapped) =>
      wrapped.replace(standIns, (ch) => shift(ch, base, REGIONAL_INDICATOR_BASE)),
  };
}
