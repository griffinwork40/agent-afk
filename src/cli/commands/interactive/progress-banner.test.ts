/**
 * Regression tests for progress-banner terminal-width clamping.
 *
 * Verifies that every public function in progress-banner.ts enforces a hard
 * upper bound on rendered line width so that long descriptions, summaries, and
 * agent labels never wrap onto a second terminal row and corrupt multi-line
 * REPL layout.
 *
 * The `columns` parameter is used to inject a deterministic width so these
 * tests are not coupled to the real `process.stdout.columns` value.
 *
 * The `displayWidth` helper from display.ts is used to measure stripped lines
 * in the same way the clamping logic does internally, ensuring the assertions
 * are about display columns rather than raw byte length.
 */

import { describe, it, expect } from 'vitest';
import chalk from 'chalk';
import { displayWidth, stripAnsi } from '../../display.js';
import {
  deriveProgressActivity,
  formatProgressBanner,
  formatProgressSummary,
  formatRateLimitActivity,
  formatSubagentCompletion,
  emitSubagentCompletion,
} from './progress-banner.js';
import type { ProgressEvent } from '../../../agent/types.js';
import type { CompletionWriter } from './shared.js';
import type { SubagentCompleteInfo } from '../../../agent/default-hook-registry.js';

// Force color output so ANSI sequences are present in the rendered strings and
// the ANSI-aware truncation path is exercised (not just plain-text slicing).
const savedLevel = chalk.level;
chalk.level = 3;

const mkEvent = (overrides: Partial<ProgressEvent> & { description: string }): ProgressEvent => ({
  taskId: 'test-task',
  totalTokens: 0,
  toolUses: 0,
  durationMs: 0,
  ...overrides,
});

// A string long enough to overflow any reasonable narrow terminal.
const LONG = 'A'.repeat(300);

describe('progress-banner — terminal width clamping', () => {
  describe('formatProgressBanner', () => {
    it('clamps each line to the provided column width', () => {
      const cols = 60;
      const lines = formatProgressBanner(mkEvent({ description: LONG }), cols);
      for (const line of lines) {
        expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
      }
    });

    it('clamps the description line when no summary is present', () => {
      const cols = 40;
      const lines = formatProgressBanner(mkEvent({ description: LONG }), cols);
      expect(lines).toHaveLength(1);
      expect(displayWidth(stripAnsi(lines[0]!))).toBeLessThanOrEqual(cols);
    });

    it('clamps both lines independently when summary is present', () => {
      const cols = 50;
      const lines = formatProgressBanner(
        mkEvent({ description: LONG, summary: LONG }),
        cols,
      );
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
      }
    });

    it('appends an ellipsis when a line is truncated', () => {
      const cols = 30;
      const lines = formatProgressBanner(mkEvent({ description: LONG }), cols);
      expect(stripAnsi(lines[0]!)).toMatch(/…$/);
    });

    it('does NOT truncate lines that fit within the column width', () => {
      const cols = 200;
      const description = 'Short description';
      const lines = formatProgressBanner(mkEvent({ description }), cols);
      const stripped = stripAnsi(lines[0]!);
      expect(stripped).toContain(description);
      expect(stripped).not.toMatch(/…/);
    });

    it('clamps lines containing ANSI color codes without corrupting escapes', () => {
      const cols = 60;
      const lines = formatProgressBanner(
        mkEvent({ description: LONG, lastToolName: 'Bash', toolUses: 5 }),
        cols,
      );
      for (const line of lines) {
        // displayWidth strips ANSI before measuring — the bound is on visible chars.
        expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
        // The raw string must not contain a stray ESC that is not part of a
        // complete CSI/SGR sequence (i.e. no broken ANSI mid-truncation).
        const stripped = stripAnsi(line);
        // After stripping all valid ANSI, nothing that looks like a broken
        // escape sequence should remain.
        expect(stripped).not.toMatch(/\x1b/);
      }
    });

    it('falls back gracefully when columns is Infinity (no clamping)', () => {
      const lines = formatProgressBanner(mkEvent({ description: LONG }), Infinity);
      // With Infinity, the full description should be present (no truncation).
      expect(stripAnsi(lines[0]!)).toContain(LONG);
    });
  });

  // Regression: ESC soft-stop must give immediate visible feedback. When the
  // banner is asked to render in the stopping state (soft-stop requested but the
  // turn hasn't finished tearing down), it must swap to a clear "stopping…"
  // indicator and drop the now-misleading "esc to interrupt" hint — the
  // interrupt has already been accepted. Normal streaming must be untouched.
  describe('formatProgressBanner — stopping state', () => {
    it('shows a "stopping…" indicator when the stopping flag is set', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'Tool-use loop', summary: 'round 3: bash ls', lastToolName: 'Bash', toolUses: 5 }),
        Infinity,
        undefined,
        true,
      );
      const joined = stripAnsi(lines.join('\n'));
      expect(joined).toContain('stopping…');
    });

    it('drops the "esc to interrupt" hint in the stopping state (interrupt already accepted)', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'Tool-use loop', lastToolName: 'Bash', toolUses: 5 }),
        Infinity,
        undefined,
        true,
      );
      const joined = stripAnsi(lines.join('\n'));
      expect(joined).not.toContain('esc to interrupt');
    });

    it('replaces the activity/summary clause with "stopping…" (does not show the stale tool clause)', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'Tool-use loop', summary: 'round 3: bash ls' }),
        Infinity,
        'Now checking the config loader',
        true,
      );
      const joined = stripAnsi(lines.join('\n'));
      expect(joined).toContain('stopping…');
      // The in-flight activity clause and tool summary are the "what it WAS
      // doing" signal — suppressed once the user has asked it to stop.
      expect(joined).not.toContain('Now checking the config loader');
      expect(joined).not.toContain('round 3: bash ls');
    });

    it('does NOT show the stopping indicator during normal streaming (flag unset)', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'Tool-use loop', summary: 'round 3: bash ls', lastToolName: 'Bash', toolUses: 5 }),
        Infinity,
      );
      const joined = stripAnsi(lines.join('\n'));
      expect(joined).not.toContain('stopping…');
      // Normal streaming keeps the interrupt hint.
      expect(joined).toContain('esc to interrupt');
      // No live foreground target was passed → no Ctrl+B hint.
      expect(joined).not.toContain('ctrl+b');
    });

    it('does NOT show the stopping indicator when the flag is explicitly false', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'Tool-use loop', lastToolName: 'Bash' }),
        Infinity,
        undefined,
        false,
      );
      expect(stripAnsi(lines.join('\n'))).not.toContain('stopping…');
    });

    it('clamps the stopping banner to the provided column width', () => {
      const cols = 40;
      const lines = formatProgressBanner(mkEvent({ description: LONG }), cols, undefined, true);
      for (const line of lines) {
        expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
      }
    });
  });

  describe('formatProgressBanner — sanitization (LLM-sourced fields)', () => {
    it('strips ANSI escapes injected via description', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'evil\x1b[2Jtask' }),
        Infinity,
      );
      // stripAnsi in the assertion would mask the bug — assert on the RAW
      // string: the injected CSI must not survive into the rendered output.
      expect(lines[0]!).not.toContain('\x1b[2J');
      // sanitizeLabel strips the complete CSI sequence (no residual space).
      expect(stripAnsi(lines[0]!)).toContain('eviltask');
    });

    it('strips control bytes injected via summary', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task', summary: 'sum\x07mary\x0d' }),
        Infinity,
      );
      expect(lines[1]!).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      expect(stripAnsi(lines[1]!)).toContain('sum mary');
    });

    it('collapses newlines in the activity clause to a single line', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task' }),
        Infinity,
        'line one\nline two',
      );
      expect(lines).toHaveLength(2);
      expect(lines[1]!).not.toContain('\n');
      expect(stripAnsi(lines[1]!)).toContain('line one line two');
    });
  });

  describe('formatProgressBanner — activity precedence', () => {
    it('prefers activity over summary on the detail line', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task', summary: 'round 3: bash ls' }),
        Infinity,
        'Now checking the config loader',
      );
      expect(lines).toHaveLength(2);
      expect(stripAnsi(lines[1]!)).toContain('Now checking the config loader');
      expect(stripAnsi(lines[1]!)).not.toContain('round 3: bash ls');
    });

    it('falls back to summary when activity is undefined', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task', summary: 'round 3: bash ls' }),
        Infinity,
      );
      expect(lines).toHaveLength(2);
      expect(stripAnsi(lines[1]!)).toContain('round 3: bash ls');
    });

    it('falls back to summary when activity is whitespace-only', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task', summary: 'round 3: bash ls' }),
        Infinity,
        '   ',
      );
      expect(stripAnsi(lines[1]!)).toContain('round 3: bash ls');
    });

    it('renders single-line description form when neither activity nor summary exists', () => {
      const lines = formatProgressBanner(mkEvent({ description: 'task' }), Infinity);
      expect(lines).toHaveLength(1);
    });
  });

  describe('formatProgressBanner — path elision on the detail line', () => {
    // The provider's per-round headline embeds raw absolute paths
    // (`summarizeToolInput` preserves them verbatim). Un-elided, a worktree path
    // consumed the whole row and clipped away the part that says what the command
    // actually DOES — the operator watched `cd /Users/…/pr796-review-fix && git
    // rev-…` for minutes without ever seeing the verb. `shortenPaths` collapses
    // absolute paths to their basename, which the tool lane already did but the
    // banner did not.
    const LONG =
      'round 7: bash cd /Users/griffinlong/Projects/open_source/agent-afk/.afk-worktrees/pr796-review-fix && git rev-parse HEAD';

    it('collapses an absolute path in the summary to its basename', () => {
      const lines = formatProgressBanner(mkEvent({ description: 'task', summary: LONG }), Infinity);
      const detail = stripAnsi(lines[1]!);
      expect(detail).toContain('pr796-review-fix');
      expect(detail).not.toContain('/Users/griffinlong/Projects');
    });

    it('keeps the informative tail visible at a realistic terminal width', () => {
      // At 100 columns the un-elided form (4 indent + 122 chars) overflows and the
      // trailing verb is the first thing truncated away. Elided, it fits.
      const lines = formatProgressBanner(mkEvent({ description: 'task', summary: LONG }), 100);
      expect(stripAnsi(lines[1]!)).toContain('git rev-parse HEAD');
    });

    it('elides the activity clause too, not just the summary', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task', summary: 'unused' }),
        Infinity,
        'worker · round 2: Read /Users/griffinlong/Projects/open_source/agent-afk/src/cli/palette.ts',
      );
      const detail = stripAnsi(lines[1]!);
      expect(detail).toContain('palette.ts');
      expect(detail).not.toContain('/Users/griffinlong');
    });

    it('leaves URLs intact — only filesystem paths collapse', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task', summary: 'round 1: web_scrape https://example.com/a/b/c/d' }),
        Infinity,
      );
      expect(stripAnsi(lines[1]!)).toContain('https://example.com/a/b/c/d');
    });

    it('still sanitizes control bytes before eliding', () => {
      const lines = formatProgressBanner(
        mkEvent({ description: 'task', summary: 'round 1: bash\u0007 cat /a/b/c/secrets.txt' }),
        Infinity,
      );
      const detail = stripAnsi(lines[1]!);
      expect(detail).not.toContain('\u0007');
      expect(detail).toContain('secrets.txt');
    });
  });

  describe('deriveProgressActivity', () => {
    it('returns undefined for an empty buffer', () => {
      expect(deriveProgressActivity('', 80)).toBeUndefined();
    });

    it('returns undefined for a whitespace-only buffer', () => {
      expect(deriveProgressActivity('   \n  ', 80)).toBeUndefined();
    });

    it('extracts the latest in-flight clause after a sentence boundary', () => {
      const buffer = 'First I read the file. Now checking the dispatcher wiring';
      expect(deriveProgressActivity(buffer, 120)).toBe('Now checking the dispatcher wiring');
    });

    it('truncates overlong clauses with an ellipsis', () => {
      const clause = 'B'.repeat(500);
      const out = deriveProgressActivity(clause, 60);
      expect(out).toBeDefined();
      expect(out!.length).toBeLessThanOrEqual(60 - 10);
      expect(out).toMatch(/…$/);
    });
  });

  describe('formatProgressSummary', () => {
    it('clamps the summary line to the provided column width', () => {
      const cols = 60;
      const line = formatProgressSummary(mkEvent({ description: LONG }), cols);
      expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
    });

    it('appends an ellipsis when the summary line is truncated', () => {
      const cols = 30;
      const line = formatProgressSummary(mkEvent({ description: LONG }), cols);
      expect(stripAnsi(line)).toMatch(/…$/);
    });

    it('does NOT truncate when the line fits within the column width', () => {
      const cols = 200;
      const description = 'Short task';
      const line = formatProgressSummary(mkEvent({ description }), cols);
      expect(stripAnsi(line)).toContain(description);
      expect(stripAnsi(line)).not.toMatch(/…/);
    });

    it('falls back gracefully when columns is Infinity (no clamping)', () => {
      const line = formatProgressSummary(mkEvent({ description: LONG }), Infinity);
      expect(stripAnsi(line)).toContain(LONG);
    });
  });

  describe('formatSubagentCompletion', () => {
    it('clamps the completion line to the provided column width', () => {
      const cols = 50;
      const line = formatSubagentCompletion(
        { subagentId: LONG, status: 'succeeded' },
        cols,
      );
      expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
    });

    it('clamps lines with a very long agentType label', () => {
      const cols = 40;
      const line = formatSubagentCompletion(
        { subagentId: 'sa-1', status: 'failed', agentType: LONG },
        cols,
      );
      expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
    });

    it('appends an ellipsis when the line is truncated', () => {
      const cols = 20;
      const line = formatSubagentCompletion(
        { subagentId: LONG, status: 'succeeded' },
        cols,
      );
      expect(stripAnsi(line)).toMatch(/…$/);
    });

    it('does NOT truncate when the label fits within the column width', () => {
      const cols = 200;
      const label = 'research-agent';
      const line = formatSubagentCompletion(
        { subagentId: 'sa-x', status: 'succeeded', agentType: label },
        cols,
      );
      expect(stripAnsi(line)).toContain(label);
      expect(stripAnsi(line)).not.toMatch(/…/);
    });

    it('falls back gracefully when columns is Infinity (no clamping)', () => {
      const line = formatSubagentCompletion(
        { subagentId: LONG, status: 'succeeded' },
        Infinity,
      );
      expect(stripAnsi(line)).toContain(LONG);
    });
  });

  // Regression: the compositor/scrollback overlap on parallel subagent
  // completion (`compose`/devils-advocate). The SubagentStop hook fires
  // Channel B (`✓ <node> · <time>`) independently of the parent turn's SDK
  // events; in the REPL the ToolLane (Channel A) already renders each
  // foreground subagent, so Channel B must be suppressed WHILE the live
  // overlay owns the surface — otherwise its uncoordinated commitAbove races
  // the OverlayComposer and corrupts the compositor's row-accounting (ghost
  // ◉ markers + swallowed committed lines). Previously UNCOVERED: no test
  // combined concurrent subagent completions with a live-overlay commit gate.
  describe('emitSubagentCompletion — turn-scoped suppression gate', () => {
    function makeWriter(): { writer: CompletionWriter; committed: string[] } {
      const committed: string[] = [];
      const writer: CompletionWriter = {
        fn: (line) => committed.push(line),
        idleFn: (line) => committed.push(line),
      };
      return { writer, committed };
    }
    const info = (id: string): SubagentCompleteInfo => ({
      subagentId: id,
      status: 'succeeded',
      durationMs: 28_000,
      agentType: id,
    });

    it('emits the completion line when NOT suppressed (between turns / chat)', () => {
      const { writer, committed } = makeWriter();
      emitSubagentCompletion(writer, info('da-paranoid'));
      expect(committed).toHaveLength(1);
      expect(stripAnsi(committed[0]!)).toContain('da-paranoid');
    });

    it('drops the completion line when suppressed (live foreground overlay)', () => {
      const { writer, committed } = makeWriter();
      writer.suppressSubagentCompletion = true;
      emitSubagentCompletion(writer, info('da-pragmatist'));
      expect(committed).toHaveLength(0);
    });

    it('suppresses every concurrent sibling while the overlay is live (no double-render)', () => {
      // The screenshot case: 3 parallel critics finishing on independent
      // schedules. With the overlay live, NONE of the ✓ lines commit — the
      // ToolLane tree is the sole completion record, so no interleaved
      // commitAbove perturbs the frame geometry.
      const { writer, committed } = makeWriter();
      writer.suppressSubagentCompletion = true;
      for (const id of ['da-paranoid', 'da-pragmatist', 'da-architect']) {
        emitSubagentCompletion(writer, info(id));
      }
      expect(committed).toHaveLength(0);

      // Once the turn ends and suppression clears, a late (backgrounded)
      // completion surfaces again — Channel B is only muted, never removed.
      writer.suppressSubagentCompletion = false;
      emitSubagentCompletion(writer, info('bg-late'));
      expect(committed).toHaveLength(1);
      expect(stripAnsi(committed[0]!)).toContain('bg-late');
    });

    it('treats an undefined flag as not-suppressed (default behavior preserved)', () => {
      const { writer, committed } = makeWriter();
      expect(writer.suppressSubagentCompletion).toBeUndefined();
      emitSubagentCompletion(writer, info('sa-default'));
      expect(committed).toHaveLength(1);
    });

    // Teardown-race: the SubagentStop hook fires AFTER teardownTurn resets
    // suppressSubagentCompletion to false, but the tool lane already rendered
    // the Done row during the turn (renderedSubagentIds was populated then).
    // Without the set-based guard the duplicate Channel B line would slip through.
    it('suppresses a completion whose Done row the tool lane already rendered (teardown race)', () => {
      const { writer, committed } = makeWriter();
      // Simulate armAndWire: flag true + fresh id set for the new turn.
      writer.suppressSubagentCompletion = true;
      writer.renderedSubagentIds = new Set();

      // Simulate finalizeSubagent recording the id when it commits the Done row.
      writer.renderedSubagentIds.add('late-grandchild');

      // Simulate teardownTurn resetting the turn-scoped flag (but NOT the set).
      writer.suppressSubagentCompletion = false;

      // Now the SubagentStop hook fires — the flag is false, but the id is in the set.
      emitSubagentCompletion(writer, info('late-grandchild'));
      expect(committed).toHaveLength(0);
    });

    it('does not suppress a new completion whose id is not in renderedSubagentIds', () => {
      const { writer, committed } = makeWriter();
      writer.suppressSubagentCompletion = false;
      writer.renderedSubagentIds = new Set(['other-agent']);
      // 'background-job' was never rendered by the tool lane — should surface.
      emitSubagentCompletion(writer, info('background-job'));
      expect(committed).toHaveLength(1);
      expect(stripAnsi(committed[0]!)).toContain('background-job');
    });

    // Error-path teardown-race: mirrors the done-path variant above but via
    // the error branch (settleSubagentError) which also calls
    // renderedSubagentIds.add. Without the set-based guard the Channel B
    // completion line would slip through after teardownTurn resets
    // suppressSubagentCompletion to false, producing a duplicate ✓ line for
    // a subagent that the tool lane already rendered with an error row.
    it('suppresses a completion whose Error row the tool lane already rendered (error-path teardown race)', () => {
      const { writer, committed } = makeWriter();
      // Simulate armAndWire: flag true + fresh id set for the new turn.
      writer.suppressSubagentCompletion = true;
      writer.renderedSubagentIds = new Set();

      // Simulate the error branch recording the id (mirrors settleSubagentError
      // → stream-renderer-subagent.ts 'error' case which calls
      // ctx.completionWriter.renderedSubagentIds.add(sourceId)).
      writer.renderedSubagentIds.add('errored-grandchild');

      // Simulate teardownTurn resetting the turn-scoped flag (but NOT the set).
      writer.suppressSubagentCompletion = false;

      // Now the SubagentStop hook fires — the flag is false, but the id is in
      // the set because the error path already recorded it.
      emitSubagentCompletion(writer, info('errored-grandchild'));
      expect(committed).toHaveLength(0);
    });
  });
});

describe('formatRateLimitActivity', () => {
  it('rounds a whole-second retry-after to ~Ns', () => {
    expect(formatRateLimitActivity(70_000)).toBe('rate-limited · retrying in ~70s');
  });

  it('rounds a fractional retry-after UP to the next whole second', () => {
    // 70_001ms → 71s (ceil), so a partial second is never under-reported.
    expect(formatRateLimitActivity(70_001)).toBe('rate-limited · retrying in ~71s');
    // 29_500ms → 30s.
    expect(formatRateLimitActivity(29_500)).toBe('rate-limited · retrying in ~30s');
  });

  it('shows ~1s for a sub-second retry-after rather than ~0s', () => {
    expect(formatRateLimitActivity(500)).toBe('rate-limited · retrying in ~1s');
    expect(formatRateLimitActivity(1)).toBe('rate-limited · retrying in ~1s');
  });

  it('drops the ETA when retryAfterMs is undefined', () => {
    expect(formatRateLimitActivity(undefined)).toBe('rate-limited · retrying…');
  });

  it('drops the ETA for a zero or negative delay (no positive time to show)', () => {
    expect(formatRateLimitActivity(0)).toBe('rate-limited · retrying…');
    expect(formatRateLimitActivity(-5_000)).toBe('rate-limited · retrying…');
  });

  it('drops the ETA for a non-finite delay (defensive)', () => {
    expect(formatRateLimitActivity(Number.NaN)).toBe('rate-limited · retrying…');
    expect(formatRateLimitActivity(Number.POSITIVE_INFINITY)).toBe('rate-limited · retrying…');
  });
});

describe('formatProgressBanner — parallel fan-out indicator', () => {
  const baseEvent = mkEvent({ description: 'Working' });

  it('does not show "N running" when runningCount is undefined', () => {
    const lines = formatProgressBanner(baseEvent, Infinity);
    expect(lines.join('')).not.toContain('running');
  });

  it('does not show "N running" when runningCount is 0', () => {
    const lines = formatProgressBanner(baseEvent, Infinity, undefined, undefined, 0);
    expect(lines.join('')).not.toContain('running');
  });

  it('does not show "N running" when runningCount is 1 (no fan-out)', () => {
    const lines = formatProgressBanner(baseEvent, Infinity, undefined, undefined, 1);
    expect(lines.join('')).not.toContain('running');
  });

  it('shows "2 running" when runningCount is 2', () => {
    const lines = formatProgressBanner(baseEvent, Infinity, undefined, undefined, 2);
    expect(stripAnsi(lines.join(''))).toContain('2 running');
  });

  it('shows "5 running" when runningCount is 5', () => {
    const lines = formatProgressBanner(baseEvent, Infinity, undefined, undefined, 5);
    expect(stripAnsi(lines.join(''))).toContain('5 running');
  });

  it('includes the fan-out indicator BEFORE the interrupt hint', () => {
    const lines = formatProgressBanner(baseEvent, Infinity, undefined, undefined, 3);
    const text = stripAnsi(lines.join(''));
    const runningIdx = text.indexOf('3 running');
    const escIdx = text.indexOf('esc to interrupt');
    expect(runningIdx).toBeGreaterThan(-1);
    expect(escIdx).toBeGreaterThan(-1);
    expect(runningIdx).toBeLessThan(escIdx);
  });

  it('keeps "N running" badge in stopping state; drops only the interrupt hint', () => {
    // Stopping drops the interrupt hint but the fan-out count should still appear
    // in the stats tail — it describes state (N agents running), not user action.
    const lines = formatProgressBanner(baseEvent, Infinity, undefined, true, 4);
    const text = stripAnsi(lines.join(''));
    expect(text).toContain('4 running');
    expect(text).not.toContain('esc to interrupt');
  });

  it('clamps the banner with the fan-out indicator to the column width', () => {
    const cols = 60;
    const lines = formatProgressBanner(
      mkEvent({ description: 'A'.repeat(200) }),
      cols,
      undefined,
      undefined,
      7,
    );
    for (const line of lines) {
      expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
    }
  });
});

// Restore chalk level after tests run.
chalk.level = savedLevel;
