import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  decideContinuation, buildPersistentNudge, incompleteNotice, isIncompleteStop, PERSISTENT_NUDGE_MARKER,
  type ContinuationInputs,
} from './continuation.js';
import { PersistentModeState, type PersistentTurn } from './state.js';
import { persistentTurnEnd } from './turn-end.js';

const T0 = Date.parse('2026-12-14T12:00:00Z');
const turn = (over: Partial<PersistentTurn> = {}): PersistentTurn => ({ startedAtMs: T0, deadlineMs: T0 + 3_600_000, continuations: 0, ...over });
const base = (over: Partial<ContinuationInputs> = {}): ContinuationInputs => ({
  nowMs: T0 + 60_000, turn: turn(), aborted: false, hasPendingUserMessage: false,
  maxContinuations: 50, turnCostUsd: 1, maxUsd: 25, contextPercent: 40, ...over,
});

describe('decideContinuation', () => {
  it('nudges when every condition holds, with the marker and both ISO stamps', () => {
    const d = decideContinuation(base());
    expect(d.nudge).toBe(true);
    if (d.nudge) {
      expect(d.text.startsWith(`${PERSISTENT_NUDGE_MARKER} Now 2026-12-14T12:01:00.000Z; deadline 2026-12-14T13:00:00.000Z (59m left).`)).toBe(true);
      expect(d.text).toContain('persistent_done (complete|blocked)');
    }
  });
  it.each<[string, Partial<ContinuationInputs>, string]>([
    ['mode off (no turn)', { turn: undefined }, 'off'],
    ['persistent_done called', { turn: turn({ done: { status: 'complete', summary: '' } }) }, 'done'],
    ['aborted', { aborted: true }, 'aborted'],
    ['queued user message', { hasPendingUserMessage: true }, 'user_message'],
    ['deadline reached exactly', { nowMs: T0 + 3_600_000 }, 'deadline'],
    ['deadline passed', { nowMs: T0 + 4_000_000 }, 'deadline'],
    ['continuation cap', { turn: turn({ continuations: 50 }) }, 'continuation_cap'],
    ['cap of zero', { maxContinuations: 0 }, 'continuation_cap'],
    ['budget reached', { turnCostUsd: 25 }, 'budget'],
    ['context pressure', { contextPercent: 85 }, 'context'],
  ])('stops: %s', (_n, over, reason) => {
    expect(decideContinuation(base(over))).toEqual({ nudge: false, reason });
  });
  it.each([undefined, Number.NaN, Infinity, -1])('stops on unavailable cost %s', (turnCostUsd) => {
    expect(decideContinuation(base({ turnCostUsd }))).toEqual({ nudge: false, reason: 'cost_unavailable' });
    expect(incompleteNotice('cost_unavailable')).toContain('cannot enforce the spend cap');
  });
  it('accepts explicit zero cost even with unknown context', () => {
    expect(decideContinuation(base({ turnCostUsd: 0, contextPercent: undefined })).nudge).toBe(true);
  });
  it('just under each cap still nudges', () => {
    expect(decideContinuation(base({ turn: turn({ continuations: 49 }), turnCostUsd: 24.99, contextPercent: 84.9 })).nudge).toBe(true);
  });
  it('done outranks the deadline (complete is not incomplete)', () => {
    expect(decideContinuation(base({ nowMs: T0 + 9e9, turn: turn({ done: { status: 'blocked', summary: '' } }) }))).toEqual({ nudge: false, reason: 'done' });
  });
  it('classifies incomplete stops', () => {
    expect(['deadline', 'continuation_cap', 'budget', 'context'].every((r) => isIncompleteStop(r as never))).toBe(true);
    expect(['off', 'done', 'aborted', 'user_message'].some((r) => isIncompleteStop(r as never))).toBe(false);
    expect(incompleteNotice('deadline')).toBe('persistent: deadline reached; the result may be incomplete');
    expect(buildPersistentNudge(T0, T0 + 5_400_000)).toContain('(1h30m left)');
  });
});

describe('persistentTurnEnd', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const setup = (): { state: PersistentModeState; lines: string[] } => {
    const state = new PersistentModeState(true);
    state.enable(3_600_000);
    state.beginTurn(T0);
    const lines: string[] = [];
    state.setMessageSink((t) => lines.push(t));
    return { state, lines };
  };
  const sig = new AbortController().signal;

  it('nudges and bumps the separate persistent counter', async () => {
    const { state } = setup();
    const r = await persistentTurnEnd({ state, signal: sig, hasPendingUserMessage: () => false, turnCostUsd: 0, now: () => T0 + 1000 });
    expect(r?.startsWith(PERSISTENT_NUDGE_MARKER)).toBe(true);
    expect(state.turn()?.continuations).toBe(1);
  });
  it('a queued user message suppresses the nudge with no notice', async () => {
    const { state, lines } = setup();
    expect(await persistentTurnEnd({ state, signal: sig, hasPendingUserMessage: () => true, turnCostUsd: 0, now: () => T0 + 1000 })).toBeUndefined();
    expect(lines).toEqual([]);
    expect(state.lastOutcome()).toBeUndefined();
  });
  it('deadline: records the outcome and shows one incomplete notice', async () => {
    const { state, lines } = setup();
    const go = () => persistentTurnEnd({ state, signal: sig, hasPendingUserMessage: () => false, turnCostUsd: 0, now: () => T0 + 7_200_000 });
    expect(await go()).toBeUndefined();
    expect(await go()).toBeUndefined();
    expect(state.lastOutcome()).toBe('deadline');
    expect(lines).toEqual(['persistent: deadline reached; the result may be incomplete']);
  });
  it('budget cap from AFK_PERSISTENT_MAX_USD', async () => {
    vi.stubEnv('AFK_PERSISTENT_MAX_USD', '2');
    const { state, lines } = setup();
    expect(await persistentTurnEnd({ state, signal: sig, hasPendingUserMessage: () => false, turnCostUsd: 2.5, now: () => T0 })).toBeUndefined();
    expect(state.lastOutcome()).toBe('budget');
    expect(lines[0]).toContain('budget cap reached');
  });
  it('context pressure from the injected accessor', async () => {
    const { state } = setup();
    expect(await persistentTurnEnd({ state, signal: sig, hasPendingUserMessage: () => false, turnCostUsd: 0, getContextPercent: async () => 90, now: () => T0 })).toBeUndefined();
    expect(state.lastOutcome()).toBe('context_pressure');
  });
  it('re-checks abort after the context await', async () => {
    const { state, lines } = setup();
    const ac = new AbortController();
    const r = await persistentTurnEnd({ state, signal: ac.signal, hasPendingUserMessage: () => false, turnCostUsd: 0, getContextPercent: async () => { ac.abort(); return 10; }, now: () => T0 });
    expect(r).toBeUndefined();
    expect(lines).toEqual([]);
  });
  it('blocked persistent_done shows a waiting-on-you notice, complete shows none', async () => {
    const a = setup();
    a.state.markDone('blocked', 'need creds');
    await persistentTurnEnd({ state: a.state, signal: sig, hasPendingUserMessage: () => false, turnCostUsd: 0 });
    expect(a.lines).toEqual(['persistent: blocked, waiting on you: need creds']);
    const b = setup();
    b.state.markDone('complete', 'ok');
    await persistentTurnEnd({ state: b.state, signal: sig, hasPendingUserMessage: () => false, turnCostUsd: 0 });
    expect(b.lines).toEqual([]);
  });
  it('mode off: no nudge', async () => {
    const { state } = setup();
    state.disable();
    expect(await persistentTurnEnd({ state, signal: sig, hasPendingUserMessage: () => false, turnCostUsd: 0 })).toBeUndefined();
  });
});
