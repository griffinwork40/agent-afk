import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TOP_LEVEL_AUTO_COMPACT_THRESHOLD,
  resolveTopLevelAutoCompact,
  topLevelAutoCompactFor,
} from './auto-compact.js';
import { parseAutoCompactBlock } from './json-tier-parse.auto-compact.js';
import { _resetConfigCache } from '../config.js';

const NO_ENV = { AFK_AUTO_COMPACT: undefined, AFK_AUTO_COMPACT_THRESHOLD: undefined };

describe('resolveTopLevelAutoCompact', () => {
  it('defaults to enabled at 0.45 when nothing is configured', () => {
    expect(DEFAULT_TOP_LEVEL_AUTO_COMPACT_THRESHOLD).toBe(0.45);
    expect(resolveTopLevelAutoCompact(undefined, NO_ENV)).toEqual({ threshold: 0.45 });
  });

  it('honours the config-file threshold', () => {
    expect(resolveTopLevelAutoCompact({ threshold: 0.8 }, NO_ENV)).toEqual({ threshold: 0.8 });
  });

  it('config enabled:false disables', () => {
    expect(resolveTopLevelAutoCompact({ enabled: false, threshold: 0.6 }, NO_ENV)).toBe(false);
  });

  it('env threshold beats config threshold', () => {
    expect(resolveTopLevelAutoCompact({ threshold: 0.8 }, { ...NO_ENV, AFK_AUTO_COMPACT_THRESHOLD: '0.3' }))
      .toEqual({ threshold: 0.3 });
  });

  it.each(['0', 'false', 'no', 'OFF'])('AFK_AUTO_COMPACT=%s disables even when config enables', (v) => {
    expect(resolveTopLevelAutoCompact({ enabled: true }, { ...NO_ENV, AFK_AUTO_COMPACT: v })).toBe(false);
  });

  it('AFK_AUTO_COMPACT=1 re-enables over config enabled:false', () => {
    expect(resolveTopLevelAutoCompact({ enabled: false, threshold: 0.7 }, { ...NO_ENV, AFK_AUTO_COMPACT: '1' }))
      .toEqual({ threshold: 0.7 });
  });

  it('ignores an unrecognised AFK_AUTO_COMPACT value', () => {
    expect(resolveTopLevelAutoCompact({ enabled: false }, { ...NO_ENV, AFK_AUTO_COMPACT: 'maybe' })).toBe(false);
    expect(resolveTopLevelAutoCompact(undefined, { ...NO_ENV, AFK_AUTO_COMPACT: 'maybe' })).toEqual({ threshold: 0.45 });
  });

  it.each(['0', '1', '1.5', '-0.2', 'abc', 'NaN', 'Infinity', ' '])(
    'invalid env threshold %j falls back without throwing', (v) => {
      expect(resolveTopLevelAutoCompact({ threshold: 0.6 }, { ...NO_ENV, AFK_AUTO_COMPACT_THRESHOLD: v }))
        .toEqual({ threshold: 0.6 });
      expect(resolveTopLevelAutoCompact(undefined, { ...NO_ENV, AFK_AUTO_COMPACT_THRESHOLD: v }))
        .toEqual({ threshold: 0.45 });
    },
  );

  it('an invalid config threshold falls back to the default', () => {
    expect(resolveTopLevelAutoCompact({ threshold: 2 }, NO_ENV)).toEqual({ threshold: 0.45 });
  });
});

describe('resolveTopLevelAutoCompact — real env + config tiers', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env['AFK_AUTO_COMPACT'];
    delete process.env['AFK_AUTO_COMPACT_THRESHOLD'];
    _resetConfigCache();
  });
  afterEach(() => {
    process.env = { ...saved };
    _resetConfigCache();
    vi.unstubAllEnvs();
  });

  it('reads AFK_AUTO_COMPACT_THRESHOLD and AFK_AUTO_COMPACT from the env registry', () => {
    vi.stubEnv('AFK_AUTO_COMPACT_THRESHOLD', '0.55');
    expect(resolveTopLevelAutoCompact(undefined)).toEqual({ threshold: 0.55 });
    vi.stubEnv('AFK_AUTO_COMPACT', 'off');
    expect(resolveTopLevelAutoCompact(undefined)).toBe(false);
  });
});

describe('topLevelAutoCompactFor', () => {
  it('keeps an explicit caller value (including false)', () => {
    expect(topLevelAutoCompactFor(false)).toBe(false);
    expect(topLevelAutoCompactFor(true)).toBe(true);
    expect(topLevelAutoCompactFor({ threshold: 0.7 })).toEqual({ threshold: 0.7 });
  });

  it('fills the default only when undefined', () => {
    const v = topLevelAutoCompactFor(undefined);
    expect(v === false || (typeof v === 'object' && v.threshold > 0 && v.threshold < 1)).toBe(true);
  });
});

describe('parseAutoCompactBlock', () => {
  it('accepts the bare-boolean shorthand', () => {
    expect(parseAutoCompactBlock(false)).toEqual({ enabled: false });
    expect(parseAutoCompactBlock(true)).toEqual({ enabled: true });
  });

  it('accepts the object form and drops invalid members', () => {
    expect(parseAutoCompactBlock({ enabled: true, threshold: 0.6 })).toEqual({ enabled: true, threshold: 0.6 });
    expect(parseAutoCompactBlock({ enabled: 'yes', threshold: 1.2 })).toBeUndefined();
    expect(parseAutoCompactBlock({ threshold: 0.3 })).toEqual({ threshold: 0.3 });
  });

  it('ignores absent / non-object values', () => {
    expect(parseAutoCompactBlock(undefined)).toBeUndefined();
    expect(parseAutoCompactBlock([] as never)).toBeUndefined();
    expect(parseAutoCompactBlock('false' as never)).toBeUndefined();
  });
});
