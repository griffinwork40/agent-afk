import { describe, expect, it, vi } from 'vitest';
import { subagentModelCmd } from './subagent-model.js';
import { createSessionStats } from '../session-stats.js';
import type { SlashContext } from '../types.js';

function makeCtx(overrides?: Partial<SlashContext>): SlashContext {
  const stats = createSessionStats('sonnet');
  stats.defaultSubagentModel = 'medium';
  return {
    session: {} as SlashContext['session'],
    stats,
    out: { line: vi.fn(), raw: vi.fn(), success: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ui: { clearScreen: vi.fn(), repaintStatusLine: vi.fn() },
    ...overrides,
  };
}

describe('/subagent-model', () => {
  it('shows the current default when invoked with no args', async () => {
    const ctx = makeCtx();
    const result = await subagentModelCmd.handler(ctx, '');
    expect(result).toBe('continue');
    expect(ctx.out.info).toHaveBeenCalledWith(expect.stringContaining('medium'));
  });

  it('falls back to "medium" when stats.defaultSubagentModel is unset', async () => {
    const ctx = makeCtx();
    ctx.stats.defaultSubagentModel = undefined;
    await subagentModelCmd.handler(ctx, '');
    expect(ctx.out.info).toHaveBeenCalledWith(expect.stringContaining('medium'));
  });

  it('switches to a valid model and updates stats', async () => {
    const broadcast = vi.fn();
    const ctx = makeCtx({ setDefaultSubagentModel: broadcast });
    const result = await subagentModelCmd.handler(ctx, 'haiku');
    expect(result).toBe('continue');
    expect(broadcast).toHaveBeenCalledWith('haiku');
    expect(ctx.stats.defaultSubagentModel).toBe('haiku');
    expect(ctx.out.success).toHaveBeenCalledWith(expect.stringContaining('haiku'));
  });

  it('warns on invalid model name', async () => {
    const broadcast = vi.fn();
    const ctx = makeCtx({ setDefaultSubagentModel: broadcast });
    const result = await subagentModelCmd.handler(ctx, '!!!invalid');
    expect(result).toBe('continue');
    expect(broadcast).not.toHaveBeenCalled();
    expect(ctx.out.warn).toHaveBeenCalledWith(expect.stringContaining('Unknown model'));
  });

  it('warns when setter is not wired (non-REPL surface)', async () => {
    const ctx = makeCtx(); // no setDefaultSubagentModel
    const result = await subagentModelCmd.handler(ctx, 'haiku');
    expect(result).toBe('continue');
    expect(ctx.out.warn).toHaveBeenCalledWith(expect.stringContaining('not available'));
  });
});
