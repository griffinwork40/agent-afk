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
  const w = Math.floor(width);
  // Fast path: no lone regional indicators — wrap directly.
  if (!/[\u{1F1E6}-\u{1F1FF}]/u.test(text)) {
    return wrapAnsi(text, w, { hard: true, trim: false, wordWrap: false });
  }
  // Wrap the adjusted string (lone regionals replaced with 1-cell placeholders)
  // to get correct break positions, then re-insert breaks into the original.
  const adjusted = adjustLoneRegionalIndicators(text);
  const wrappedAdjusted = wrapAnsi(adjusted, w, { hard: true, trim: false, wordWrap: false });
  if (!wrappedAdjusted.includes('\n')) return text;
  // Map newline positions from adjusted back to original by walking code points.
  // adjustLoneRegionalIndicators is a 1:1 code-point substitution, so the
  // code-point index in adjusted always equals the code-point index in original.
  const origCPs = [...text];
  const adjCPs = [...wrappedAdjusted];
  const result: string[] = [];
  let origIdx = 0;
  for (const cp of adjCPs) {
    if (cp === '\n') {
      result.push('\n');
    } else {
      result.push(origCPs[origIdx] ?? cp);
      origIdx++;
    }
  }
  return result.join('');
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
 * History: wrap-ansi 11 / string-width 9 counts a lone regional indicator
 * (U+1F1E6–U+1F1FF) as 2 cells, but xterm and wcwidth-based terminals render
 * it as 1 cell.  Without compensation, `isFullWidthByWrap` would incorrectly
 * judge such rows as full-width, skipping the EL0 erase and leaving a stale
 * cell (the #5112 bug class).  `adjustLoneRegionalIndicators` replaces every
 * unpaired regional indicator with a 1-cell placeholder before the wrap-ansi
 * call, so measurements match terminal reality.  Paired flag emoji (e.g. 🇺🇸)
 * are left untouched — both string-width 9 and terminals agree on 2 cells.
 * After this compensation, measurements agree on all code points that matter
 * for the EL0 guard.
 *
 * The predicate is: appending a one-cell ASCII sentinel and re-wrapping at
 * `width` causes a split (`\n` appears) iff the original line is ≥ `width`
 * cells by wrap-ansi's measure.  Lines shorter than `width` absorb the
 * sentinel without wrapping; lines at exactly `width` or wider cause a split.
 */
export function isFullWidthByWrap(line: string, width: number): boolean {
  if (!Number.isFinite(width) || width <= 0) return false;
  const adjusted = adjustLoneRegionalIndicators(line);
  return wrapAnsi(adjusted + 'x', Math.floor(width), {
    hard: true,
    trim: false,
    wordWrap: false,
  }).includes('\n');
}

/**
 * Replace lone (unpaired) regional indicators (U+1F1E6–U+1F1FF) with a
 * 1-cell private-use placeholder (U+E800) so that wrap-ansi / string-width 9
 * measures them as 1 cell — matching what xterm and wcwidth-based terminals
 * actually render.
 *
 * Contract:
 *   - Regional indicators are scanned left-to-right.
 *   - Two adjacent indicators form a pair (flag emoji); both are kept as-is.
 *   - A singleton indicator (not preceded or followed by another indicator,
 *     or the odd one out in a run of 3+) is replaced with U+E800.
 *   - Non-indicator code points (including ANSI escape bytes) are copied
 *     through unchanged.
 *   - The placeholder U+E800 is in the private-use area and measures as
 *     1 cell by string-width 9.
 */
export function adjustLoneRegionalIndicators(text: string): string {
  // Fast path: no regional indicator in the string.
  if (!/[\u{1F1E6}-\u{1F1FF}]/u.test(text)) return text;

  const PLACEHOLDER = '\uE800';
  const codePoints = [...text]; // split on Unicode code points
  const result: string[] = [];
  let i = 0;

  while (i < codePoints.length) {
    const cp = codePoints[i];
    // Check if cp is a regional indicator (U+1F1E6–U+1F1FF).
    const code = cp?.codePointAt(0) ?? 0;
    if (code >= 0x1F1E6 && code <= 0x1F1FF) {
      const nextCp = codePoints[i + 1];
      const nextCode = nextCp?.codePointAt(0) ?? 0;
      if (nextCode >= 0x1F1E6 && nextCode <= 0x1F1FF) {
        // Paired: keep both, advance past the pair.
        result.push(cp!, nextCp!);
        i += 2;
      } else {
        // Lone: replace with 1-cell placeholder.
        result.push(PLACEHOLDER);
        i += 1;
      }
    } else {
      result.push(cp!);
      i += 1;
    }
  }

  return result.join('');
}
