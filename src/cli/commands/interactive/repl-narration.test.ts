import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReplNarrator, resolveLiveNarration } from './repl-narration.js';

describe('resolveLiveNarration', () => {
  it('defaults on', () => {
    expect(resolveLiveNarration(undefined, undefined)).toBe(true);
    expect(resolveLiveNarration('', undefined)).toBe(true);
  });
  it('env wins over config', () => {
    expect(resolveLiveNarration('1', false)).toBe(true);
    expect(resolveLiveNarration('on', undefined)).toBe(true);
    expect(resolveLiveNarration('0', true)).toBe(false);
    expect(resolveLiveNarration('off', undefined)).toBe(false);
  });
  it('config decides when env is unset', () => {
    expect(resolveLiveNarration(undefined, true)).toBe(true);
    expect(resolveLiveNarration(undefined, false)).toBe(false);
  });
  it('ignores an unrecognized env value instead of overriding config', () => {
    expect(resolveLiveNarration('banana', false)).toBe(false);
    expect(resolveLiveNarration('banana', undefined)).toBe(true);
  });
});

describe('createReplNarrator toggle', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('makes no calls and shows nothing when off', async () => {
    vi.stubEnv('AFK_NARRATE_ENABLED', undefined);
    const narrator = createReplNarrator({ stats: { model: 'haiku' } as never, liveNarrationConfig: false });
    narrator.beginTurn('anything');
    narrator.observe({ type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'a', content: '' } } as never);
    await new Promise((r) => setImmediate(r));
    expect(narrator.current()).toBeUndefined();
    narrator.endTurn();
    narrator.dispose();
  });
});

describe('replToggleConfig', () => {
  it('omits unset keys and forwards set ones', async () => {
    const { replToggleConfig } = await import('./repl-narration.js');
    expect(replToggleConfig(undefined)).toEqual({});
    expect(replToggleConfig({ suggestGhost: false, liveNarration: true }))
      .toEqual({ suggestGhostConfig: false, liveNarrationConfig: true });
  });
});
