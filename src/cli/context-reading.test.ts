/**
 * One context reading for the footer, status line and health rail (#5798).
 *
 * Each describe block pins one issue item; each case fails on e745d0aef.
 *
 * @module cli/context-reading.test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readContext, contextLimitForRepl } from './context-reading.js';
import { ContextSampler } from './context-sampler.js';
import { HealthRail } from './health-rail.js';
import { formatHealthRail } from './health-rail.format.js';
import { contextRatio, formatStatusFields } from './commands/interactive/shared.js';
import { footerContextRatio, printTurnFooter } from './commands/interactive/turn-handler.footer.js';
import { loadModelsCatalog } from '../agent/providers/openai-compatible/models-catalog.js';
import { contextWindowOverrideFor } from '../agent/session/model-slots.js';
import type { SessionStats } from './slash/types.js';

vi.mock('../agent/providers/openai-compatible/models-catalog.js', () => ({ loadModelsCatalog: vi.fn() }));
vi.mock('../agent/session/model-slots.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent/session/model-slots.js')>(),
  contextWindowOverrideFor: vi.fn(),
}));

const ASTRA = 'gpt-6.3-astra';
const OAUTH_WINDOW = 828_400; // 872K max × 95% effective (model-limits.astra.test.ts)
const API_WINDOW = 272_000;

function makeStats(model: string, footprints: number[] = []): SessionStats {
  return {
    totalTurns: footprints.length,
    totalCostUsd: 0,
    unpricedTurns: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    sessionStartTime: Date.now(),
    turnCosts: [],
    turnTokens: footprints.map((f) => ({ input: f, output: 0, cache: 0, footprint: f })),
    turns: [],
    model: model as SessionStats['model'],
    permissionMode: 'bypassPermissions',
  } as SessionStats;
}

let oauth = true;

/** A sampler wired as bootstrap.ts wires it: stamped from `stats`, with an auth signal. */
function stampedSampler(stats: SessionStats, payload: () => Record<string, unknown> = () => ({})): ContextSampler {
  return new ContextSampler(
    { getContextUsage: async () => payload() },
    {
      getStamp: () => ({ model: String(stats.model), turnSeq: stats.turnTokens.length }),
      isSubscriptionWire: (model) => oauth && model === ASTRA,
    },
  );
}

function footerText(stats: SessionStats, sampler?: ContextSampler): string {
  const lines: string[] = [];
  printTurnFooter({ durationMs: 1 }, stats, (l) => lines.push(l), sampler);
  return lines.join('\n');
}

/** The rail as the REPL drives it: update() with the shared ratio (turn-run.ts). */
function railRatio(stats: SessionStats, sampler: ContextSampler): number {
  const rail = new HealthRail({ getExtraRows: () => 0 });
  rail.update(stats, contextRatio(stats, sampler));
  return (rail as unknown as { snapshot: { contextRatio: number } }).snapshot.contextRatio;
}

beforeEach(() => {
  oauth = true;
  vi.mocked(contextWindowOverrideFor).mockReturnValue(undefined);
  vi.mocked(loadModelsCatalog).mockReturnValue(new Map([[ASTRA, {
    slug: ASTRA, context_window: 272_000, max_context_window: 872_000, effective_context_window_percent: 95,
  }]]) as unknown as ReturnType<typeof loadModelsCatalog>);
});

describe('item 1: status line, health rail and footer share one fresh reading', () => {
  it('prefers this turn’s footprint over an older cached sample on every surface', async () => {
    const stats = makeStats(ASTRA, [100_000]);
    const sampler = stampedSampler(stats, () => ({ totalTokens: 100_000, maxTokens: OAUTH_WINDOW }));
    await sampler.refresh(); // sampled after turn 1
    stats.turnTokens.push({ input: 0, output: 0, cache: 0, footprint: 600_000 }); // text-only turn 2, no resample
    stats.totalTurns = 2;
    const expected = 600_000 / OAUTH_WINDOW;
    expect(footerContextRatio(stats, sampler).ratio).toBeCloseTo(expected, 6);
    expect(formatStatusFields(stats, sampler).contextPct).toBeCloseTo(expected, 6);
    expect(formatStatusFields(stats, sampler).contextUsedTokens).toBe(600_000);
    expect(railRatio(stats, sampler)).toBeCloseTo(expected, 6);
  });

  it('uses a mid-turn provider sample newer than the last recorded turn', async () => {
    const stats = makeStats(ASTRA, [100_000]);
    const sampler = stampedSampler(stats, () => ({ totalTokens: 300_000, maxTokens: OAUTH_WINDOW }));
    await sampler.refresh(); // tool progress during turn 2, before recordTurn
    expect(readContext(stats, sampler)).toMatchObject({ used: 300_000, limit: OAUTH_WINDOW });
  });
});

describe('item 2: the no-sample fallback is auth-aware', () => {
  it('OAuth Astra at ~400K before any sample: footer, status line and rail agree, none OVER', () => {
    const stats = makeStats(ASTRA, [400_000]);
    const sampler = stampedSampler(stats); // never refreshed
    const expected = 400_000 / OAUTH_WINDOW;
    expect(footerContextRatio(stats, sampler).ratio).toBeCloseTo(expected, 6);
    expect(formatStatusFields(stats, sampler).contextPct).toBeCloseTo(expected, 6);
    expect(formatStatusFields(stats, sampler).contextLimit).toBe(OAUTH_WINDOW);
    const rail = railRatio(stats, sampler);
    expect(rail).toBeCloseTo(expected, 6);
    expect(formatHealthRail({
      totalTurns: 1, elapsedMs: 0, toolCalls: 0, activeSubs: 0, totalSubs: 0, activeProcs: 0, totalProcs: 0, contextRatio: rail,
    }, 200)).toContain('48%');
    expect(footerText(stats, sampler)).not.toContain('OVER');
  });

  it('keeps the API-key window when the model is not on the subscription wire', () => {
    oauth = false;
    const stats = makeStats(ASTRA, [400_000]);
    const sampler = stampedSampler(stats);
    expect(contextLimitForRepl(stats, sampler)).toBe(API_WINDOW);
    expect(footerText(stats, sampler)).toContain('OVER');
  });

  it('caches the provider window from a sample that has no usage yet', async () => {
    oauth = false; // the provider's maxTokens alone must carry the OAuth window
    const stats = makeStats(ASTRA);
    const sampler = stampedSampler(stats, () => ({ maxTokens: OAUTH_WINDOW }));
    await sampler.refresh(); // post-init: window known, no percentage
    expect(sampler.getLimit()).toEqual({ limit: OAUTH_WINDOW, model: ASTRA });
    stats.turnTokens.push({ input: 0, output: 0, cache: 0, footprint: 400_000 });
    stats.totalTurns = 1;
    expect(footerContextRatio(stats, sampler).limit).toBe(OAUTH_WINDOW);
    expect(footerText(stats, sampler)).not.toContain('OVER');
  });
});

describe('item 3: a window sampled for another model is not reused after /model', () => {
  it('ignores the old window and resamples off-cadence on the next turn', async () => {
    let window = OAUTH_WINDOW;
    const stats = makeStats(ASTRA, [100_000]);
    const sampler = stampedSampler(stats, () => ({ totalTokens: 100_000, maxTokens: window }));
    await sampler.refresh();
    stats.model = 'gpt-4o' as SessionStats['model']; // `/model gpt-4o` (128K)
    stats.turnTokens.push({ input: 0, output: 0, cache: 0, footprint: 140_000 });
    stats.totalTurns = 2;
    expect(footerContextRatio(stats, sampler).limit).toBe(128_000);
    expect(formatStatusFields(stats, sampler).contextLimit).toBe(128_000);
    expect(footerText(stats, sampler)).toContain('OVER 128k');
    window = 128_000;
    await sampler.onTurn(2); // turn 2 is off the 1,4,7 cadence
    expect(sampler.getLimit()).toEqual({ limit: 128_000, model: 'gpt-4o' });
  });
});

describe('item 4: the OVER line reports the real overage on the sampler path', () => {
  it('computes the overage from used - limit, not the clamped ratio', async () => {
    const stats = { ...makeStats('gpt-4o'), totalTurns: 3 }; // resumed: no live turn tokens
    const sampler = new ContextSampler({ getContextUsage: async () => ({ totalTokens: 150_000, maxTokens: 128_000, percentage: 100 }) });
    await sampler.refresh();
    expect(sampler.getRatio()).toBe(1); // the cached ratio is still clamped
    const text = footerText(stats, sampler);
    expect(text).toContain('OVER 128k');
    expect(text).toContain('by ~22k tokens');
    expect(text).not.toContain('~0 tokens');
  });
});
