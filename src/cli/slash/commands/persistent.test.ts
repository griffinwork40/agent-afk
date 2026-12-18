import { describe, expect, it, vi } from 'vitest';
import { parsePersistentArgs, persistentCmd, persistentStatusLines, PERSISTENT_INELIGIBLE_MESSAGE } from './persistent.js';
import { PersistentModeState } from '../../../agent/persistent/state.js';
import type { SlashContext } from '../types.js';

function ctxWith(state: PersistentModeState | undefined, invocation?: SlashContext['invocation']) {
  const out = { line: vi.fn(), warn: vi.fn(), info: vi.fn(), success: vi.fn() };
  const ctx = {
    session: { current: { getPersistentMode: () => state } },
    stats: {} as Record<string, unknown>,
    out,
    ui: { repaintStatusLine: vi.fn() },
    ...(invocation ? { invocation } : {}),
  } as unknown as SlashContext;
  return { ctx, out };
}

describe('/persistent parse', () => {
  it('parses verbs and durations', () => {
    expect(parsePersistentArgs('')).toEqual({ verb: 'status' });
    expect(parsePersistentArgs('status')).toEqual({ verb: 'status' });
    expect(parsePersistentArgs('off')).toEqual({ verb: 'off' });
    expect(parsePersistentArgs('on')).toEqual({ verb: 'on' });
    expect(parsePersistentArgs('on 30m')).toEqual({ verb: 'on', durationMs: 30 * 60_000 });
    expect(parsePersistentArgs('on banana').verb).toBe('error');
    expect(parsePersistentArgs('maybe').verb).toBe('error');
  });
});

describe('/persistent handler', () => {
  it('declares sessionControl', () => {
    expect(persistentCmd.requires).toEqual(['sessionControl']);
  });

  it('turns on/off in an eligible REPL session and sets the chip flag', async () => {
    const s = new PersistentModeState(true);
    const { ctx } = ctxWith(s);
    await persistentCmd.handler(ctx, 'on 2h');
    expect(s.isOn()).toBe(true);
    expect(s.durationMs()).toBe(2 * 3_600_000);
    expect(s.getMessageSink()).toBeDefined();
    expect(ctx.stats.persistentOn).toBe(true);
    await persistentCmd.handler(ctx, 'off');
    expect(s.isOn()).toBe(false);
    expect(ctx.stats.persistentOn).toBe(false);
  });

  it('refuses ON for ineligible sessions and non-REPL invocations, changing nothing', async () => {
    for (const [state, inv] of [
      [new PersistentModeState(false), undefined],
      [undefined, undefined],
      [new PersistentModeState(true), { surface: 'telegram' as const }],
    ] as const) {
      const { ctx, out } = ctxWith(state, inv);
      await persistentCmd.handler(ctx, 'on');
      expect(out.warn).toHaveBeenCalledWith(PERSISTENT_INELIGIBLE_MESSAGE);
      expect(state?.isOn() ?? false).toBe(false);
      expect(ctx.stats.persistentOn).toBeUndefined();
    }
  });

  it('strips terminal controls from progress and blocked notices before either output path', async () => {
    const s = new PersistentModeState(true);
    const { ctx, out } = ctxWith(s);
    const commitAbove = vi.fn();
    await persistentCmd.handler(ctx, 'on');
    s.getMessageSink()!('progress\x1b[2J\x07');
    await persistentCmd.handler({ ...ctx, getCompositor: () => ({ commitAbove } as never) }, 'on');
    s.getMessageSink()!('persistent: blocked, waiting on you: help\x1b[2J\x07');
    expect(out.line).toHaveBeenCalledWith(expect.stringMatching(/ progress$/));
    expect(commitAbove).toHaveBeenCalledWith(expect.stringMatching(/ waiting on you: help$/));
  });

  it('status works on any surface', async () => {
    const { ctx, out } = ctxWith(new PersistentModeState(false), { surface: 'telegram' });
    await persistentCmd.handler(ctx, 'status');
    expect(out.line).toHaveBeenCalledWith(expect.stringContaining('Persistent mode: off'));
  });

  it('status shows deadline and continuations while a turn runs', () => {
    const s = new PersistentModeState(true);
    s.enable(3_600_000);
    s.beginTurn(0);
    const lines = persistentStatusLines(s, 30 * 60_000).join('\n');
    expect(lines).toContain('Persistent mode: on');
    expect(lines).toContain('30m left');
    expect(lines).toContain('continuations this turn: 0');
    expect(lines).toContain('caps:');
  });
});
