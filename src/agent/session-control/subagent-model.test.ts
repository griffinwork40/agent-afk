import { describe, expect, it, vi } from 'vitest';
import { setDefaultSubagentModel } from './subagent-model.js';
import { createSessionStats } from '../../cli/slash/session-stats.js';

describe('setDefaultSubagentModel', () => {
  it('validates, broadcasts, and updates stats for a valid alias', () => {
    const stats = createSessionStats('opus');
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats, broadcast, 'haiku');
    expect(result).toEqual({ ok: true, model: 'haiku' });
    expect(broadcast).toHaveBeenCalledWith('haiku');
    expect(stats.defaultSubagentModel).toBe('haiku');
  });

  it('normalizes to lowercase', () => {
    const stats = createSessionStats('opus');
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats, broadcast, '  Sonnet  ');
    expect(result).toEqual({ ok: true, model: 'sonnet' });
    expect(broadcast).toHaveBeenCalledWith('sonnet');
  });

  it('rejects an invalid model', () => {
    const stats = createSessionStats('opus');
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats, broadcast, '!!!bad');
    expect(result.ok).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();
    expect(stats.defaultSubagentModel).toBeUndefined();
  });

  it('accepts full HuggingFace-style model IDs', () => {
    const stats = createSessionStats('opus');
    const broadcast = vi.fn();
    const result = setDefaultSubagentModel(stats, broadcast, 'mlx-community/Qwen3-30B-A3B-4bit');
    expect(result.ok).toBe(true);
    expect(broadcast).toHaveBeenCalledWith('mlx-community/qwen3-30b-a3b-4bit');
  });
});
