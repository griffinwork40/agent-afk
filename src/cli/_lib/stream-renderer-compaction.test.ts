/**
 * Automatic compaction as the operator sees it: the real StreamRenderer driving
 * a real TerminalCompositor, read back through a headless terminal.
 */

import { PassThrough } from 'node:stream';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatCompactionNoticeText, type CompactionNotice } from '../../agent/compaction-notice.js';
import type { OutputEvent } from '../../agent/types.js';
import { createTurnTtfbState, observeFirstContent } from '../commands/interactive/turn-handler.ttfb.js';
import { stripAnsi } from '../display.js';
import { __resetStdinClaimForTests } from '../input/stdin-claim.js';
import type { Writer } from '../slash/types.js';
import { TerminalCompositor } from '../terminal-compositor.js';
import { StreamRenderer } from './stream-renderer.js';

type Ended = Extract<CompactionNotice, { phase: 'ended' }>;

const T0 = 1_000_000;
const notice = (compaction: CompactionNotice): OutputEvent =>
  ({ type: 'notice', kind: 'compaction', text: formatCompactionNoticeText(compaction), compaction });
const started = (): OutputEvent => notice({ phase: 'started', trigger: 'token_threshold', startedAt: Date.now() });
const ended = (over: Partial<Ended> & Pick<Ended, 'outcome'>): OutputEvent =>
  notice({ phase: 'ended', trigger: 'token_threshold', elapsedMs: 6_000, ...over });
const content = (text: string): OutputEvent => ({ type: 'chunk', chunk: { type: 'content', content: text } });

const SUMMARIZED = ended({ outcome: 'summarized', tokensFreed: 31_000 });
const LABEL = 'compacting earlier turns';

function lineWriter(): { out: Writer; lines: string[] } {
  const lines: string[] = [];
  const line = (text = ''): void => { lines.push(stripAnsi(text)); };
  return { out: { line, raw: line, success: line, info: line, warn: line, error: line }, lines };
}

const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  __resetStdinClaimForTests();
  vi.useFakeTimers({ now: T0 });
});
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function setProp(target: object, key: string, value: unknown): void {
  const before = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  cleanups.push(() => {
    if (before) Object.defineProperty(target, key, before);
    else Reflect.deleteProperty(target, key);
  });
}

async function repl(cols = 100, opts: { reducedMotion?: boolean } = {}) {
  setProp(process.stdout, 'isTTY', true);
  setProp(process.stdin, 'isTTY', true);
  setProp(process.stdout, 'columns', cols);
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: cols, rows: 24 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
  let bytes = '';
  stdout.on('data', (d) => { bytes += String(d); });
  const compositor = new TerminalCompositor({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    onCancel: vi.fn(),
  });
  await compositor.arm();
  compositor.commitAbove('YOU SAID');
  compositor.commitAbove(''); // runTurn's separator after the echo
  const commits = vi.spyOn(compositor, 'commitAbove');
  const renderer = new StreamRenderer({
    out: lineWriter().out, compositor, captureMode: false, reducedMotion: false, turnStartedAt: Date.now(), ...opts,
  });
  await renderer.arm();
  cleanups.push(async () => { await renderer.dispose(); compositor.disarm(); });
  const view = compositor as unknown as {
    overlay: string; spinnerController: { renderSpinnerRow(): string | null };
  };
  return {
    renderer,
    compositor,
    overlay: () => stripAnsi(view.overlay),
    spinner: () => stripAnsi(view.spinnerController.renderSpinnerRow() ?? ''),
    committed: () => commits.mock.calls.map(([text]) => stripAnsi(text)),
    resize: (next: number) => { stdout.columns = next; setProp(process.stdout, 'columns', next); process.stdout.emit('resize'); },
    screen: async () => {
      const term = new HeadlessTerminal({ cols: stdout.columns, rows: 24, scrollback: 500, allowProposedApi: true, convertEol: true });
      const written = new Promise<void>((resolve) => term.write(bytes, resolve));
      await vi.runOnlyPendingTimersAsync();
      await written;
      const buffer = term.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? '');
    },
  };
}

describe('live label', () => {
  it('replaces the spinner row at once, counts, and commits nothing', async () => {
    const t = await repl();
    vi.advanceTimersByTime(5_000);
    expect(t.spinner()).toContain('5s');
    t.renderer.process(started());
    expect(t.overlay()).toMatch(/^ {2}◦ compacting earlier turns \(esc to interrupt/);
    expect(t.spinner()).toBe('');
    vi.advanceTimersByTime(4_100);
    expect(t.overlay()).toMatch(/^ {2}◦ compacting earlier turns · 4s \(/);
    expect(t.spinner()).toBe('');
    expect(t.committed()).toEqual([]);
  });

  it('hands over to a spinner whose clock counts only the wait for the model', async () => {
    const t = await repl();
    t.renderer.process(started());
    vi.advanceTimersByTime(30_000);
    t.renderer.process(SUMMARIZED);
    expect(t.overlay()).toBe('');
    expect(t.spinner()).not.toBe('');
    expect(t.spinner()).not.toMatch(/\d+s/);
    vi.advanceTimersByTime(3_000);
    expect(t.spinner()).toMatch(/ 3s$/);
  });

  it('does not start the spinner afterwards under reduced motion', async () => {
    const t = await repl(100, { reducedMotion: true });
    t.renderer.process(started());
    t.renderer.process(SUMMARIZED);
    expect(t.spinner()).toBe('');
  });

  it('leaves the spinner alone when an ended notice arrives with no label showing', async () => {
    const t = await repl();
    const setSpinner = vi.spyOn(t.compositor, 'setSpinner');
    t.renderer.process(SUMMARIZED);
    expect(setSpinner).not.toHaveBeenCalled();
    expect(t.committed()).toEqual(['  ─── Earlier turns summarized · ~31k tokens freed · 6s ───', '']);
  });

  it('shows the stop on ESC, and dispose removes the label without an ended notice', async () => {
    const t = await repl();
    t.renderer.process(started());
    vi.advanceTimersByTime(4_100);
    t.renderer.setSoftStopping(true);
    await Promise.resolve();
    expect(t.overlay()).toMatch(/◌ compacting earlier turns · 4s\n {4}stopping…/);
    await t.renderer.dispose();
    expect(t.overlay()).toBe('');
    vi.advanceTimersByTime(5_000);
    expect(t.overlay()).toBe('');
    expect(t.committed()).toEqual([]);
  });

  it.each<[string, OutputEvent]>([
    ['done', { type: 'done', metadata: { durationMs: 1 } }],
    ['thinking', { type: 'chunk', chunk: { type: 'thinking', content: 'hm' } }],
    ['content', content('answer')],
    ['progress', { type: 'progress', progress: { taskId: 'real', description: 'Working', totalTokens: 0, toolUses: 0, durationMs: 0 } }],
  ])('cannot survive a %s event even if ended is lost', async (_name, event) => {
    const t = await repl();
    t.renderer.process(started());
    t.renderer.process(event);
    vi.advanceTimersByTime(2_000);
    expect(t.overlay()).not.toContain(LABEL);
  });
});

describe('ended outcomes', () => {
  it.each<[string, OutputEvent, string[]]>([
    ['summarized', SUMMARIZED, ['  ─── Earlier turns summarized · ~31k tokens freed · 6s ───', '']],
    ['tool results cleared', ended({ outcome: 'tool-results-cleared', toolResultsCleared: 12, bytesReclaimed: 184_320, elapsedMs: 40 }),
      ['  ─── Cleared 12 old tool results · ~180 KB freed ───', '']],
    ['failed', ended({ outcome: 'failed', reason: 'summarization-failed: 503' }), ["ℹ Couldn't summarize earlier turns"]],
    ['cancelled', ended({ outcome: 'cancelled', reason: 'aborted' }), []],
    ['unchanged', ended({ outcome: 'unchanged', reason: 'history-too-short' }), []],
  ])('%s clears the label and commits exactly its lines', async (_name, event, lines) => {
    const t = await repl();
    t.renderer.process(started());
    vi.advanceTimersByTime(2_000);
    expect(t.overlay()).toContain(LABEL);
    t.renderer.process(event);
    expect(t.overlay()).toBe('');
    expect(t.committed()).toEqual(lines);
  });

  it.each([100, 40, 24])('sits between the echo and the answer with one blank each side at %i columns', async (cols) => {
    const t = await repl(cols);
    t.renderer.process(started());
    vi.advanceTimersByTime(6_000);
    t.renderer.process(SUMMARIZED);
    vi.advanceTimersByTime(3_000);
    t.renderer.process(content('ANSWER\n\n'));
    t.renderer.process({ type: 'done', metadata: { durationMs: 1 } });
    await t.renderer.dispose();
    const rows = await t.screen();
    const at = rows.findIndex((r) => r.includes('Earlier turns'));
    expect(rows.slice(at - 2, at + 3).map((r) => r.trim())).toEqual(
      ['YOU SAID', '', expect.stringMatching(/^─+ Earlier turns.* ─+$/), '', 'ANSWER'],
    );
    expect(rows.filter((r) => r.includes('Earlier turns'))).toHaveLength(1);
    expect(rows.join('\n')).not.toContain(LABEL);
  });

  it('survives a resize while running and after the rule is committed', async () => {
    const t = await repl(100);
    t.renderer.process(started());
    vi.advanceTimersByTime(1_500);
    t.resize(56);
    vi.advanceTimersByTime(1_000);
    expect(t.overlay()).toContain(`${LABEL} · 2s`);
    t.renderer.process(SUMMARIZED);
    expect(t.committed()[0]).toBe('  ─── Earlier turns summarized · ~31k tokens freed ───');
    t.resize(80);
    vi.advanceTimersByTime(1_000);
    const rows = await t.screen();
    expect(rows.filter((r) => r.includes('─── Earlier turns summarized · ~31k tokens freed ───'))).toHaveLength(1);
    expect(rows.join('\n')).not.toContain(LABEL);
  });
});

describe('without a live overlay', () => {
  const ALL: Array<[OutputEvent, string | undefined]> = [
    [SUMMARIZED, 'Earlier turns summarized · ~31k tokens freed · 6s'],
    [ended({ outcome: 'tool-results-cleared', toolResultsCleared: 1 }), 'Cleared 1 old tool result · 6s'],
    [ended({ outcome: 'failed' }), "Couldn't summarize earlier turns"],
    [ended({ outcome: 'cancelled' }), undefined],
    [ended({ outcome: 'unchanged' }), undefined],
  ];

  it.each(['non-TTY', 'plain output'])('%s prints one line per reportable outcome', async (mode) => {
    if (mode === 'plain output') {
      setProp(process.stdout, 'isTTY', true);
      setProp(process.stdin, 'isTTY', true);
      vi.stubEnv('AFK_PLAIN_OUTPUT', '1');
    }
    for (const [event, text] of ALL) {
      const { out, lines } = lineWriter();
      const renderer = new StreamRenderer({ out, ...(mode === 'non-TTY' ? { forceNonTty: true } : {}) });
      await renderer.arm();
      renderer.process(started());
      expect(lines).toEqual([]);
      renderer.process(event);
      expect(lines).toEqual(text === undefined ? [] : [`ℹ ${text}`]);
      await renderer.dispose();
    }
  });

  it('subagent source: one line off a TTY, nothing on one', async () => {
    const meta = { subagentId: 'child', agentType: 'research-agent' };
    for (const [event, text] of ALL) {
      const { out, lines } = lineWriter();
      const renderer = new StreamRenderer({ out, forceNonTty: true });
      renderer.process(started(), meta);
      renderer.process(event, meta);
      expect(lines).toEqual(text === undefined ? [] : [text]);
      await renderer.dispose();
    }
    const t = await repl();
    t.renderer.process(started(), meta);
    t.renderer.process(SUMMARIZED, meta);
    expect(t.committed()).toEqual([]);
    expect(t.overlay()).not.toContain(LABEL);
  });
});

it('is not the first content of the turn', () => {
  const state = createTurnTtfbState(T0);
  expect(observeFirstContent(state, started(), false)).toBe(false);
  expect(observeFirstContent(state, SUMMARIZED, false)).toBe(false);
  expect(state.received).toBe(false);
  expect(observeFirstContent(state, content('hi'), false)).toBe(true);
});
