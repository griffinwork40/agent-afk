import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutputEvent } from '../../agent/types.js';
import { createLiveNarrator } from './live-narrator.js';
import { NARRATE_MIN_INTERVAL_MS, NARRATE_MIN_TURN_MS, NARRATE_TIMEOUT_MS } from './narration-policy.js';

const toolResult = (id: string): OutputEvent => ({
  type: 'chunk', chunk: { type: 'tool_result', toolUseId: id, content: 'ok', isError: false },
} as OutputEvent);
const flush = () => new Promise((r) => setImmediate(r));

describe('live narrator timeout (A3)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('releases the slot when a provider ignores the abort, and drops its late reply', async () => {
    let t = 0;
    const resolvers: ((v: string) => void)[] = [];
    const completeFn = vi.fn(() => new Promise<string>((r) => { resolvers.push(r); }));
    const pushed: (string | undefined)[] = [];
    const n = createLiveNarrator({
      enabled: () => true, getModel: () => ({ model: 'gpt-4o-mini' }), completeFn,
      now: () => t, onNarration: (s) => pushed.push(s),
    });
    n.beginTurn('x');
    t += NARRATE_MIN_TURN_MS;
    n.observe(toolResult('a'));
    await flush();
    expect(completeFn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(NARRATE_TIMEOUT_MS);
    await flush();
    resolvers[0]?.('Late narration');
    await flush();
    expect(n.current()).toBeUndefined();
    expect(pushed).toEqual([]);
    t += NARRATE_MIN_INTERVAL_MS;
    n.observe(toolResult('b'));
    await flush();
    expect(completeFn).toHaveBeenCalledTimes(2);
    n.dispose();
  });
});
