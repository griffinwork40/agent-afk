import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderCompactResult, ProviderUsage } from '../../provider.js';
import { shrinkFractionFor, usageAfterCompaction } from './compaction.usage.js';

const usage: ProviderUsage = { inputTokens: 90_000, outputTokens: 10_000, contextWindowTokens: 150_000, stopReason: 'end_turn' };
const result = (over: Partial<ProviderCompactResult>): ProviderCompactResult =>
  ({ compacted: false, messagesBefore: 9, messagesAfter: 9, ...over });
const cleared = (bytesReclaimed: number) =>
  result({ reason: 'microcompacted', microcompaction: { blocksCleared: 1, bytesReclaimed } });

describe('usageAfterCompaction', () => {
  it('forgets the figure once history was summarized', () => {
    expect(usageAfterCompaction(usage, result({ compacted: true }))).toBeNull();
  });
  it('takes cleared tool results off the figure', () => {
    expect(usageAfterCompaction(usage, cleared(40_000))).toEqual({ ...usage, contextWindowTokens: 140_000 });
  });
  it('starts from input plus output when no window figure was recorded (a resumed session)', () => {
    const { contextWindowTokens: _omitted, ...seed } = usage;
    expect(usageAfterCompaction(seed, cleared(40_000))?.contextWindowTokens).toBe(90_000);
  });
  it('never goes negative', () => {
    expect(usageAfterCompaction(usage, cleared(10_000_000))?.contextWindowTokens).toBe(0);
  });
  it('keeps the same record when nothing changed', () => {
    expect(usageAfterCompaction(usage, result({ reason: 'summarization-failed: 503' }))).toBe(usage);
    expect(usageAfterCompaction(null, cleared(40_000))).toBeNull();
  });
});

describe('shrinkFractionFor', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it('stays at 0.7 where there is headroom and drops below the guard where there is not', () => {
    vi.stubEnv('AFK_COMPACT_SHRINK_FRACTION', undefined);
    expect(shrinkFractionFor('opus')).toBe(0.7);
    // 200k window less 64k output: the guard refuses above 0.68.
    expect(shrinkFractionFor('claude-haiku-4-5-20251001')).toBeLessThan(0.68);
  });
  it('lets an explicit setting win', () => {
    vi.stubEnv('AFK_COMPACT_SHRINK_FRACTION', '0.9');
    expect(shrinkFractionFor('claude-haiku-4-5-20251001')).toBe(0.9);
  });
});
