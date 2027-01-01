/**
 * Layout of the live input buffer into terminal rows (#6065).
 *
 * Invariant (single source of row math): {@link layoutInput} alone decides
 * where rows break, which row holds the caret and how many cells each row
 * uses. Painting, row count, scroll window and ghost budget all derive from
 * it, so they cannot disagree. Every row fits `width`, because a row that
 * CupFrameRenderer has to hard-wrap continues at column 0 and occupies rows
 * nobody budgeted for (#2167, #2277).
 */

import { displayWidth, splitGraphemes } from './display.js';
import { hardWrapToWidth } from './wrap.js';

const TAB_STOP = 8; // wrap-ansi's tab stop: what CupFrameRenderer expands to
const ASCII_PRINTABLE = /^[ -~]$/;
const SGR = /(\x1b\[[0-9;:]*m)/g;

export interface InputRow {
  /** Buffer offset of the row's first character. */
  start: number;
  /** Cells used, including the caret's own cell where it has one. */
  width: number;
}

export interface InputCaret {
  row: number;
  /** Column within the row, excluding margin and prompt. */
  col: number;
  /** Buffer range the caret covers; empty at end-of-buffer. */
  start: number;
  end: number;
  /** Cells the caret covers (≥ 1, also on a newline or zero-width character). */
  width: number;
}

export interface InputLayout {
  rows: InputRow[];
  caret: InputCaret;
  /** Cells each tab expands to, by buffer offset. */
  tabs: Map<number, number>;
}

/**
 * Break `buffer` into rows of at most `width` cells, on grapheme boundaries.
 * `startCol` is the screen column rows start at (margin + prompt width), which
 * tab stops depend on. A caret that needs a cell past a full row (at the end of
 * the buffer or of a line) moves to a row of its own.
 */
export function layoutInput(buffer: string, cursor: number, startCol: number, width: number): InputLayout {
  const rows: InputRow[] = [{ start: 0, width: 0 }];
  const tabs = new Map<number, number>();
  let caret: InputCaret | undefined;
  let row = rows[0]!;
  const startRow = (start: number): void => { rows.push(row = { start, width: 0 }); };
  const place = (offset: number, cells: number): void => {
    if (row.width > 0 && row.width + cells > width) startRow(offset);
    row.width += cells;
  };
  const tabCells = (): number => TAB_STOP - ((startCol + row.width) % TAB_STOP);

  let offset = 0;
  for (const grapheme of splitGraphemes(buffer)) {
    const end = offset + grapheme.length;
    const newline = grapheme.endsWith('\n'); // '\r\n' is one grapheme
    const onCaret = cursor >= offset && cursor < end;
    let cells = newline ? 0 : ASCII_PRINTABLE.test(grapheme) ? 1 : displayWidth(grapheme);
    if (grapheme === '\t') {
      if (row.width + tabCells() > width && row.width > 0) startRow(offset);
      cells = Math.min(width, tabCells());
      tabs.set(offset, cells);
    }
    if (onCaret) cells = Math.max(1, cells);
    place(offset, cells);
    if (onCaret) {
      caret = { row: rows.length - 1, col: row.width - cells, start: offset, end, width: cells };
    }
    if (newline) startRow(end);
    offset = end;
  }
  if (!caret) {
    place(offset, 1);
    caret = { row: rows.length - 1, col: row.width - 1, start: offset, end: offset, width: 1 };
  }
  return { rows, caret, tabs };
}

/**
 * Paint the buffer as one string per layout row, `caret` in place of the text
 * it covers. Text on either side of the caret is styled as a whole and then
 * broken, so a token that spans rows keeps its colour and a row that happens to
 * start at `/` or `@` is not mistaken for one. If `style` alters the text, the
 * offsets no longer apply and that side is painted unstyled.
 */
export function paintInputRows(
  buffer: string,
  layout: InputLayout,
  style: (text: string) => string,
  caret: string,
): string[] {
  const { start, end } = layout.caret;
  if (layout.rows.length === 1 && layout.tabs.size === 0) {
    return [style(buffer.slice(0, start)) + caret + style(buffer.slice(end))];
  }
  const starts = new Set(layout.rows.slice(1).map((r) => r.start));
  const breakAt = (offset: number): string => (starts.has(offset) ? '\n' : '');
  const paint = (from: number, to: number): string => {
    const raw = buffer.slice(from, to);
    const styled = style(raw);
    // split() on a capture group alternates text (even) and SGR codes (odd).
    const parts = styled.replace(SGR, '') === raw ? styled.split(SGR) : [raw];
    let offset = from;
    let out = '';
    parts.forEach((part, i) => {
      if (i % 2 === 1) { out += part; return; }
      for (let c = 0; c < part.length; c++, offset++) {
        const ch = part[c]!;
        out += breakAt(offset);
        if (ch !== '\n') out += ch === '\t' ? ' '.repeat(layout.tabs.get(offset) ?? 1) : ch;
      }
    });
    return out;
  };
  const text = paint(0, start) + breakAt(start) + caret + paint(end, buffer.length)
    + (end > start ? breakAt(buffer.length) : '');
  // No row is this wide: the call only closes styles at each break and reopens them after it.
  return hardWrapToWidth(text, Number.MAX_SAFE_INTEGER).split('\n');
}

/** Most rows the input may take: a third of the screen, so output stays visible. */
export function inputRowCap(terminalRows: number): number {
  return Math.max(1, Math.floor(terminalRows / 3));
}

/** First visible row when `total` rows are shown through a window of `size`, centred on the caret. */
export function inputWindowStart(total: number, caretRow: number, size: number): number {
  return Math.max(0, Math.min(caretRow - Math.floor(size / 2), total - size));
}
