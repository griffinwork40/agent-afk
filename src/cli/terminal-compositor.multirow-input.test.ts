/**
 * Frame-level behaviour of an input area taller than one row (#6065): real
 * keypresses into the real compositor, read back from a headless xterm with a
 * real StatusLine below the frame.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/headless';
import { createAutocompleteState } from './input/autocomplete-state.js';
import { __resetStdinClaimForTests } from './input/stdin-claim.js';
import { register, resetRegistry } from './slash/registry.js';
import { StatusLine } from './status-line.js';
import { TerminalCompositor } from './terminal-compositor.js';
import { waitFor } from '../__test-utils__/wait-for.js';
import { makeMockStdin, makeMockStdout } from './terminal-compositor.test-helpers.js';
import { __resetCprRttForTests } from './terminal-compositor.lifecycle.cpr.js';
import { mergeSeamBuffer, reshownArchivedRows } from './_lib/testing/scrollback-seam.js';

const COLS = 44; // prompt '> ' leaves 42 cells of text per row
const TEXT = 42;

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).reverse().forEach((fn) => fn());
  resetRegistry();
  __resetStdinClaimForTests();
});

async function makeRig(rows: number, contentHug: boolean, anchorRow = 1, preamble = '') {
  const stdout = makeMockStdout();
  stdout.columns = COLS;
  stdout.rows = rows;
  const stdin = makeMockStdin();
  const term = new Terminal({ cols: COLS, rows, scrollback: 500, allowProposedApi: true, convertEol: true });
  term.onData((reply) => stdin.emit('data', Buffer.from(reply))); // cursor-position replies
  let pending = '';
  stdout.on('data', (chunk: unknown) => { pending += String(chunk); });
  stdout.write(preamble);
  const statusLine = new StatusLine({ stream: stdout, force: true, throttleMs: 0 });
  statusLine.start();
  statusLine.repaint({ model: 'FOOTER', cost: 0, tokens: 0, contextPct: 0 });
  const c = new TerminalCompositor({
    stdout, stdin, onCancel: vi.fn(), scrollRegion: statusLine, anchorRow, contentHug,
    promptText: '> ', autocompleteState: createAutocompleteState(),
  });
  await c.arm();
  cleanups.push(() => { c.disarm(); statusLine.stop(); term.dispose(); });
  const key = (char: string | undefined, name: string, mods = {}): void => {
    stdin.emit('keypress', char, { name, sequence: char ?? '', ...mods });
  };
  const all = async (): Promise<string[]> => {
    (c as unknown as { repaint(): void }).repaint(); // keystroke repaints are coalesced; settle now
    const data = pending;
    pending = '';
    await new Promise<void>((done) => term.write(data, done));
    const b = term.buffer.active;
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)!.translateToString(true).trimEnd());
  };
  return {
    c,
    type: (text: string): void => {
      for (const ch of text) ch === '\n' ? key('\r', 'return', { meta: true }) : key(ch, ch);
    },
    key,
    resize: async (cols: number): Promise<void> => {
      await all();
      __resetCprRttForTests();
      stdout.columns = cols;
      term.resize(cols, rows);
      process.stdout.emit('resize');
      await all(); // the terminal answers the cursor-position query at once
      await waitFor(async () => {
        expect(c).toMatchObject({ lastKnownCols: cols, cprPending: false });
        expect((await all()).at(-1)).toContain('FOOTER'); // repainted after a debounce
      });
    },
    /** Visible rows, top to bottom. */
    screen: async (): Promise<string[]> => (await all()).slice(term.buffer.active.baseY),
    /**
     * Scrollback and screen, with sanctioned re-shown rows counted once.
     * Bottom-pinned placement leaves blank rows in history whenever any frame
     * grows and shrinks on a full screen (why content-hug exists, #2226), so
     * blanks above the input are dropped there and only there.
     */
    history: async (): Promise<string[]> => {
      const lines = await all();
      const merged = mergeSeamBuffer(lines, term.buffer.active.baseY, reshownArchivedRows(c), lines.join('\n'));
      const input = merged.findIndex((line) => line.startsWith('> '));
      return contentHug ? merged : merged.filter((line, i) => line !== '' || i > input);
    },
  };
}

const letters = (n: number): string => Array.from({ length: n }, (_, i) => 'abcdefghijklmnopqrstuvwxyz'[i % 26]).join('');
const inputRowsOf = (text: string, width = TEXT): string[] => {
  const rows = (text + '▏').match(new RegExp(`.{1,${width}}`, 'g'))!;
  return rows.map((row, i) => (i === 0 ? '> ' : '  ') + row);
};
/** Assert `rows` are on screen once each, contiguous, and return the first one's index. */
function expectBlock(screen: string[], rows: string[]): number {
  const at = screen.indexOf(rows[0]!);
  const dump = screen.join('\n');
  expect(screen.slice(at, at + rows.length), dump).toEqual(rows);
  expect(screen.filter((line) => line.startsWith('> ')), dump).toHaveLength(1);
  return at;
}

describe.each([{ contentHug: true }, { contentHug: false }])('multi-row input frame (content-hug: $contentHug)', ({ contentHug }) => {
  it.each([{ filled: false }, { filled: true }])('typing, deleting and clearing (full screen: $filled)', async ({ filled }) => {
    const rig = await makeRig(24, contentHug);
    const committed = Array.from({ length: filled ? 40 : 3 }, (_, i) => `COMMIT-${String(i).padStart(2, '0')}`);
    rig.c.commitAbove(`${committed.join('\n')}\n`);
    const check = async (text: string): Promise<void> => {
      const lines = await rig.history();
      const dump = lines.join('\n');
      const first = lines.indexOf('COMMIT-00');
      expect(lines.slice(first, first + committed.length), dump).toEqual(committed);
      expect(lines.filter((line) => line.startsWith('COMMIT-')), dump).toHaveLength(committed.length);
      // The input directly follows committed content, and nothing else of it is left behind.
      expect(expectBlock(lines, inputRowsOf(text)), dump).toBe(first + committed.length);
      expect(lines.at(-1), dump).toContain('FOOTER');
      const below = lines.slice(first + committed.length + inputRowsOf(text).length, -1);
      expect(below.every((line) => line === ''), dump).toBe(true);
    };
    const text = letters(TEXT * 4 + 5);
    let typed = '';
    for (const at of [TEXT - 1, TEXT, TEXT + 1, TEXT * 2, TEXT * 3 - 1, text.length]) {
      rig.type(text.slice(typed.length, at));
      typed = text.slice(0, at);
      await check(typed);
    }
    while (typed.length > TEXT - 2) {
      rig.key('\x7f', 'backspace');
      typed = typed.slice(0, -1);
      if (typed.length % TEXT <= 1) await check(typed);
    }
    rig.type(text.slice(typed.length));
    await check(text);
    rig.key('\x15', 'u', { ctrl: true });
    await check('');
  });

  it('submitting a multi-row draft leaves one row and keeps the next commit adjacent', async () => {
    const rig = await makeRig(24, contentHug);
    rig.c.commitAbove('BEFORE\n');
    const submitted = vi.fn(() => rig.c.commitAbove('ECHO\n'));
    rig.c.setInputMode('idle');
    rig.c.setOnSubmit(submitted);
    const text = letters(TEXT * 3);
    rig.type(text);
    expectBlock(await rig.screen(), inputRowsOf(text));
    rig.key('\r', 'return');
    expect(submitted).toHaveBeenCalledWith(expect.objectContaining({ text }));
    const lines = await rig.screen();
    const before = lines.indexOf('BEFORE');
    expect(lines.slice(before, before + 3)).toEqual(['BEFORE', 'ECHO', '> ▏']);
    expect(lines.join('\n')).not.toContain(text.slice(0, 20));
  });

  it('commits under a streaming overlay while a multi-row draft is open', async () => {
    const rig = await makeRig(24, contentHug);
    rig.c.setSpinner({ enabled: true });
    const text = letters(TEXT * 2 + 9);
    rig.type(text);
    const committed: string[] = [];
    for (let i = 0; i < 30; i++) {
      rig.c.setOverlay(Array.from({ length: (i % 4) * 4 }, (_, r) => `live ${i}.${r}`).join('\n'));
      committed.push(`OUT-${String(i).padStart(2, '0')}`);
      rig.c.commitAbove(`${committed[i]}\n`);
      expectBlock(await rig.screen(), inputRowsOf(text));
    }
    rig.c.setSpinner({ enabled: false });
    rig.c.setOverlay('');
    const lines = await rig.history();
    const first = lines.indexOf('OUT-00');
    expect(lines.slice(first, first + 30), lines.join('\n')).toEqual(committed);
    expect(expectBlock(lines, inputRowsOf(text))).toBe(first + 30);
  });

  it('caps a tall draft, keeps the caret row in view and leaves the footer alone', async () => {
    const rig = await makeRig(24, contentHug);
    rig.type(Array.from({ length: 20 }, (_, i) => `row${i}`).join('\n'));
    let screen = await rig.screen();
    expect(screen.filter((line) => /^[> ] row\d+/.test(line)).map((line) => line.slice(2)))
      .toEqual(['row12', 'row13', 'row14', 'row15', 'row16', 'row17', 'row18', 'row19▏']);
    expect(screen.at(-1)).toContain('FOOTER');
    for (let i = 0; i < 60; i++) rig.key(undefined, 'left');
    screen = await rig.screen();
    expect(screen.filter((line) => /^[> ] row\d+/.test(line))).toHaveLength(8);
    expect(screen.at(-1)).toContain('FOOTER');
  });

  it.each([24, 12])('dropdown sits directly above a multi-row draft and closes cleanly (%i rows)', async (rows) => {
    for (const name of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) {
      register({ name: `/zz-${name}`, summary: 'stub', handler: async () => ({ kind: 'noop' as const }) });
    }
    const rig = await makeRig(rows, contentHug);
    rig.c.commitAbove('BEFORE\n');
    const draft = letters(TEXT * 2);
    rig.type(`${draft} /zz-`);
    const screen = await rig.screen();
    const dump = screen.join('\n');
    const options = screen.flatMap((line, i) => (line.endsWith('  stub') ? [i] : []));
    const prompt = screen.findIndex((line) => line.startsWith('> '));
    expect(options, dump).toHaveLength(6);
    expect(prompt, dump).toBe(options.at(-1)! + 2); // the hint row is between them
    expect(dump).toContain('/zz-▏');
    expect(screen.at(-1), dump).toContain('FOOTER');
    for (let i = 0; i < 5; i++) rig.key('\x7f', 'backspace');
    const closed = await rig.history();
    expect(closed.filter((line) => line.includes('/zz-')), closed.join('\n')).toEqual([]);
    expect(expectBlock(closed, inputRowsOf(draft))).toBe(closed.indexOf('BEFORE') + 1);
  });

  it('keeps each row within the new width across a resize', async () => {
    const rig = await makeRig(24, contentHug);
    rig.c.commitAbove('BEFORE\n');
    const text = letters(150);
    rig.type(text);
    for (const cols of [30, 70, 44]) {
      await rig.resize(cols);
      const screen = await rig.screen();
      const dump = screen.join('\n');
      expectBlock(screen, inputRowsOf(text, cols - 2));
      expect(screen.filter((line) => line.includes('BEFORE')), dump).toHaveLength(1);
      expect(screen.at(-1), dump).toContain('FOOTER');
    }
  });

  it('grows downward from a banner before the first commit', async () => {
    const rig = await makeRig(24, contentHug, 3, 'BANNER-0\nBANNER-1\n');
    const text = letters(TEXT * 3 + 1);
    rig.type(text);
    const screen = await rig.screen();
    expect(screen.slice(0, 2)).toEqual(['BANNER-0', 'BANNER-1']);
    expect(expectBlock(screen, inputRowsOf(text))).toBe(2);
  });
});
