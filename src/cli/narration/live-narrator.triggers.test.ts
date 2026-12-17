import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutputEvent } from '../../agent/types.js';
import { createLiveNarrator } from './live-narrator.js';
import { NARRATE_GRACE_MS, NARRATE_MIN_INTERVAL_MS, NARRATE_MIN_TURN_MS } from './narration-policy.js';

const toolUse = (id: string, pending?: boolean): OutputEvent => ({
  type: 'chunk',
  chunk: { type: 'tool_use_detail', toolUseId: id, toolName: 'bash', toolInput: '{"command":"pnpm test"}', ...(pending ? { pending } : {}) },
} as OutputEvent);
const toolResult = (id: string): OutputEvent => ({
  type: 'chunk', chunk: { type: 'tool_result', toolUseId: id, content: 'ok', isError: false },
} as OutputEvent);
const content = (text: string): OutputEvent => ({ type: 'chunk', chunk: { type: 'content', content: text } } as OutputEvent);
const flush = async () => { for (let i = 0; i < 3; i++) await Promise.resolve(); };

describe('live narrator triggers (B1 to B4)', () => {
  let t = 0;
  beforeEach(() => { t = 0; vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const advance = async (ms: number) => { t += ms; vi.advanceTimersByTime(ms); await flush(); };

  function setup() {
    const completeFn = vi.fn(async () => 'Running the test suite');
    const pushed: (string | undefined)[] = [];
    const narrator = createLiveNarrator({
      enabled: () => true, getModel: () => ({ model: 'gpt-4o-mini' }), completeFn,
      now: () => t, onNarration: (s) => pushed.push(s),
    });
    return { narrator, completeFn, pushed };
  }

  it('fires on a final tool start, not a pending one (B1)', async () => {
    const s = setup();
    s.narrator.beginTurn('run the tests');
    await advance(NARRATE_MIN_TURN_MS - 1);
    expect(s.completeFn).toHaveBeenCalledTimes(0);
    t += 1; // past the gate without firing the trailing timer
    s.narrator.observe(toolUse('a', true));
    s.narrator.observe(toolUse('a'));
    await flush();
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    s.narrator.dispose();
  });

  it('narrates one long tool started before the min turn age via the trailing timer (B2)', async () => {
    const s = setup();
    s.narrator.beginTurn('run the tests');
    await advance(NARRATE_MIN_TURN_MS - 10_000);
    s.narrator.observe(toolUse('a'));
    await flush();
    expect(s.completeFn).toHaveBeenCalledTimes(0);
    await advance(10_000);
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    expect(s.narrator.current()).toBe('Running the test suite');
    // The tool keeps running: no evidence change, so no further calls and the line stays.
    await advance(NARRATE_GRACE_MS * 5);
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    expect(s.narrator.current()).toBe('Running the test suite');
    s.narrator.dispose();
  });

  it('gives a turn with no tool boundary its first line at the min turn age (B2)', async () => {
    const s = setup();
    s.narrator.beginTurn('explain the design');
    s.narrator.observe(content('Thinking about it'));
    await advance(NARRATE_MIN_TURN_MS);
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    s.narrator.observe(content('more prose that does not bump the version'));
    await advance(NARRATE_MIN_INTERVAL_MS * 3);
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    s.narrator.dispose();
  });

  it('a suppressed trigger fires once at the interval if evidence changed (B2, B4)', async () => {
    const s = setup();
    s.narrator.beginTurn('x');
    await advance(NARRATE_MIN_TURN_MS);
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    await advance(1_000);
    s.narrator.observe(toolUse('a'));
    s.narrator.observe(toolResult('a'));
    s.narrator.observe(toolUse('b'));
    await flush();
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    await advance(NARRATE_MIN_INTERVAL_MS - 1_000);
    expect(s.completeFn).toHaveBeenCalledTimes(2);
    s.narrator.dispose();
  });

  it('expires a superseded line after the grace period and clears the sinks (B3)', async () => {
    const s = setup();
    s.narrator.beginTurn('x');
    await advance(NARRATE_MIN_TURN_MS);
    expect(s.pushed).toEqual(['Running the test suite']);
    // The follow-up call for the newer evidence yields nothing, so the old line ages out.
    s.completeFn.mockImplementation(async () => 'NONE');
    s.narrator.observe(toolUse('a'));
    await advance(NARRATE_GRACE_MS - 1);
    expect(s.completeFn).toHaveBeenCalledTimes(2);
    expect(s.narrator.current()).toBe('Running the test suite');
    await advance(1);
    expect(s.narrator.current()).toBeUndefined();
    expect(s.pushed.at(-1)).toBeUndefined();
    s.narrator.dispose();
  });

  it('clears the trailing timer at turn end', async () => {
    const s = setup();
    s.narrator.beginTurn('x');
    s.narrator.endTurn();
    await advance(NARRATE_MIN_TURN_MS * 2);
    expect(s.completeFn).not.toHaveBeenCalled();
  });
});
