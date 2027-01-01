/**
 * Property-style coverage of the input area (#6065): every buffer below, at
 * every cursor index, at several widths, centred or not. Short hand-picked
 * inputs missed rows wider than the terminal, a caret drawn twice and a row
 * count that disagreed with the painted rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import chalk from 'chalk';
import { CupFrameRenderer } from './cup-frame-renderer.js';
import { displayWidth, stripAnsi } from './display.js';
import { contentMargin } from './render/measure.js';
import { inputRowCap, layoutInput, paintInputRows } from './terminal-compositor.input-layout.js';
import { renderInputLine, type RenderHost } from './terminal-compositor.render.js';

const PROMPT = '> ';
const FAMILY = '👨‍👩‍👧';
const BUFFERS: Record<string, string> = {
  empty: '',
  'one row': 'hello world',
  ascii: 'abcdefghij'.repeat(12),
  'fills row 1 at 40 cols': 'a'.repeat(38),
  'fills row 2 at 40 cols': 'a'.repeat(76),
  cjk: '東京都'.repeat(14),
  'cjk, odd start': 'x' + '漢'.repeat(40),
  emoji: '😀🇺🇸👍🏽'.repeat(9),
  'zwj and combining': (FAMILY + 'e\u0301').repeat(12),
  'explicit newlines': 'ab\ncd\nef',
  'blank and trailing newlines': '\n\nab\n\n',
  'many lines': Array(30).fill('x').join('\n'),
  'newline after a full row': 'a'.repeat(38) + '\n' + 'b'.repeat(38) + '\n',
  'tabs and CRLF': 'a\tb\r\n\t\tcc\tddd\teeee',
  mixture: `/mint 東京 ${FAMILY} see @src/a.ts\n${'word '.repeat(12)}\n\n🇺🇸e\u0301 end `,
  shell: '!' + 'echo 東 '.repeat(10),
};
const GEOMETRIES = [
  { cols: 12, centred: false },
  { cols: 40, centred: false },
  { cols: 41, centred: false },
  { cols: 80, centred: false },
  { cols: 50, centred: true },
];

function host(buffer: string, cursor: number, cols: number, rows: number, extra: Partial<RenderHost> = {}): RenderHost {
  return {
    queued: false,
    pendingSubmissions: [],
    input: { buffer, cursor },
    activeGhost: null,
    promptTextFn: () => PROMPT,
    formatInputBuffer: (text) => text.replace(/[/@][\w/.]+/g, (token) => chalk.cyan(token)),
    stdout: { columns: cols, rows } as NodeJS.WriteStream,
    ...extra,
  };
}

const caretCount = (text: string): number => (text.match(/\x1b\[7m|▏/g) ?? []).length;

/** Rows as painted, after checking what must hold for any input. */
function checkedRows(h: RenderHost, label: string): string[] {
  const { columns: cols, rows } = h.stdout;
  const painted = renderInputLine(h);
  const out = painted.split('\n');
  const widest = Math.max(...out.map((row) => displayWidth(stripAnsi(row))));
  expect(widest, `${label}: widest row`).toBeLessThanOrEqual(cols);
  expect(caretCount(painted), `${label}: carets`).toBe(1);
  expect(out.length, `${label}: cap`).toBeLessThanOrEqual(inputRowCap(rows));
  // The renderer must see the rows the layout counted: no re-wrapping.
  const measured = new CupFrameRenderer(h.stdout as never).measure(painted, rows).lineCount;
  expect(measured, `${label}: physical rows`).toBe(out.length);
  return out;
}

describe('input area layout properties', () => {
  const level = chalk.level;
  beforeEach(() => { chalk.level = 1; });
  afterEach(() => { chalk.level = level; vi.unstubAllEnvs(); });

  describe.each(GEOMETRIES)('$cols cols, centred: $centred', ({ cols, centred }) => {
    beforeEach(() => {
      vi.stubEnv('AFK_CENTER_CONTENT', centred ? '1' : '0');
      vi.stubEnv('AFK_TEXT_MEASURE', centred ? '30' : '');
      expect(contentMargin(cols).length > 0).toBe(centred);
    });

    it.each(Object.entries(BUFFERS))('%s: rows fit, one caret, whole buffer shown', (name, buffer) => {
      const lead = contentMargin(cols).length + PROMPT.length;
      for (let cursor = 0; cursor <= buffer.length; cursor++) {
        const label = `${name} @${cursor}`;
        const rows = checkedRows(host(buffer, cursor, cols, 600), label).map(stripAnsi);
        expect(rows[0]!.slice(0, lead), label).toBe(contentMargin(cols) + PROMPT);
        for (const row of rows.slice(1)) expect(row.slice(0, lead), label).toBe(' '.repeat(lead));
        // Spaces also pad tabs and mark the caret on a newline, so compare without
        // them; a hint may follow the end caret; wrap-ansi normalises to NFC.
        const shown = rows.map((row) => row.slice(lead)).join('').replace(/▏.*/, '');
        expect(shown.replace(/\s/g, '').normalize(), label).toBe(buffer.replace(/\s/g, '').normalize());
        const { caret, rows: laidOut } = layoutInput(buffer, cursor, lead, cols - lead);
        expect(laidOut.length, label).toBe(rows.length);
        expect(caretCount(renderInputLine(host(buffer, cursor, cols, 600)).split('\n')[caret.row]!), label).toBe(1);
      }
    });

    it.each(Object.entries(BUFFERS))('%s: cap, ghost and suffix never break a row', (name, buffer) => {
      const queued = [{ text: 'q', attachments: [] }];
      const ghost = `${buffer}ghost 東京 `.padEnd(buffer.length + 200, 'g');
      for (const rows of [3, 10, 24]) {
        for (let cursor = 0; cursor <= buffer.length; cursor++) {
          const label = `${name} @${cursor}, ${rows} rows`;
          checkedRows(host(buffer, cursor, cols, rows), label);
          const withSuffix = checkedRows(host(buffer, cursor, cols, rows, { pendingSubmissions: queued }), `${label}, queued`);
          if (rows > 3) expect(stripAnsi(withSuffix.join('')), label).toContain(cols > 12 ? '[queued]' : '[q');
          checkedRows(host(buffer, cursor, cols, rows, { activeGhost: ghost }), `${label}, ghost`);
        }
      }
    });
  });

  it.each([
    ['120 a, cursor at end', 'a'.repeat(120), 120, [40, 40, 40, 9]],
    ['38 a, cursor at end', 'a'.repeat(38), 38, [40, 3]],
    ['78 a, cursor at end', 'a'.repeat(78), 78, [40, 40, 5]],
    ['120 a, cursor on a break', 'a'.repeat(120), 38, [40, 40, 40, 8]],
    ['cursor on a newline', 'ab\ncd\nef', 2, [5, 4, 4]],
    ['30 lines', BUFFERS['many lines']!, 0, Array(8).fill(3)],
  ])('row widths at 40x24: %s', (label, buffer, cursor, widths) => {
    const rows = checkedRows(host(buffer, cursor, 40, 24), label);
    expect(rows.map((row) => displayWidth(stripAnsi(row)))).toEqual(widths);
  });

  it('keeps the caret at the same place in both blink phases', () => {
    for (const buffer of Object.values(BUFFERS)) {
      for (let cursor = 0; cursor <= buffer.length; cursor++) {
        const on = stripAnsi(renderInputLine(host(buffer, cursor, 40, 24))).replace('▏', ' ');
        const off = stripAnsi(renderInputLine(host(buffer, cursor, 40, 24, { caretVisible: false })));
        expect(off).toBe(on);
      }
    }
  });

  it('colours a token on every row it spans and never restyles a row that starts like one', () => {
    const buffer = `@${'p'.repeat(50)} ${'x'.repeat(23)}a/mint`;
    const rows = renderInputLine(host(buffer, buffer.length, 40, 24, {
      formatInputBuffer: (text) => text.replace(/(?<=\s|^)[/@]\w+/g, (token) => chalk.cyan(token)),
    })).split('\n');
    expect(rows[0]).toContain('\x1b[36m');
    expect(rows[1]).toMatch(/\x1b\[36mp+\x1b\[39m/);
    expect(stripAnsi(rows[2]!)).toContain('/mint');
    expect(rows[2]).not.toContain('\x1b[36m');
  });

  it('paints unstyled when the formatter changes the text', () => {
    const layout = layoutInput('abcdef', 6, 0, 4);
    expect(paintInputRows('abcdef', layout, (text) => `<${text}>`, '|')).toEqual(['abcd', 'ef|']);
  });
});
