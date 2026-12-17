/**
 * Waiting verdict card: a turn that ended while the agent's own background
 * job keeps running. The card must read as live work in flight, never as a
 * halt, and must flag a Waiting claim the runtime cannot back (no live job).
 */

import { describe, it, expect } from 'vitest';
import { renderVerdictCard, summarizeVerdict } from './verdict-card.js';
import { createVerdictLedger } from './verdict-ledger.js';
import { parseTerminalState, type TerminalState } from './terminal-state.js';
import { displayWidth } from '../../display.js';

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

const waiting: TerminalState = {
  kind: 'waiting',
  waitingOn: 'proc-1a2b, the PR merge loop',
  onWake: 'report which PRs merged',
  progressAt: 'get_background_job_health proc-1a2b',
  rawBody: '',
};

describe('renderVerdictCard — waiting', () => {
  it('renders its own chip and rows', () => {
    const out = stripAnsi(renderVerdictCard(waiting));
    expect(out).toContain('◷ Waiting');
    expect(out).toContain('waiting on');
    expect(out).toContain('proc-1a2b, the PR merge loop');
    expect(out).toContain('on wake');
    expect(out).toContain('report which PRs merged');
    expect(out).toContain('progress');
  });

  it('never says halted or interrupted', () => {
    for (const meta of [undefined, { liveBackgroundJobs: 1 }, { liveBackgroundJobs: 0 }]) {
      const out = stripAnsi(renderVerdictCard(waiting, meta)).toLowerCase();
      expect(out).not.toContain('halted');
      expect(out).not.toContain('interrupted');
      expect(out).not.toContain('⏸');
    }
  });

  it('affordance points at where progress can be inspected', () => {
    const out = stripAnsi(renderVerdictCard(waiting, { liveBackgroundJobs: 1 }));
    expect(out).toContain('Progress: get_background_job_health proc-1a2b');
  });

  it('static affordance explains the session wakes when the job settles', () => {
    const out = stripAnsi(renderVerdictCard({ ...waiting, progressAt: undefined }));
    expect(out).toContain('this session wakes when it settles');
  });

  it('flags a Waiting claim with no live background job', () => {
    const out = stripAnsi(renderVerdictCard(waiting, { liveBackgroundJobs: 0 }));
    expect(out).toContain('No background job is running - nothing will wake this session.');
    expect(out).not.toContain('Progress: get_background_job_health');
  });

  it('liveBackgroundJobs is ignored for non-waiting kinds', () => {
    const out = stripAnsi(renderVerdictCard({ kind: 'done', whatWasDone: 'x', rawBody: '' }, { liveBackgroundJobs: 0 }));
    expect(out).not.toContain('No background job');
  });

  it('keeps a closed box at narrow widths (ASCII-safe affordance)', () => {
    const prev = process.stdout.columns;
    Object.defineProperty(process.stdout, 'columns', { value: 40, configurable: true });
    try {
      for (const meta of [{ liveBackgroundJobs: 0 }, { liveBackgroundJobs: 2 }]) {
        const widths = stripAnsi(renderVerdictCard(waiting, meta)).split('\n').map(displayWidth);
        expect(new Set(widths).size).toBe(1);
      }
    } finally {
      Object.defineProperty(process.stdout, 'columns', { value: prev, configurable: true });
    }
  });

  it('renders end to end from a parsed directive-shaped response', () => {
    const parsed = parseTerminalState('Launched.\n\n**Waiting**\n- Waiting on: bg-7 review agent\n- On wake: apply its fixes\n- Progress: /bg');
    expect(parsed).not.toBeNull();
    const out = stripAnsi(renderVerdictCard(parsed!));
    expect(out).toContain('◷ Waiting');
    expect(out).toContain('bg-7 review agent');
  });
});

describe('summarizeVerdict / ledger — waiting', () => {
  it('summarizes with the waiting chip and job', () => {
    const line = stripAnsi(summarizeVerdict(waiting, 120));
    expect(line).toContain('◷ Waiting');
    expect(line).toContain('proc-1a2b');
  });

  it('ledger rail labels the entry waiting, not interrupted', () => {
    const ledger = createVerdictLedger();
    ledger.push(waiting);
    const rail = stripAnsi(ledger.render() ?? '');
    expect(rail).toContain('waiting');
    expect(rail).not.toContain('interrupted');
    expect(ledger.entries()).toEqual(['waiting']);
  });
});
