import { Terminal } from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { createReplSlashContext } from './commands/interactive/bootstrap-slash-context.js';
import { createSessionStats } from './slash/session-stats.js';
import { createConsoleWriter } from './slash/writer.js';
import { StatusLine } from './status-line.js';
import { collectWrites, makeMockStdin, makeMockStdout } from './terminal-compositor.test-helpers.js';
import { TerminalCompositor } from './terminal-compositor.js';

const COLS = 110;
const ROWS = 50;
const MODEL = 'CLEAR-TEST-MODEL';
const PROMPT = 'clear-test>';
const NOTICE = 'Conversation history cleared.';
const TRANSCRIPT = 'transcript: new-session.jsonl';

it.each([
  { name: 'banner with prior commits', banner: 25, commits: 13 },
  { name: 'banner with a pending repaint', banner: 25, commits: 13, pending: true },
  { name: 'banner with no prior commits', banner: 25, commits: 0 },
  { name: 'no banner floor', banner: 0, commits: 13 },
  { name: 'compositor re-armed after the wipe', banner: 25, commits: 13, rearm: true },
  // Frame sits near the bottom of the viewport (banner fills 47 of 50 rows).
  // The first post-wipe commit is 8 lines — enough to exercise the route
  // decision in commit-geometry that reads lastMeasuredFrameTop. If the field
  // is not zeroed by prepareForScreenWipe() the stale pre-wipe row would push
  // prevTopRow high and place the output below row 1.
  { name: 'frame near viewport bottom, tall first post-wipe commit', banner: 47, commits: 8 },
])('starts /clear output at the top with one footer: $name', async ({ banner, commits, pending, rearm }) => {
  const stdout = makeMockStdout();
  stdout.columns = COLS;
  stdout.rows = ROWS;
  const writes = collectWrites(stdout);
  for (let i = 0; i < banner; i++) stdout.write(`banner line ${i}\n`);

  const statusLine = new StatusLine({ stream: stdout, force: true, throttleMs: 0 });
  const compositor = new TerminalCompositor({
    stdin: makeMockStdin(), stdout, onCancel: vi.fn(), scrollRegion: statusLine,
    anchorRow: banner + 1, contentHug: true, promptText: PROMPT,
  });
  const stats = createSessionStats(MODEL);
  const ctx = createReplSlashContext({
    stats, statusLine,
    writer: createConsoleWriter({ fn: (line) => compositor.commitAbove(line) }),
    // Only the UI clear and status formatting are exercised, not session control.
    contextSampler: { reset: vi.fn(), getRatio: () => undefined, getDetail: () => undefined },
    gitStatusSampler: { getBranch: () => undefined, getPr: () => undefined },
  } as unknown as Parameters<typeof createReplSlashContext>[0]);
  ctx.getCompositor = () => compositor;
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, convertEol: true });

  try {
    statusLine.start();
    statusLine.setExtraRows(2);
    ctx.ui.repaintStatusLine();
    await compositor.arm();
    for (let i = 0; i < commits; i++) compositor.commitAbove(`prior line ${i}`);

    if (pending) {
      // Leading edge paints immediately; the second request queues a trailing
      // paint that commitAbove flushes if the wipe and commit stay in this tick.
      compositor.scheduleRepaint();
      compositor.scheduleRepaint();
    }
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => stdout.write(chunk));
    try {
      ctx.ui.clearScreen();
    } finally {
      write.mockRestore();
    }
    if (rearm) {
      compositor.disarm();
      await compositor.arm();
    }
    ctx.out.success(NOTICE);
    ctx.out.line(`  ${TRANSCRIPT}`);
    statusLine.rearm();

    await new Promise<void>((resolve) => term.write(writes.all(), resolve));
    const buffer = term.buffer.active;
    const lines = Array.from({ length: ROWS }, (_, i) =>
      buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '');
    const statusRows = lines.flatMap((line, i) => line.includes(MODEL) ? [i + 1] : []);
    expect.soft(statusRows, 'status row must appear only on the last row').toEqual([ROWS]);
    expect.soft(lines.findIndex((line) => line.includes(NOTICE)) + 1, 'notice row').toBe(1);
    expect.soft(lines.findIndex((line) => line.includes(TRANSCRIPT)) + 1, 'transcript row').toBe(2);
    expect.soft(lines.findIndex((line) => line.includes(PROMPT)) + 1, 'prompt row').toBe(3);
    expect.soft(buffer.baseY, 'the wipe and short output must leave no scrollback').toBe(0);
  } finally {
    compositor.disarm();
    statusLine.stop();
    term.dispose();
  }
});
