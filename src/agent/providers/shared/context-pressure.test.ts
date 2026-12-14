import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextGuardFraction, contextReliefDue, contextReliefFraction, contextPressure, projectedContextTokens, traceContextPressure } from './context-pressure.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('projectedContextTokens', () => {
  it('projects from one round and appended bytes, not cumulative billing usage', () => {
    expect(projectedContextTokens(1000, 300)).toBe(1100);
  });
});

describe('contextPressure', () => {
  it('below threshold: no wind-down', () => {
    expect(contextPressure(1000, 300, 2000)).toBe(false);
  });
  it('at threshold: fires', () => {
    // 1600 + ceil(300/3)=100 = 1700 >= 2000*0.95=1900? No. Use exact values.
    // 1800 + 0 = 1800 >= 2000*0.90=1800 -> true
    expect(contextPressure(1800, 0, 2000, 0.90)).toBe(true);
  });
  it('above threshold: fires', () => {
    // 1900 + ceil(0/3)=0 = 1900. 2000*0.95=1900. 1900 >= 1900 -> true
    expect(contextPressure(1900, 0, 2000, 0.95)).toBe(true);
    // 1850 + ceil(300/3)=100 = 1950. 2000*0.95=1900. 1950 >= 1900 -> true
    expect(contextPressure(1850, 300, 2000, 0.95)).toBe(true);
  });
  it('limit=0 disables guard', () => {
    expect(contextPressure(10_000, 100_000, 0)).toBe(false);
  });
  it('respects custom fraction', () => {
    // limit=1000, fraction=0.80: threshold=800. projected=800+0=800. 800>=800 -> true
    expect(contextPressure(800, 0, 1000, 0.80)).toBe(true);
    // projected=799: false
    expect(contextPressure(799, 0, 1000, 0.80)).toBe(false);
  });
});

describe('contextGuardFraction', () => {
  it('codex-subscription: defaults to 0.95', () => {
    vi.stubEnv('AFK_CONTEXT_GUARD_PCT', undefined);
    vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', undefined);
    expect(contextGuardFraction('codex-subscription')).toBe(0.95);
  });
  it('openai-api: defaults to 0.95 (same as subscription route)', () => {
    vi.stubEnv('AFK_CONTEXT_GUARD_PCT', undefined);
    vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', undefined);
    expect(contextGuardFraction('openai-api')).toBe(0.95);
  });
  it('openai-api: custom percent applies', () => {
    vi.stubEnv('AFK_CONTEXT_GUARD_PCT', '90');
    vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', undefined);
    expect(contextGuardFraction('openai-api')).toBe(0.90);
  });
  it('off switch: AFK_CONTEXT_GUARD_DISABLE=1 returns null for subscription route', () => {
    vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', '1');
    expect(contextGuardFraction('codex-subscription')).toBe(null);
  });
  it('off switch: various truthy values', () => {
    for (const v of ['true', 'yes', 'on', 'YES', 'TRUE']) {
      vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', v);
      expect(contextGuardFraction('codex-subscription'), `value=${v}`).toBe(null);
    }
  });
  it('off switch: falsy values do not disable', () => {
    for (const v of ['0', 'false', 'no', 'off', '']) {
      vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', v);
      vi.stubEnv('AFK_CONTEXT_GUARD_PCT', undefined);
      const result = contextGuardFraction('codex-subscription');
      expect(result, `value=${v}`).toBe(0.95);
    }
  });
  it('custom percent parses correctly', () => {
    vi.stubEnv('AFK_CONTEXT_GUARD_PCT', '90');
    vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', undefined);
    expect(contextGuardFraction('codex-subscription')).toBe(0.90);
  });
  it('out-of-range percent falls back to 95', () => {
    for (const v of ['0', '100', '-5', 'banana', '']) {
      vi.stubEnv('AFK_CONTEXT_GUARD_PCT', v);
      vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', undefined);
      expect(contextGuardFraction('codex-subscription'), `value=${v}`).toBe(0.95);
    }
  });
  it('anthropic route: enabled when AFK_CONTEXT_GUARD_PCT is set', () => {
    vi.stubEnv('AFK_CONTEXT_GUARD_PCT', '85');
    vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', undefined);
    expect(contextGuardFraction('anthropic')).toBe(0.85);
  });
  it('anthropic route: defaults to 0.95 when not set', () => {
    vi.stubEnv('AFK_CONTEXT_GUARD_PCT', undefined);
    vi.stubEnv('AFK_CONTEXT_GUARD_DISABLE', undefined);
    expect(contextGuardFraction('anthropic')).toBe(0.95);
  });
});

describe('contextReliefFraction', () => {
  it('defaults to 0.80 when unset', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    expect(contextReliefFraction()).toBe(0.80);
  });
  it('parses a custom percent', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', '75');
    expect(contextReliefFraction()).toBe(0.75);
  });
  it('falls back to 0.80 for out-of-range values', () => {
    for (const v of ['100', '-1', 'banana', '']) {
      vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', v);
      expect(contextReliefFraction(), `value=${v}`).toBe(0.80);
    }
  });
  it('returns null for disable spellings: 0', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', '0');
    expect(contextReliefFraction()).toBe(null);
  });
  it('returns null for disable spellings: off', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', 'off');
    expect(contextReliefFraction()).toBe(null);
  });
  it('returns null for disable spellings: false', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', 'false');
    expect(contextReliefFraction()).toBe(null);
  });
  it('returns null for disable spellings: no', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', 'no');
    expect(contextReliefFraction()).toBe(null);
  });
  it('disable spellings are case-insensitive', () => {
    for (const v of ['OFF', 'False', 'NO']) {
      vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', v);
      expect(contextReliefFraction(), `value=${v}`).toBe(null);
    }
  });
});

describe('contextReliefDue', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('returns null when relief is disabled (AFK_CONTEXT_RELIEF_PCT=0)', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', '0');
    expect(contextReliefDue(80_000, 0, 100_000)).toBeNull();
  });

  it('returns null when limit <= 0', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    expect(contextReliefDue(80_000, 0, 0)).toBeNull();
    expect(contextReliefDue(80_000, 0, -1)).toBeNull();
  });

  it('returns null when projected is below the threshold', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // 80% of 100_000 = 80_000. projected = ceil(70_000 + 0/3) = 70_000 < 80_000
    expect(contextReliefDue(70_000, 0, 100_000)).toBeNull();
  });

  it('returns { projected, fraction } exactly at the threshold', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // 80% of 100_000 = 80_000. projected = 80_000 >= 80_000 -> fires
    const result = contextReliefDue(80_000, 0, 100_000);
    expect(result).not.toBeNull();
    expect(result?.projected).toBe(80_000);
    expect(result?.fraction).toBe(0.80);
  });

  it('returns { projected, fraction } above the threshold', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // projected = ceil(85_000 + 3000/3) = 86_000 >= 80_000
    const result = contextReliefDue(85_000, 3_000, 100_000);
    expect(result).not.toBeNull();
    expect(result?.projected).toBe(86_000);
    expect(result?.fraction).toBe(0.80);
  });
});

describe('traceContextPressure', () => {
  it('trace failure cannot change guard behavior', async () => {
    traceContextPressure({ write: async () => { throw new Error('offline'); }, getTracePath: () => 'in-memory://trace' }, 100, 120);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(contextPressure(100, 0, 120)).toBe(false);
  });
  it('emits the actual fraction in the trace, not a hardcoded value', async () => {
    const events: unknown[] = [];
    const sink = { write: async (ev: unknown) => { events.push(ev); }, getTracePath: () => 'in-memory://trace' };
    traceContextPressure(sink, 245_000, 258_400, 0.95);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(events.length).toBeGreaterThan(0);
    const ev = events[0] as { payload?: { metadata?: { operationalThresholdTokens?: number; operationalThresholdFraction?: number } } };
    expect(ev.payload?.metadata?.operationalThresholdFraction).toBe(0.95);
    expect(ev.payload?.metadata?.operationalThresholdTokens).toBe(Math.round(258_400 * 0.95));
  });
});
