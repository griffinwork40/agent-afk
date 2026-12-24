import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NARRATE_MIN_TURN_MS } from '../../narration/narration-policy.js';

const complete = vi.hoisted(() => vi.fn(async () => 'Reading the parser'));
vi.mock('../../input/suggest-completer.js', () => ({
  createSmallModelCompleter: () => ({ resolveComplete: () => complete, closeAll: () => {} }),
}));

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

describe('createReplNarrator defaults', () => {
  const tty = { in: process.stdin.isTTY, out: process.stdout.isTTY };
  function setTty(stdin: boolean, stdout: boolean): void {
    Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true, writable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true, writable: true });
  }
  beforeEach(() => {
    vi.useFakeTimers();
    complete.mockClear();
    vi.stubEnv('AFK_TERM_TITLE', '0');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    setTty(tty.in, tty.out);
  });

  /** One turn with no env toggle and no config; returns call counts just before and at 15 s. */
  async function callsAroundMinTurn(): Promise<[number, number]> {
    const narrator = createReplNarrator({ stats: { model: 'haiku' } as never });
    narrator.beginTurn('anything');
    await vi.advanceTimersByTimeAsync(NARRATE_MIN_TURN_MS - 1);
    const before = complete.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    const at = complete.mock.calls.length;
    narrator.dispose();
    return [before, at];
  }

  it('makes one call at 15 s with no env and no config', async () => {
    setTty(true, true);
    expect(NARRATE_MIN_TURN_MS).toBe(15_000);
    expect(await callsAroundMinTurn()).toEqual([0, 1]);
  });

  it('still runs with plain output on a real terminal', async () => {
    setTty(true, true);
    vi.stubEnv('AFK_PLAIN_OUTPUT', '1');
    expect(await callsAroundMinTurn()).toEqual([0, 1]);
  });

  it('makes no call when either stream is not a terminal', async () => {
    setTty(true, false);
    expect(await callsAroundMinTurn()).toEqual([0, 0]);
    setTty(false, true);
    expect(await callsAroundMinTurn()).toEqual([0, 0]);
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
