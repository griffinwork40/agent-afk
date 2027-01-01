/**
 * #5890 review: after an auto-compaction, a session whose footprint cannot
 * drop below the trigger (MCP schemas added after turn 1, growing injected
 * context, large tool results in the kept turns) must not re-compact on every
 * turn. The cooldown requires usage to grow by a minimum share of the room
 * above the baseline past the post-compaction floor.
 */
import { describe, it, expect } from 'vitest';
import {
  AUTO_COMPACT_MIN_GAIN_FRACTION,
  autoCompactCooldownActive,
  noteAutoCompactAttempt,
} from './auto-compact.js';
import { maybeAutoCompact } from '../anthropic-direct/query-turn-driver.auto-compact.js';
import { AbortCoordinator } from './abort-coordinator.js';
import type { TurnDriverContext } from '../anthropic-direct/query-turn-driver.js';

const LIMIT = 200_000;

describe('autoCompactCooldownActive', () => {
  it('is inactive before any compaction', () => {
    expect(autoCompactCooldownActive({}, 150_000, LIMIT, 100_000, 0.9)).toBe(false);
  });

  it('records the first post-compaction footprint as the floor and skips that turn', () => {
    const owner = {};
    noteAutoCompactAttempt(owner, true, 170_000);
    expect(autoCompactCooldownActive(owner, 165_000, LIMIT, 100_000, 0.9)).toBe(true);
  });

  it('requires growth of MIN_GAIN × (limit − base) above the floor', () => {
    const owner = {};
    noteAutoCompactAttempt(owner, true, 170_000);
    autoCompactCooldownActive(owner, 140_000, LIMIT, 100_000, 0.9); // floor = 140k
    const gain = (LIMIT - 100_000) * AUTO_COMPACT_MIN_GAIN_FRACTION; // 10k
    expect(autoCompactCooldownActive(owner, 140_000 + gain - 1, LIMIT, 100_000, 0.9)).toBe(true);
    expect(autoCompactCooldownActive(owner, 140_000 + gain, LIMIT, 100_000, 0.9)).toBe(false);
  });

  it('a no-op compaction uses the current footprint as the floor', () => {
    const owner = {};
    noteAutoCompactAttempt(owner, false, 150_000);
    expect(autoCompactCooldownActive(owner, 155_000, LIMIT, 100_000, 0.9)).toBe(true);
    expect(autoCompactCooldownActive(owner, 160_000, LIMIT, 100_000, 0.9)).toBe(false);
  });

  it('never blocks at or above the overflow guard (limit × maxFraction)', () => {
    const owner = {};
    noteAutoCompactAttempt(owner, true, 185_000);
    expect(autoCompactCooldownActive(owner, 180_000, LIMIT, 100_000, 0.9)).toBe(false);
    expect(autoCompactCooldownActive(owner, 181_000, LIMIT, 100_000, 0.9)).toBe(false);
  });

  it('ignores unknown usage', () => {
    const owner = {};
    noteAutoCompactAttempt(owner, true, 170_000);
    expect(autoCompactCooldownActive(owner, 0, LIMIT, 100_000, 0.9)).toBe(false);
    // The pending floor survives the unknown reading.
    expect(autoCompactCooldownActive(owner, 150_000, LIMIT, 100_000, 0.9)).toBe(true);
  });
});

describe('maybeAutoCompact (anthropic-direct) cooldown', () => {
  function ctxWith(compacted: boolean) {
    let calls = 0;
    const state = {
      autoCompactThreshold: 0.45,
      closed: false,
      requestedModel: 'opus',
      lastUsage: null as null | Record<string, unknown>,
    };
    const ctx = {
      state,
      initSessionId: 's',
      abort: new AbortCoordinator(),
      compact: async () => { calls++; return { compacted, messagesBefore: 4, messagesAfter: 2 }; },
    } as unknown as TurnDriverContext;
    const turn = async (tokens: number) => {
      state.lastUsage = { contextWindowTokens: tokens, stopReason: null, resultSubtype: 'success', isError: false };
      for await (const _ of maybeAutoCompact(ctx)) { /* no events */ }
    };
    return { turn, compacts: () => calls };
  }

  it('does not re-compact every turn when the footprint stays above the trigger', async () => {
    // Baseline 100k → trigger 100k + 100k × 0.45 = 145k.
    const { turn, compacts } = ctxWith(true);
    await turn(100_000);
    await turn(150_000); // fires
    expect(compacts()).toBe(1);
    await turn(150_000); // post-compaction floor = 150k (still above trigger)
    await turn(152_000);
    await turn(155_000);
    expect(compacts()).toBe(1);
    await turn(160_000); // floor + 10% × 100k room → fires again
    expect(compacts()).toBe(2);
  });

  it('does not retry a no-op compaction every turn', async () => {
    const { turn, compacts } = ctxWith(false);
    await turn(100_000);
    await turn(150_000); // fires, no-op
    await turn(151_000);
    await turn(155_000);
    expect(compacts()).toBe(1);
    await turn(160_000);
    expect(compacts()).toBe(2);
  });
});
