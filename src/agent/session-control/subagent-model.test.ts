import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDefaultSubagentModel } from './subagent-model.js';
import { resetSlotBindings, setSlotBindings } from '../session/model-slots.js';

/** Minimal SessionStats stub — avoids a cli/ import in the agent/ layer. */
function makeStats(model = 'opus') {
  return {
    totalTurns: 0,
    totalCostUsd: 0,
    unpricedTurns: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    sessionStartTime: Date.now(),
    turnCosts: [] as number[],
    turnTokens: [] as unknown[],
    turns: [] as unknown[],
    model,
    permissionMode: 'bypassPermissions' as const,
    thinkingUi: 'live' as const,
  };
}

describe('setDefaultSubagentModel', () => {
  it('validates, broadcasts, and updates stats for a valid alias', () => {
    const stats = makeStats();
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats as never, broadcast, 'haiku');
    expect(result).toEqual({ ok: true, model: 'haiku' });
    expect(broadcast).toHaveBeenCalledWith('haiku');
    expect((stats as Record<string, unknown>).defaultSubagentModel).toBe('haiku');
  });

  it('normalizes to lowercase', () => {
    const stats = makeStats();
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats as never, broadcast, '  Sonnet  ');
    expect(result).toEqual({ ok: true, model: 'sonnet' });
    expect(broadcast).toHaveBeenCalledWith('sonnet');
  });

  it('rejects an invalid model', () => {
    const stats = makeStats();
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats as never, broadcast, '!!!bad');
    expect(result.ok).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();
    expect((stats as Record<string, unknown>).defaultSubagentModel).toBeUndefined();
  });

  it('accepts full HuggingFace-style model IDs', () => {
    const stats = makeStats();
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats as never, broadcast, 'mlx-community/Qwen3-30B-A3B-4bit');
    expect(result.ok).toBe(true);
    expect(broadcast).toHaveBeenCalledWith('mlx-community/qwen3-30b-a3b-4bit');
  });

  describe('unconfiguredSlotError branch', () => {
    afterEach(() => { resetSlotBindings(); });

    it('rejects a valid slot name whose binding has an empty id', () => {
      // Install a binding where `local` is a valid slot name but has no model id,
      // which mirrors the real default for the `local` tier when AFK_MODEL_LOCAL is unset.
      setSlotBindings({
        local: { id: '' },
        small: { id: 'claude-haiku-5-5' },
        medium: { id: 'claude-sonnet-4-6' },
        large: { id: 'claude-opus-5-5' },
        subagent: { id: '' },
      });
      const stats = makeStats();
      const broadcast = vi.fn();
      const result = setDefaultSubagentModel(stats as never, broadcast, 'local');
      expect(result.ok).toBe(false);
      expect((result as { ok: false; message: string }).message).toContain('AFK_MODEL_LOCAL');
      expect(broadcast).not.toHaveBeenCalled();
      expect((stats as Record<string, unknown>).defaultSubagentModel).toBeUndefined();
    });
  });
});
