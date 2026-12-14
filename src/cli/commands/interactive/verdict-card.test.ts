/**
 * Tests for the verdict card and ledger.
 *
 * These tests are content-anchored, not pixel-anchored: we strip ANSI codes
 * and assert that the structural content (chip, labels, values, affordance)
 * is present. Box widths and exact glyph placement are deliberately not
 * pinned because they depend on terminal width.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  renderVerdictCard,
  summarizeVerdict,
  type VerdictMeta,
} from './verdict-card.js';
import { createVerdictLedger } from './verdict-ledger.js';
import { parseTerminalState, type TerminalState } from './terminal-state.js';
import { CURSOR_SAVE, CURSOR_RESTORE } from '../../cup-frame-renderer.escapes.js';
import { displayWidth, stripAnsi as displayStripAnsi } from '../../display.js';
import * as formatter from '../../formatter.js';

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

/**
 * Run `fn` with `process.stdout.columns` pinned to `cols`, restoring the
 * previous value (even on throw) so test ordering can't pollute geometry
 * assertions. Mirrors the pattern in terminal-size.test.ts.
 */
function withCols<T>(cols: number, fn: () => T): T {
  const prev = process.stdout.columns;
  Object.defineProperty(process.stdout, 'columns', {
    value: cols,
    configurable: true,
  });
  try {
    return fn();
  } finally {
    Object.defineProperty(process.stdout, 'columns', {
      value: prev,
      configurable: true,
    });
  }
}

describe('renderVerdictCard', () => {
  it('done: includes chip glyph and structured rows', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'shipped feature X',
      evidence: 'tests pass',
      whatChanged: 'feature X is available to users',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('✓ Done');
    expect(out).toContain('done');
    expect(out).toContain('shipped feature X');
    expect(out).toContain('evidence');
    expect(out).toContain('tests pass');
    expect(out).toContain('changed');
    expect(out).toContain('feature X is available to users');
    // With evidence present, the derived affordance replaces the static one.
    expect(out).toContain('Review:');
  });

  it('done: renders Not checked and Undo as structured rows', () => {
    const out = stripAnsi(renderVerdictCard({
      kind: 'done', rawBody: '', whatWasDone: 'updated config',
      notChecked: 'Production was not tested.', undoSteps: 'Restore the backup.',
    }));
    // Row labels are lowercase like every other row in the card.
    expect(out).toContain('not checked');
    expect(out).not.toContain('Not checked');
    expect(out).toContain('Production was not tested.');
    expect(out).toContain('undo');
    expect(out).not.toContain('Undo');
    expect(out).toContain('Restore the backup.');
  });

  it('done: omits Undo on read-only turns', () => {
    const out = stripAnsi(renderVerdictCard({
      kind: 'done', rawBody: '', whatWasDone: 'reviewed config', notChecked: 'nothing material',
    }));
    expect(out).toContain('nothing material');
    expect(out).not.toContain('undo');
  });

  it('done: secondary rows are visually separated from primary rows', () => {
    const out = stripAnsi(renderVerdictCard({
      kind: 'done', rawBody: '', whatWasDone: 'shipped it',
      notChecked: 'integration tests', undoSteps: 'revert abc123',
    }));
    const lines = out.split('\n');
    const ncIdx = lines.findIndex(l => l.includes('not checked'));
    expect(ncIdx).toBeGreaterThan(0);
    const prevLine = lines[ncIdx - 1] ?? '';
    // The separator is a blank row: box chrome with only whitespace inside.
    expect(prevLine.trim()).toMatch(/^│\s+│$/);
  });

  // Regression: models sometimes emit identical text for the "done" and
  // "deferred" fields, producing a confusing duplicate row in the card.
  it('done: suppresses a deferred row that merely echoes the done field', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'No code changed — this was a design map',
      evidence: 'see runtime-source.ts:86',
      deferred: 'No code changed — this was a design map',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('No code changed — this was a design map');
    expect(out).not.toContain('deferred');
    // A genuinely distinct deferred field is still shown.
    const state2: TerminalState = { ...state, deferred: 'integrate with renderer' };
    const out2 = stripAnsi(renderVerdictCard(state2));
    expect(out2).toContain('deferred');
    expect(out2).toContain('integrate with renderer');
  });

  // #4773 — echo guard for notChecked and undoSteps rows.
  it('done: suppresses notChecked row that merely echoes whatWasDone', () => {
    const dupeText = 'reviewed the code — no mutations';
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: dupeText,
      notChecked: dupeText,
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    // The text appears exactly once (from the done row), not twice.
    expect(out.split(dupeText).length - 1).toBe(1);
    expect(out).not.toContain('not checked');
    // A genuinely distinct notChecked is still shown.
    const state2: TerminalState = { ...state, notChecked: 'integration tests not run' };
    const out2 = stripAnsi(renderVerdictCard(state2));
    expect(out2).toContain('not checked');
    expect(out2).toContain('integration tests not run');
  });

  it('done: suppresses undoSteps row that merely echoes whatWasDone', () => {
    const dupeText = 'shipped the feature';
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: dupeText,
      undoSteps: dupeText,
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out.split(dupeText).length - 1).toBe(1);
    expect(out).not.toContain('undo');
    // A genuinely distinct undoSteps is still shown.
    const state2: TerminalState = { ...state, undoSteps: 'git revert HEAD' };
    const out2 = stripAnsi(renderVerdictCard(state2));
    expect(out2).toContain('undo');
    expect(out2).toContain('git revert HEAD');
  });

  it('blocked: shows blocker, unblock condition, and a recovery affordance', () => {
    const state: TerminalState = {
      kind: 'blocked',
      whatBlocks: 'API key missing',
      unblockCondition: 'set ANTHROPIC_API_KEY',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('⊘ Blocked');
    expect(out).toContain('blocks');
    expect(out).toContain('API key missing');
    expect(out).toContain('unblock');
    // With unblockCondition present, derived affordance is shown instead of static.
    expect(out).toContain('Unblock:');
    expect(out).toContain('set ANTHROPIC_API_KEY');
  });

  it('asking: shows the question and a context-specific affordance', () => {
    const state: TerminalState = {
      kind: 'asking',
      question: 'which branch?',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('? Asking');
    expect(out).toContain('which branch?');
    // With question present, derived affordance is shown instead of static.
    expect(out).toContain('Answer:');
  });

  it('interrupted: shows resume affordance', () => {
    const state: TerminalState = {
      kind: 'interrupted',
      whatWasInProgress: 'running tests',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('⏸ Interrupted');
    expect(out).toContain('running tests');
    expect(out).toContain('Halted with state preserved');
  });

  // Regression: when the model wraps the entire bullet in one bold span or
  // emits `**Label:** **`, the parser can leave residual `**` as the field
  // value. The card must suppress these noise-only rows rather than rendering
  // literal asterisks.
  it('done: suppresses fields whose values are only markup noise (**, ****)', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'shipped feature X',
      evidence: 'tests pass',
      whatChanged: '**',
      deferred: '****',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('shipped feature X');
    expect(out).toContain('tests pass');
    // Noise-only fields must not appear as rows.
    expect(out).not.toContain('changed');
    expect(out).not.toContain('deferred');
    expect(out).not.toContain('**');
  });

  it('falls back to rawBody when no labelled fields are present', () => {
    const state: TerminalState = {
      kind: 'done',
      rawBody: 'finished everything',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('finished everything');
  });

  // ── Fallback body rendering ───────────────────────────────────────────────
  //
  // When no structured rows are parsed, the card shows up to 5 non-empty body
  // lines so the verdict card still carries substance. Capped to keep the card
  // from sprawling on long unstructured responses.
  it('shows up to 5 non-empty rawBody lines when no labelled fields are present', () => {
    const state: TerminalState = {
      kind: 'done',
      rawBody: [
        'This is the first line of the verdict.',
        'This is the second line with more detail.',
        'And a third line for good measure.',
      ].join('\n'),
    };
    const out = stripAnsi(renderVerdictCard(state));

    // All three lines present (under the 5-line cap).
    expect(out).toContain('This is the first line of the verdict.');
    expect(out).toContain('second line with more detail');
    expect(out).toContain('third line');
  });

  it('caps fallback body at 5 lines', () => {
    const state: TerminalState = {
      kind: 'done',
      rawBody: Array.from({ length: 8 }, (_, i) => `Line ${i + 1} of the body`).join('\n'),
    };
    const out = stripAnsi(renderVerdictCard(state));

    // First 5 present.
    for (let i = 1; i <= 5; i++) {
      expect(out).toContain(`Line ${i} of the body`);
    }
    // Lines 6+ excluded.
    expect(out).not.toContain('Line 6');
    expect(out).not.toContain('Line 7');
    expect(out).not.toContain('Line 8');
  });

  it('ignores leading blank lines when selecting fallback body lines', () => {
    const state: TerminalState = {
      kind: 'asking',
      rawBody: [
        '',
        '  ',
        'Which database should I use?',
        'More context about the question.',
      ].join('\n'),
    };
    const out = stripAnsi(renderVerdictCard(state));

    // Both non-empty lines present.
    expect(out).toContain('Which database should I use?');
    expect(out).toContain('More context about the question');
  });

  it('falls back to "<kind> (no structured fields)" when rawBody is empty (Item #9)', () => {
    const state: TerminalState = {
      kind: 'blocked',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('blocked (no structured fields)');
  });
});

describe('summarizeVerdict', () => {
  it('prefers the primary labelled field', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'shipped',
      evidence: 'tests',
      rawBody: '',
    };
    const out = stripAnsi(summarizeVerdict(state, 80));
    expect(out).toContain('Done');
    expect(out).toContain('shipped');
  });

  it('falls back through candidates and finally rawBody', () => {
    const state: TerminalState = {
      kind: 'asking',
      rawBody: 'which env should I deploy to?',
    };
    const out = stripAnsi(summarizeVerdict(state, 80));
    expect(out).toContain('which env should I deploy to?');
  });
});

describe('createVerdictLedger', () => {
  const mkState = (kind: TerminalState['kind']): TerminalState => ({ kind, rawBody: '' });

  it('renders null when empty', () => {
    expect(createVerdictLedger().render()).toBeNull();
  });

  it('renders a rail containing each pushed kind', () => {
    const ledger = createVerdictLedger();
    ledger.push(mkState('done'));
    ledger.push(mkState('asking'));
    ledger.push(mkState('blocked'));
    const rail = stripAnsi(ledger.render() ?? '');
    expect(rail).toContain('done');
    expect(rail).toContain('asking');
    expect(rail).toContain('blocked');
  });

  it('drops the oldest entry when capacity is exceeded', () => {
    const ledger = createVerdictLedger({ capacity: 3 });
    ledger.push(mkState('done'));
    ledger.push(mkState('blocked'));
    ledger.push(mkState('asking'));
    ledger.push(mkState('interrupted'));
    expect(ledger.entries()).toEqual(['blocked', 'asking', 'interrupted']);
  });

  it('reset() clears the buffer', () => {
    const ledger = createVerdictLedger();
    ledger.push(mkState('done'));
    ledger.reset();
    expect(ledger.render()).toBeNull();
    expect(ledger.entries()).toEqual([]);
  });

  it('renders singular vs plural turn count', () => {
    const ledger = createVerdictLedger();
    ledger.push(mkState('done'));
    expect(stripAnsi(ledger.render() ?? '')).toContain('1 turn');
    ledger.push(mkState('done'));
    expect(stripAnsi(ledger.render() ?? '')).toContain('2 turns');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Pinned-footer painter — lifecycle & CUP positioning
// ────────────────────────────────────────────────────────────────────────────

function makeMockStream(rows = 24, cols = 80): NodeJS.WriteStream {
  return {
    columns: cols,
    rows,
    isTTY: true,
    write: vi.fn(),
  } as unknown as NodeJS.WriteStream;
}

/** Collect all writes to the mock stream as a single concatenated string. */
function writtenTo(stream: NodeJS.WriteStream): string {
  return (stream.write as ReturnType<typeof vi.fn>).mock.calls
    .map((c: unknown[]) => String(c[0]))
    .join('');
}

describe('createVerdictLedger — pinned footer painter', () => {
  const mkState = (kind: TerminalState['kind']): TerminalState => ({ kind, rawBody: '' });

  it('start()+push(): fires onRowCountChange(1) and CUP-positions at the correct row', () => {
    // totalRows=10, adjacentRows=0 → verdict row = 10-1-0 = 9
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    const rowHandler = vi.fn();
    ledger.setRowCountChangeHandler(rowHandler);
    ledger.start({ stream });

    // No entries yet — rowCount stays 0, no rowHandler call from start.
    expect(rowHandler).not.toHaveBeenCalled();

    ledger.push(mkState('done'));

    expect(rowHandler).toHaveBeenCalledWith(1);
    const writes = writtenTo(stream);
    // CUP to row 9 = totalRows(10) - status(1) - adjacentRows(0) = 9
    expect(writes).toContain('\x1b[9;1H');
    // Must save/restore cursor
    expect(writes).toContain(CURSOR_SAVE);
    expect(writes).toContain(CURSOR_RESTORE);
    // Must erase the line before painting
    expect(writes).toContain('\x1b[2K');

    ledger.stop();
  });

  it('start()+push(): adjacentRows=2 shifts the verdict row upward', () => {
    // totalRows=10, adjacentRows=2 → verdict row = 10-1-2 = 7
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    ledger.start({ stream, getAdjacentRows: () => 2 });
    ledger.push(mkState('blocked'));

    const writes = writtenTo(stream);
    expect(writes).toContain('\x1b[7;1H');
    expect(writes).not.toContain('\x1b[8;1H');
    expect(writes).not.toContain('\x1b[9;1H');

    ledger.stop();
  });

  it('reset(): fires onRowCountChange(0) and clears the row', () => {
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    const rowHandler = vi.fn();
    ledger.setRowCountChangeHandler(rowHandler);
    ledger.start({ stream });

    ledger.push(mkState('done'));
    expect(rowHandler).toHaveBeenLastCalledWith(1);

    (stream.write as ReturnType<typeof vi.fn>).mockClear();
    ledger.reset();

    expect(rowHandler).toHaveBeenLastCalledWith(0);
    // A clear sequence must have been emitted
    const writes = writtenTo(stream);
    expect(writes).toContain('\x1b[2K');

    ledger.stop();
  });

  it('stop(): fires onRowCountChange(0) and clears the row', () => {
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    const rowHandler = vi.fn();
    ledger.setRowCountChangeHandler(rowHandler);
    ledger.start({ stream });

    ledger.push(mkState('asking'));
    expect(rowHandler).toHaveBeenLastCalledWith(1);

    rowHandler.mockClear();
    (stream.write as ReturnType<typeof vi.fn>).mockClear();
    ledger.stop();

    expect(rowHandler).toHaveBeenCalledWith(0);
    const writes = writtenTo(stream);
    expect(writes).toContain('\x1b[2K');
  });

  it('stop() before any push: does not emit write sequences or fire rowHandler', () => {
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    const rowHandler = vi.fn();
    ledger.setRowCountChangeHandler(rowHandler);
    ledger.start({ stream });

    (stream.write as ReturnType<typeof vi.fn>).mockClear();
    ledger.stop();

    // Empty ledger — no row was reserved, so stop should be a no-op on the stream.
    expect(rowHandler).not.toHaveBeenCalled();
    expect((stream.write as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it('non-TTY stream: no writes emitted and no rowHandler calls', () => {
    const stream = {
      columns: 80,
      rows: 24,
      isTTY: false,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    const ledger = createVerdictLedger();
    const rowHandler = vi.fn();
    ledger.setRowCountChangeHandler(rowHandler);
    ledger.start({ stream });

    ledger.push(mkState('done'));
    ledger.reset();
    ledger.stop();

    expect((stream.write as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
    // rowCount never transitions from 0, so handler never fires
    expect(rowHandler).not.toHaveBeenCalled();
  });

  it('double-start() is a no-op on the second call', () => {
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    const rowHandler = vi.fn();
    ledger.setRowCountChangeHandler(rowHandler);
    ledger.start({ stream });
    ledger.start({ stream }); // second start — must be ignored

    ledger.push(mkState('done'));
    // rowHandler called exactly once (not twice from double-start)
    expect(rowHandler).toHaveBeenCalledTimes(1);

    ledger.stop();
  });

  it('double-stop() is a no-op on the second call', () => {
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    const rowHandler = vi.fn();
    ledger.setRowCountChangeHandler(rowHandler);
    ledger.start({ stream });

    ledger.push(mkState('interrupted'));
    rowHandler.mockClear();

    ledger.stop();
    ledger.stop(); // second stop — must be ignored

    // Handler fired exactly once (from the first stop)
    expect(rowHandler).toHaveBeenCalledTimes(1);
    expect(rowHandler).toHaveBeenCalledWith(0);
  });

  it('repaint() updates CUP output after push', () => {
    const stream = makeMockStream(10);
    const ledger = createVerdictLedger();
    ledger.start({ stream });

    ledger.push(mkState('done'));
    (stream.write as ReturnType<typeof vi.fn>).mockClear();

    ledger.repaint();
    const writes = writtenTo(stream);
    // A re-CUP to the verdict row must be emitted
    expect(writes).toContain('\x1b[9;1H');
  });

  it('rail content is visible in CUP write (smoke test)', () => {
    const stream = makeMockStream(24);
    const ledger = createVerdictLedger();
    ledger.start({ stream });

    ledger.push(mkState('done'));
    ledger.push(mkState('blocked'));

    const writes = writtenTo(stream);
    const plain = writes.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain).toContain('done');
    expect(plain).toContain('blocked');
    expect(plain).toContain('ledger');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Geometry — regression guard against the off-by-2 width bug.
//
// Pre-fix, the card width was `innerW + 6 = (terminalWidth - 4) + 6 =
// terminalWidth + 2`, so every row overflowed the terminal by 2 columns and
// the terminal wrapped the trailing │/╮/╯ to the next visible row, leaving an
// orphan glyph on each line ("broken bordered box"). These tests pin the
// invariant that every rendered line is ≤ the terminal width and that the
// card geometry is uniform across all rows, so the bug cannot recur silently.
//
// Width is measured via `displayWidth` (string-width), so ANSI styling and
// double-width glyphs in the chip cannot mask a width bug.
// ────────────────────────────────────────────────────────────────────────────

describe('renderVerdictCard geometry', () => {
  // Compact regression fixture: short, structured, ANSI-styled-output safe.
  const shortFixture: TerminalState = {
    kind: 'done',
    whatWasDone: 'shipped feature X',
    evidence: 'tests pass',
    rawBody: '',
  };

  // Long-evidence fixture: forces the wrap path so continuation lines are
  // exercised by the geometry assertions below.
  const wrappingFixture: TerminalState = {
    kind: 'done',
    whatWasDone:
      'Throttled overlay repaints and parked CupFrameRenderer at DECSTBM bottom anchor so commitAbove writes survive multi-line frames.',
    evidence:
      'Added 1500ms throttle on setOverlay (stream-renderer-subagent.ts:318 and 357); verified commit-during-spinner-active no longer erases multi-line frames in the regression test.',
    deferred:
      'Investigate raw child.toolInput newline leak in tool-lane-render.ts:888-892 separately — verified real but lower impact.',
    rawBody: '',
  };

  // Parametric width sweep: 40 (floor case), 60, 80 (default), 100 (cap
  // boundary), 120 (cap engaged). At each width every line must fit and
  // every line must have the same visible width as every other line — i.e.,
  // the borders must align.
  for (const cols of [40, 60, 80, 100, 120]) {
    it(`fits within ${cols} columns and all rows align`, () => {
      withCols(cols, () => {
        const lines = renderVerdictCard(shortFixture).split('\n');
        const widths = lines.map((l) => displayWidth(l));

        // No row may exceed the terminal width (the bug we're guarding).
        for (const [i, w] of widths.entries()) {
          expect(
            w,
            `line ${i} (\`${displayStripAnsi(lines[i] ?? '')}\`) exceeds ${cols} cols at width ${w}`,
          ).toBeLessThanOrEqual(cols);
        }

        // All rows must share the same width — borders aligned.
        expect(new Set(widths).size, `row widths not uniform: ${widths.join(',')}`).toBe(1);

        // Top must close with ╮, bottom with ╯.
        const top = displayStripAnsi(lines[0] ?? '');
        const bot = displayStripAnsi(lines[lines.length - 1] ?? '');
        expect(top.startsWith('╭')).toBe(true);
        expect(top.endsWith('╮')).toBe(true);
        expect(bot.startsWith('╰')).toBe(true);
        expect(bot.endsWith('╯')).toBe(true);
      });
    });
  }

  it('caps card width at the upper bound (innerW=100 → 106 cols) on very wide terminals', () => {
    withCols(200, () => {
      const widths = renderVerdictCard(shortFixture)
        .split('\n')
        .map((l) => displayWidth(l));
      expect(new Set(widths).size).toBe(1);
      // innerW capped at 100 → row width = 100 + 6 = 106.
      expect(widths[0]).toBe(106);
    });
  });

  it('preserves left/right borders on every wrapped continuation line', () => {
    withCols(80, () => {
      const lines = renderVerdictCard(wrappingFixture).split('\n');

      // The fixture must have actually wrapped — otherwise this test is a
      // no-op against future width changes. Baseline without wrapping: top
      // border + blank + 3 fields + blank + affordance + bot border = 8.
      // With three long fields all wrapping at least once, expect ≥ 12.
      expect(lines.length).toBeGreaterThanOrEqual(12);

      for (const [i, line] of lines.entries()) {
        const plain = displayStripAnsi(line);

        // No row may exceed terminal width.
        expect(displayWidth(line), `line ${i} overflows 80 cols`).toBeLessThanOrEqual(80);

        // Every row that contains a │ must be framed by │ on BOTH ends —
        // this is the "left/right borders aligned" invariant the audit
        // identified as silently broken when the card overflows.
        if (plain.includes('│')) {
          expect(plain.startsWith('│'), `line ${i} missing left │: \`${plain}\``).toBe(true);
          expect(plain.endsWith('│'), `line ${i} missing right │: \`${plain}\``).toBe(true);
        }
      }

      // And uniform width across the whole card, including continuation rows.
      const widths = lines.map((l) => displayWidth(l));
      expect(new Set(widths).size, `wrapped rows misalign: ${widths.join(',')}`).toBe(1);
    });
  });

  it.each(['done', 'blocked', 'asking', 'interrupted'] as const)(
    'top border aligns with the %s chip glyph at 80 cols',
    (kind) => {
      withCols(80, () => {
        // Per-kind fixtures so each card actually has structured content
        // (rather than falling through to the rawBody synth path).
        const states: Record<TerminalState['kind'], TerminalState> = {
          done: { kind: 'done', whatWasDone: 'x', rawBody: '' },
          blocked: { kind: 'blocked', whatBlocks: 'x', rawBody: '' },
          asking: { kind: 'asking', question: 'x', rawBody: '' },
          interrupted: { kind: 'interrupted', whatWasInProgress: 'x', rawBody: '' },
        };
        const lines = renderVerdictCard(states[kind]).split('\n');
        const widths = lines.map((l) => displayWidth(l));
        // Whole card uniform AND fits 80 — chip glyph width was subtracted
        // correctly in the top-border dash count.
        expect(new Set(widths).size).toBe(1);
        expect(widths[0]).toBe(80);
      });
    },
  );
});

// ────────────────────────────────────────────────────────────────────────────
// Stats line (VerdictMeta — Improvement #1)
// ────────────────────────────────────────────────────────────────────────────

describe('renderVerdictCard — stats line', () => {
  const baseDone: TerminalState = {
    kind: 'done',
    whatWasDone: 'shipped feature X',
    rawBody: '',
  };

  it('renders cost, duration, and tool count when all meta fields are present', () => {
    const meta: VerdictMeta = { durationMs: 23000, totalCostUsd: 0.42, toolCount: 7 };
    const out = stripAnsi(renderVerdictCard(baseDone, meta));
    expect(out).toContain('$0.42');
    expect(out).toContain('23s');
    expect(out).toContain('7 tool calls');
  });

  it('omits the stats line when no meta is passed (backward compat)', () => {
    const out = stripAnsi(renderVerdictCard(baseDone));
    // No dollar sign, no duration suffix, no "tools" label
    expect(out).not.toMatch(/\$\d/);
    expect(out).not.toMatch(/\d+s/);
    expect(out).not.toContain('tool calls');
  });

  it('omits the stats line when meta is an empty object', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, {}));
    expect(out).not.toMatch(/\$\d/);
    expect(out).not.toMatch(/\d+s/);
    expect(out).not.toContain('tool calls');
  });

  it('renders only cost when only totalCostUsd is provided', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, { totalCostUsd: 1.05 }));
    expect(out).toContain('$1.05');
    expect(out).not.toMatch(/\d+s/);
    expect(out).not.toContain('tool calls');
  });

  it('renders only duration when only durationMs is provided', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, { durationMs: 5000 }));
    expect(out).toContain('5s');
    expect(out).not.toMatch(/\$\d/);
    expect(out).not.toContain('tool calls');
  });

  it('renders only tool count when only toolCount is provided', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, { toolCount: 3 }));
    expect(out).toContain('3 tool calls');
    expect(out).not.toMatch(/\$\d/);
  });

  it('uses singular "tool call" when toolCount is 1', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, { toolCount: 1 }));
    expect(out).toContain('1 tool call');
    expect(out).not.toContain('1 tool calls');
  });

  it('formats duration under a minute as Xs', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, { durationMs: 45000 }));
    expect(out).toContain('45s');
  });

  it('formats duration over a minute as Xm Ys', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, { durationMs: 72000 }));
    expect(out).toContain('1m 12s');
  });

  it('formats exact minute as Xm', () => {
    const out = stripAnsi(renderVerdictCard(baseDone, { durationMs: 300000 }));
    expect(out).toContain('5m');
    // Should not have a spurious "0s" suffix
    expect(out).not.toContain('5m 0s');
  });

  it('card geometry remains uniform when stats line is present', () => {
    withCols(80, () => {
      const meta: VerdictMeta = { durationMs: 23000, totalCostUsd: 0.42, toolCount: 7 };
      const lines = renderVerdictCard(baseDone, meta).split('\n');
      const widths = lines.map((l) => displayWidth(l));
      expect(new Set(widths).size, `row widths not uniform: ${widths.join(',')}`).toBe(1);
      for (const w of widths) {
        expect(w).toBeLessThanOrEqual(80);
      }
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Context-specific affordances (Improvement #2)
// ────────────────────────────────────────────────────────────────────────────

describe('renderVerdictCard — context-specific affordances', () => {
  it('done with evidence: affordance shows "Review: <evidence>"', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'shipped',
      evidence: 'tests pass',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('Review:');
    expect(out).toContain('tests pass');
    // Must not show static fallback when derived affordance is used
    expect(out).not.toContain('Objective satisfied');
  });

  it('done without evidence: falls back to static affordance', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'shipped',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('Objective satisfied');
  });

  it('blocked with unblockCondition: affordance shows "Unblock: <condition>"', () => {
    const state: TerminalState = {
      kind: 'blocked',
      whatBlocks: 'API key missing',
      unblockCondition: 'set ANTHROPIC_API_KEY',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('Unblock:');
    expect(out).toContain('set ANTHROPIC_API_KEY');
    expect(out).not.toContain('External dependency');
  });

  it('blocked without unblockCondition: falls back to static affordance', () => {
    const state: TerminalState = {
      kind: 'blocked',
      whatBlocks: 'API key missing',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('External dependency');
  });

  it('asking with question: affordance shows "Answer: <question>"', () => {
    const state: TerminalState = {
      kind: 'asking',
      question: 'which branch?',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('Answer:');
    expect(out).toContain('which branch?');
    expect(out).not.toContain('Waiting on you');
  });

  it('asking without question: falls back to static affordance', () => {
    const state: TerminalState = {
      kind: 'asking',
      rawBody: 'which branch?',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('Waiting on you');
  });

  it('interrupted: always uses static affordance regardless of fields', () => {
    const state: TerminalState = {
      kind: 'interrupted',
      whatWasInProgress: 'running tests',
      resumeRequires: 'restart CI',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('Halted with state preserved');
    expect(out).not.toContain('Answer:');
    expect(out).not.toContain('Review:');
    expect(out).not.toContain('Unblock:');
  });

  it('long evidence is truncated with "..." in the affordance line', () => {
    withCols(80, () => {
      const state: TerminalState = {
        kind: 'done',
        whatWasDone: 'shipped',
        evidence: 'a'.repeat(200),
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      expect(out).toContain('Review:');
      expect(out).toContain('...');
      // The affordance line (second-to-last, before the bottom border)
      // must stay within the card width.
      const lines = renderVerdictCard(state).split('\n');
      const affordanceLine = lines[lines.length - 2]!;
      expect(displayWidth(affordanceLine)).toBeLessThanOrEqual(80);
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Block-level markdown rendering (tables, code blocks, etc.)
// ────────────────────────────────────────────────────────────────────────────

describe('renderVerdictCard — block-level markdown rendering', () => {
  it('renders a GFM table preserved by the terminal-state parser', () => {
    const parsed = parseTerminalState(
      'Done\n- What was done: Fixed one file\n- Evidence: results:\n' +
        '  | File | LOC |\n  |------|-----|\n  | a.ts | 100 |',
    );
    expect(parsed).not.toBeNull();

    const plain = stripAnsi(withCols(120, () => renderVerdictCard(parsed!)));
    expect(plain).not.toContain('|------|');
    expect(plain).toMatch(/[┌┬┐├┼┤└┴┘│─]/);
    expect(plain).toContain('results:');
    expect(plain).toContain('a.ts');
  });

  it('GFM table in evidence field renders with box-drawing chars, not raw pipes', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'Fixed three files',
      evidence: '| File | LOC |\n|------|-----|\n| a.ts | 100 |\n| b.ts | 200 |',
      rawBody: '',
    };
    const card = withCols(120, () => renderVerdictCard(state));
    const plain = stripAnsi(card);
    // The raw GFM pipe-table syntax should NOT appear
    expect(plain).not.toContain('|------|');
    expect(plain).not.toContain('|------');
    // Box-drawing characters from renderTable should appear
    expect(plain).toMatch(/[┌┬┐├┼┤└┴┘│─]/);
    // Table content should still be present
    expect(plain).toContain('a.ts');
    expect(plain).toContain('b.ts');
    expect(plain).toContain('File');
    expect(plain).toContain('LOC');
  });

  it('GFM table in fallback body renders with box-drawing chars', () => {
    const state: TerminalState = {
      kind: 'done',
      rawBody: '| PR | Status |\n|-----|--------|\n| #42 | merged |',
    };
    const card = withCols(120, () => renderVerdictCard(state));
    const plain = stripAnsi(card);
    expect(plain).not.toContain('|-----|');
    expect(plain).toMatch(/[┌┬┐├┼┤└┴┘│─]/);
    expect(plain).toContain('#42');
    expect(plain).toContain('merged');
  });

  it('normalizes an orphaned bold opener in fallback body content', () => {
    const state: TerminalState = {
      kind: 'done',
      rawBody: '** No code changed',
    };
    const plain = stripAnsi(renderVerdictCard(state));
    expect(plain).toContain('No code changed');
    expect(plain).not.toContain('**');
  });

  it('inline markdown (bold, code) still renders in row values', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'Run `pnpm test` to verify **success**',
      rawBody: '',
    };
    const card = renderVerdictCard(state);
    const plain = stripAnsi(card);
    expect(plain).toContain('pnpm test');
    expect(plain).toContain('success');
    // Raw markdown markers should not appear
    expect(plain).not.toContain('**');
    expect(plain).not.toContain('`pnpm test`');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Secondary-tier edge cases (#4777)
//
// Guards the four edge cases identified in the #4774 review:
//   1. Multi-line secondary value: continuation lines also get valueStyled
//   2. worthDoing field rendered as secondary tier
//   3. Separator absent when only secondary fields are present (no primary rows)
//   4. Separator test pinned with withCols for deterministic geometry
// ────────────────────────────────────────────────────────────────────────────

describe('renderVerdictCard — secondary-tier edge cases (#4777)', () => {
  it('multi-line secondary value: continuation lines also get valueStyled (dim)', () => {
    // A long worthDoing value that wraps across multiple lines. All wrapped
    // continuation lines must render within the card geometry (│...│) and carry
    // the value text — confirming valueStyled(cont) is applied to each
    // continuation line, not skipped or replaced with blank padding.
    withCols(80, () => {
      const longWorthDoing =
        'This is a detailed justification that is intentionally long enough to wrap ' +
        'across at least two lines inside the value column so we can assert that ' +
        'every continuation line receives the dim secondary style, not just the first.';
      const state: TerminalState = {
        kind: 'done',
        whatWasDone: 'shipped it',
        worthDoing: longWorthDoing,
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      const lines = out.split('\n');
      // Find the first line that contains 'worth doing'
      const worthIdx = lines.findIndex((l) => l.includes('worth doing'));
      expect(worthIdx).toBeGreaterThan(0);
      // The continuation line (worthIdx + 1) must exist and be a framed content
      // row (starts and ends with │), not a blank separator or affordance.
      const contLine = lines[worthIdx + 1];
      expect(contLine, 'expected worthDoing to wrap to a second line').toBeDefined();
      expect(contLine!.trim()).toMatch(/^│.*│$/);
      // The continuation line must contain non-whitespace value text — confirming
      // valueStyled(cont) emitted the actual text rather than an empty string.
      const contInner = contLine!.replace(/^│\s*/, '').replace(/\s*│$/, '').trim();
      expect(contInner.length, 'continuation line inner text must be non-empty').toBeGreaterThan(0);
      // Uniform geometry: every card line must have the same display width.
      const widths = lines.map((l) => displayWidth(l));
      expect(new Set(widths).size, `row widths not uniform: ${widths.join(',')}`).toBe(1);
    });
  });

  it('worthDoing field is rendered as a secondary-tier row', () => {
    withCols(80, () => {
      const state: TerminalState = {
        kind: 'done',
        whatWasDone: 'shipped it',
        worthDoing: 'High user impact, low risk',
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      expect(out).toContain('worth doing');
      expect(out).toContain('High user impact, low risk');
      // worth doing is secondary — it must appear after the blank separator row.
      const lines = out.split('\n');
      const worthIdx = lines.findIndex((l) => l.includes('worth doing'));
      expect(worthIdx).toBeGreaterThan(0);
      const prevLine = lines[worthIdx - 1] ?? '';
      expect(prevLine.trim()).toMatch(/^│\s+│$/);
    });
  });

  it('separator is absent when only secondary fields are present (no primary rows)', () => {
    // A done state where every primary field is absent but a secondary field
    // (worthDoing) is present. The blank separator must NOT appear because no
    // primary row was written — primaryWritten stays false.
    withCols(80, () => {
      const state: TerminalState = {
        kind: 'done',
        // No whatWasDone, evidence, changed, or deferred — only secondary rows.
        worthDoing: 'Worth doing for future sessions',
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      expect(out).toContain('worth doing');
      const lines = out.split('\n');
      // The blank separator between primary and secondary sections is a box row
      // that contains only whitespace between the │ rails. The only blank rows
      // that must exist are the structural top-blank (line index 1) and the
      // bottom-blank before the affordance — not an extra separator.
      const worthIdx = lines.findIndex((l) => l.includes('worth doing'));
      expect(worthIdx).toBeGreaterThan(0);
      const prevLine = lines[worthIdx - 1] ?? '';
      // The row before 'worth doing' must be the top blank row (index 1) or
      // another content row — it must NOT be a separator blank that follows a
      // primary row (since there are no primary rows). Concretely: worthIdx
      // must equal 2 (top + top-blank + worth-doing row), confirming no extra
      // separator was inserted.
      expect(worthIdx).toBe(2);
      // Sanity: the prev line is still a box row (blank structural row).
      expect(prevLine.trim()).toMatch(/^│\s+│$/);
    });
  });

  it('separator present between primary and secondary rows at pinned geometry', () => {
    // Pinned with withCols so the row geometry is deterministic: confirms the
    // blank separator is inserted exactly once between primary and secondary.
    withCols(80, () => {
      const state: TerminalState = {
        kind: 'done',
        whatWasDone: 'shipped it',
        notChecked: 'integration tests',
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      const lines = out.split('\n');
      const ncIdx = lines.findIndex((l) => l.includes('not checked'));
      expect(ncIdx).toBeGreaterThan(0);
      const prevLine = lines[ncIdx - 1] ?? '';
      // The row immediately before the first secondary row must be the blank
      // separator (box chrome with only whitespace inside).
      expect(prevLine.trim()).toMatch(/^│\s+│$/);
      // The row before the separator must be a primary content row (contains 'done').
      const beforeSep = lines[ncIdx - 2] ?? '';
      expect(beforeSep).toContain('done');
    });
  });
  it('collapses secondary section when total wrapped lines exceed threshold', () => {
    withCols(80, () => {
      const state: TerminalState = {
        kind: 'done',
        whatWasDone: 'shipped it',
        worthDoing: 'A very long recommendation that should wrap across many lines inside the value column to push the total secondary line count above the collapse threshold.',
        assumptions: 'The deploy target was staging, not production, so rollback is cheap and fast.',
        undoSteps: 'Revert the commit with git revert HEAD, then redeploy the previous version.',
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      // The collapsed hint must name the fields.
      expect(out).toContain('worth doing');
      expect(out).toContain('see afk trace show');
      // The full secondary values should NOT appear in the card.
      expect(out).not.toContain('staging');
      expect(out).not.toContain('Revert the commit');
    });
  });

  it('renders secondary section normally when under the collapse threshold', () => {
    withCols(80, () => {
      const state: TerminalState = {
        kind: 'done',
        whatWasDone: 'shipped it',
        worthDoing: 'Short recommendation',
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      expect(out).toContain('worth doing');
      expect(out).toContain('Short recommendation');
      expect(out).not.toContain('see afk trace show');
    });
  });

  // ── Cache eliminates double-render (F2 / #5671) ──────────────────────────
  //
  // The secondary section pre-renders each row once to measure total height,
  // then passes the cached wrapped lines to renderRow so
  // renderMarkdownToTerminal is never called twice for the same value.
  // This test spies on renderMarkdownToTerminal to assert that each secondary
  // row value is rendered exactly once, even though the height is measured
  // before the rows are emitted.
  it('cache: renderMarkdownToTerminal called exactly once per secondary row value (#5671)', () => {
    withCols(80, () => {
      const spy = vi.spyOn(formatter, 'renderMarkdownToTerminal');
      try {
        const state: TerminalState = {
          kind: 'done',
          whatWasDone: 'shipped it',
          worthDoing: 'Short recommendation',
          assumptions: 'Ran on main branch',
          rawBody: '',
        };
        renderVerdictCard(state);

        // Count calls whose first argument matches each secondary value.
        // renderMarkdownToTerminal is also called for the primary 'whatWasDone'
        // row, so we filter to the secondary values specifically.
        const worthCalls = spy.mock.calls.filter(
          ([val]) => val === 'Short recommendation',
        );
        const assumCalls = spy.mock.calls.filter(
          ([val]) => val === 'Ran on main branch',
        );
        expect(worthCalls, 'worthDoing rendered more than once').toHaveLength(1);
        expect(assumCalls, 'assumptions rendered more than once').toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// assumptions field render (#5385)
//
// Guards that the parsed `assumptions` field is wired into the verdict card
// as a secondary-tier row — the render gap identified in issue #5385.
// ────────────────────────────────────────────────────────────────────────────

describe('renderVerdictCard — assumptions field (#5385)', () => {
  it('renders assumptions as a secondary-tier row when present', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'wired the flag',
      assumptions: 'proceeded on main branch; no ask_question was declined',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).toContain('assumptions');
    expect(out).toContain('proceeded on main branch; no ask_question was declined');
  });

  it('omits assumptions row when field is absent', () => {
    const state: TerminalState = {
      kind: 'done',
      whatWasDone: 'wired the flag',
      rawBody: '',
    };
    const out = stripAnsi(renderVerdictCard(state));
    expect(out).not.toContain('assumptions');
  });

  it('assumptions is secondary tier — appears after primary rows with separator', () => {
    withCols(80, () => {
      const state: TerminalState = {
        kind: 'done',
        whatWasDone: 'shipped it',
        assumptions: 'used default config; operator confirmed intent',
        rawBody: '',
      };
      const out = stripAnsi(renderVerdictCard(state));
      const lines = out.split('\n');
      const assumIdx = lines.findIndex((l) => l.includes('assumptions'));
      expect(assumIdx).toBeGreaterThan(0);
      // A secondary row must be preceded by a blank separator row (box chrome with
      // only whitespace inside) since there is a primary row before it.
      const prevLine = lines[assumIdx - 1] ?? '';
      expect(prevLine.trim()).toMatch(/^│\s+│$/);
    });
  });

  it('absence: "Assumed:" label does not trigger the assumptions field', () => {
    // Probes the parser for false matches on assumption-adjacent labels.
    // "Assumed:" should NOT be captured as the `assumptions` field because
    // the parser needle is 'assumption' and 'assumed' does not contain it.
    const parsed = parseTerminalState(
      'Done\n- What was done: reviewed the diff\n- Assumed: branch is main',
    );
    // The parser may or may not capture "Assumed:" depending on needle matching —
    // the key assertion is that the verdict card does NOT show an "assumptions" row
    // from an "Assumed:" bullet, so this probes for false-positive rendering.
    const out = parsed ? stripAnsi(renderVerdictCard(parsed)) : '';
    // If "Assumed:" is NOT matched as assumptions, the row is absent (correct).
    // If it IS matched, we'd see the value — that would be a false positive.
    // The parser uses find('assumption') which checks b.label.includes('assumption');
    // 'assumed' does NOT include the substring 'assumption', so no match.
    expect(out).not.toContain('assumptions');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Long unbreakable token geometry (breakLongWords regression)
//
// An unbreakable token (URL, file path, commit SHA) wider than the inner card
// width must be character-split by wrapToWidth({ breakLongWords: true }) so
// that every rendered row stays within the terminal width and the right border
// (│) remains aligned. Without the fix, wrapToWidth defaulted to
// breakLongWords: false, letting the token overflow past innerW — padDisplayRight
// returned the overflowed text unchanged (pad=0), and the box geometry broke.
// ────────────────────────────────────────────────────────────────────────────

describe('renderVerdictCard — long unbreakable token geometry', () => {
  // A URL wide enough to exceed valueW at 80 cols (valueW ≈ innerW - labelW - 2).
  const LONG_URL =
    'https://github.com/example-org/very-long-repository-name/pull/1234/files#diff-abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';

  // A raw commit SHA that cannot be word-wrapped (no spaces).
  const LONG_SHA =
    'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef12';

  const urlState: TerminalState = {
    kind: 'done',
    whatWasDone: 'merged PR',
    evidence: LONG_URL,
    rawBody: '',
  };

  const shaState: TerminalState = {
    kind: 'done',
    whatWasDone: 'merged PR',
    evidence: LONG_SHA,
    rawBody: '',
  };

  const fallbackUrlState: TerminalState = {
    kind: 'done',
    rawBody: LONG_URL,
  };

  for (const cols of [40, 80]) {
    it(`structured rows: all rows ≤ ${cols} cols with a long URL in evidence`, () => {
      withCols(cols, () => {
        const lines = renderVerdictCard(urlState).split('\n');
        const widths = lines.map((l) => displayWidth(l));

        for (const [i, w] of widths.entries()) {
          expect(
            w,
            `line ${i} (${displayStripAnsi(lines[i] ?? '')}) exceeds ${cols} cols (width=${w})`,
          ).toBeLessThanOrEqual(cols);
        }

        // All rows must share the same display width — borders aligned.
        expect(new Set(widths).size, `row widths not uniform: ${widths.join(',')}`).toBe(1);
      });
    });

    it(`structured rows: right border │ on every row at ${cols} cols with a long URL`, () => {
      withCols(cols, () => {
        const lines = renderVerdictCard(urlState).split('\n');
        for (const [i, line] of lines.entries()) {
          const plain = displayStripAnsi(line);
          if (plain.includes('│')) {
            expect(plain.startsWith('│'), `line ${i} missing left │`).toBe(true);
            expect(plain.endsWith('│'), `line ${i} missing right │`).toBe(true);
          }
        }
      });
    });

    it(`structured rows: all rows ≤ ${cols} cols with an unbreakable SHA in evidence`, () => {
      withCols(cols, () => {
        const lines = renderVerdictCard(shaState).split('\n');
        const widths = lines.map((l) => displayWidth(l));

        for (const [i, w] of widths.entries()) {
          expect(
            w,
            `line ${i} (${displayStripAnsi(lines[i] ?? '')}) exceeds ${cols} cols`,
          ).toBeLessThanOrEqual(cols);
        }

        expect(new Set(widths).size, `row widths not uniform: ${widths.join(',')}`).toBe(1);
      });
    });

    it(`fallback body: all rows ≤ ${cols} cols with a long URL in rawBody`, () => {
      withCols(cols, () => {
        const lines = renderVerdictCard(fallbackUrlState).split('\n');
        const widths = lines.map((l) => displayWidth(l));

        for (const [i, w] of widths.entries()) {
          expect(
            w,
            `line ${i} (${displayStripAnsi(lines[i] ?? '')}) exceeds ${cols} cols`,
          ).toBeLessThanOrEqual(cols);
        }

        expect(new Set(widths).size, `row widths not uniform: ${widths.join(',')}`).toBe(1);
      });
    });
  }
});
