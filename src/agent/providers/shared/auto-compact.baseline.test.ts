/**
 * #5890: the auto-compaction threshold applies to the room ABOVE the session's
 * fixed footprint (system prompt + tool schemas + injected context), not to
 * the whole compaction budget. A fresh REPL already sends ~129k tokens against
 * a 200k budget, so `0.45 × 200k = 90k` fired after every single turn.
 */
import { describe, it, expect } from 'vitest';
import {
  autoCompactTriggerTokens,
  observeAutoCompactBaseline,
  safeAutoCompactThresholdFor,
  shouldAutoCompact,
} from './auto-compact.js';
import { maybeAutoCompact } from '../anthropic-direct/query-turn-driver.auto-compact.js';
import { AbortCoordinator } from './abort-coordinator.js';
import type { TurnDriverContext } from '../anthropic-direct/query-turn-driver.js';

const LIMIT = 200_000;
const FRESH_REPL = 129_000;

describe('autoCompactTriggerTokens', () => {
  it('is plain limit × threshold with no baseline (back-compat)', () => {
    expect(autoCompactTriggerTokens(LIMIT, 0.45)).toBe(90_000);
    expect(shouldAutoCompact(90_000, LIMIT, 0.45)).toBe(true);
    expect(shouldAutoCompact(89_999, LIMIT, 0.45)).toBe(false);
  });

  it('measures the threshold against the room above the baseline', () => {
    // 129k + (200k - 129k) × 0.45 = 160,950
    expect(autoCompactTriggerTokens(LIMIT, 0.45, FRESH_REPL)).toBe(160_950);
  });

  it('caps the trigger at limit × maxFraction', () => {
    expect(autoCompactTriggerTokens(LIMIT, 0.45, 190_000, 0.9)).toBe(180_000);
  });

  it('never caps below the plain threshold', () => {
    expect(autoCompactTriggerTokens(LIMIT, 0.5, 0, 0.3)).toBe(100_000);
  });

  it('clamps a baseline above the limit', () => {
    expect(autoCompactTriggerTokens(LIMIT, 0.45, 500_000)).toBe(LIMIT);
  });
});

describe('shouldAutoCompact with a large fixed footprint', () => {
  it('does not fire on a fresh session whose system prompt exceeds limit × threshold', () => {
    expect(shouldAutoCompact(FRESH_REPL, LIMIT, 0.45, FRESH_REPL)).toBe(false);
    expect(shouldAutoCompact(FRESH_REPL + 20_000, LIMIT, 0.45, FRESH_REPL)).toBe(false);
  });

  it('fires once conversation growth fills the threshold share of the remaining room', () => {
    expect(shouldAutoCompact(160_950, LIMIT, 0.45, FRESH_REPL)).toBe(true);
  });
});

describe('observeAutoCompactBaseline', () => {
  it('records the first footprint and only ever lowers it', () => {
    const owner = {};
    expect(observeAutoCompactBaseline(owner, FRESH_REPL)).toBe(FRESH_REPL);
    expect(observeAutoCompactBaseline(owner, 150_000)).toBe(FRESH_REPL);
    expect(observeAutoCompactBaseline(owner, 120_000)).toBe(120_000);
  });

  it('ignores unknown (<= 0) usage', () => {
    const owner = {};
    expect(observeAutoCompactBaseline(owner, 0)).toBe(0);
    observeAutoCompactBaseline(owner, 50_000);
    expect(observeAutoCompactBaseline(owner, 0)).toBe(50_000);
  });

  it('keeps baselines per owner', () => {
    const a = {};
    const b = {};
    observeAutoCompactBaseline(a, 100_000);
    expect(observeAutoCompactBaseline(b, 10_000)).toBe(10_000);
  });
});

describe('maybeAutoCompact (anthropic-direct) on a fresh large-prompt session', () => {
  function ctxWith(usages: number[]): { ctx: TurnDriverContext; compacts: () => number; next: () => void } {
    let calls = 0;
    let i = 0;
    const state = {
      autoCompactThreshold: 0.45,
      closed: false,
      requestedModel: 'opus',
      lastUsage: { contextWindowTokens: usages[0], stopReason: null, resultSubtype: 'success', isError: false },
    };
    const ctx = {
      state,
      initSessionId: 's',
      abort: new AbortCoordinator(),
      compact: async () => { calls++; return { compacted: false, messagesBefore: 0, messagesAfter: 0 }; },
    } as unknown as TurnDriverContext;
    return {
      ctx,
      compacts: () => calls,
      next: () => { i++; state.lastUsage = { ...state.lastUsage, contextWindowTokens: usages[i] }; },
    };
  }

  async function drain(ctx: TurnDriverContext): Promise<void> {
    for await (const _ of maybeAutoCompact(ctx)) { /* no events */ }
  }

  it('does not compact on the first turns of a 129k-footprint session at 0.45', async () => {
    const { ctx, compacts, next } = ctxWith([FRESH_REPL, 135_000, 145_000]);
    await drain(ctx); next(); await drain(ctx); next(); await drain(ctx);
    expect(compacts()).toBe(0);
  });

  it('compacts once growth crosses the trigger above the baseline', async () => {
    const { ctx, compacts, next } = ctxWith([FRESH_REPL, 165_000]);
    await drain(ctx); next(); await drain(ctx);
    expect(compacts()).toBe(1);
  });

  it('opus caps at the default safe fraction', () => {
    expect(safeAutoCompactThresholdFor('opus')).toBe(0.9);
  });
});
