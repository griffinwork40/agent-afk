import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPACTION_TASK_ID,
  CompactionProgress,
  formatCompactionActivity,
  tickCompactionLabel,
} from './compaction-label.js';

describe('formatCompactionActivity', () => {
  it.each<[number, string]>([
    [-5_000, 'compacting earlier turns'],
    [0, 'compacting earlier turns'],
    [999, 'compacting earlier turns'],
    [1_000, 'compacting earlier turns · 1s'],
    [1_999, 'compacting earlier turns · 1s'],
    [4_000, 'compacting earlier turns · 4s'],
    [60_000, 'compacting earlier turns · 1m'],
    [75_000, 'compacting earlier turns · 1m 15s'],
    [Number.NaN, 'compacting earlier turns'],
  ])('%d ms', (ms, expected) => expect(formatCompactionActivity(ms)).toBe(expected));
});

describe('tickCompactionLabel', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 10_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  it('marks the banner dirty once per visible second and never flushes', () => {
    const composer = { markDirty: vi.fn(), flush: vi.fn() };
    const ctx = {
      lastProgressByTask: new Map([[COMPACTION_TASK_ID, new CompactionProgress(10_000)]]),
      overlayComposer: composer as never,
    };
    for (let now = 10_000; now <= 13_000; now += 80) tickCompactionLabel(ctx, now);
    expect(composer.markDirty.mock.calls).toEqual([['progress-banner'], ['progress-banner']]);
    tickCompactionLabel(ctx, 13_000);
    expect(composer.markDirty).toHaveBeenCalledTimes(3);
    expect(composer.flush).not.toHaveBeenCalled();
  });

  it('does nothing when no compaction is running', () => {
    const composer = { markDirty: vi.fn() };
    tickCompactionLabel({ lastProgressByTask: new Map(), overlayComposer: composer as never }, 99_000);
    expect(composer.markDirty).not.toHaveBeenCalled();
  });
});
