import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as debugModule from '../../../utils/debug.js';
import { HookBlockedError } from '../../../utils/errors.js';
import type { ProviderCompactResult, ProviderEvent } from '../../provider.js';
import { AbortCoordinator } from '../shared/abort-coordinator.js';
import { maybeAutoCompact } from './query-turn-driver.auto-compact.js';
import { driveTurns, type TurnDriverContext } from './query-turn-driver.js';

const usage = (tokens: number) => ({ contextWindowTokens: tokens, stopReason: 'end_turn' });
const result = (over: Partial<ProviderCompactResult>): ProviderCompactResult =>
  ({ compacted: false, messagesBefore: 6, messagesAfter: 6, ...over });

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

/** Baseline 100k, then 150k: over the 145k trigger of a 200k budget at 0.45. */
async function overThreshold(compact: () => Promise<ProviderCompactResult>) {
  const state = {
    autoCompactThreshold: 0.45 as number | undefined, closed: false, requestedModel: 'opus',
    lastUsage: usage(100_000) as ReturnType<typeof usage> | null,
  };
  const abort = new AbortCoordinator();
  const dispatch = vi.fn(async () => ({}));
  const spy = vi.fn(compact);
  const ctx = {
    state, abort, initSessionId: 'session', hookRegistry: { dispatch }, compact: spy,
  } as unknown as TurnDriverContext;
  const drain = async () => {
    const events: ProviderEvent[] = [];
    for await (const event of maybeAutoCompact(ctx)) events.push(event);
    expect(abort.isIdle()).toBe(true);
    return events;
  };
  expect(await drain()).toEqual([]);
  state.lastUsage = usage(150_000);
  return { ctx, state, abort, dispatch, compact: spy, drain };
}

describe('maybeAutoCompact notices', () => {
  it.each<[string, ProviderCompactResult, Record<string, unknown>, string]>([
    ['summary', result({ compacted: true, messagesAfter: 3, tokensSavedEstimate: 31_000 }),
      { outcome: 'summarized', tokensFreed: 31_000 }, 'Earlier turns summarized · ~31k tokens freed · 6s'],
    ['tool results only', result({ reason: 'microcompacted', microcompaction: { blocksCleared: 12, bytesReclaimed: 184_320 } }),
      { outcome: 'tool-results-cleared', toolResultsCleared: 12, bytesReclaimed: 184_320 },
      'Cleared 12 old tool results · ~180 KB freed · 6s'],
    ['benign no-op', result({ reason: 'history-too-short' }),
      { outcome: 'unchanged', reason: 'history-too-short' }, 'Nothing to compact'],
    ['abort', result({ reason: 'aborted' }), { outcome: 'cancelled', reason: 'aborted' }, 'Compaction cancelled'],
    ['failure', result({ reason: 'summarization-failed: 503' }),
      { outcome: 'failed', reason: 'summarization-failed: 503' }, "Couldn't summarize earlier turns"],
  ])('announces started then ended (%s)', async (_name, compactResult, ended, text) => {
    const { state, compact, drain } = await overThreshold(async () => {
      vi.setSystemTime(1_006_000);
      return compactResult;
    });
    expect(await drain()).toEqual([
      { type: 'notice', kind: 'compaction', sessionId: 'session', text: 'Compacting earlier turns…',
        compaction: { phase: 'started', trigger: 'token_threshold', startedAt: 1_000_000 } },
      { type: 'notice', kind: 'compaction', sessionId: 'session', text,
        compaction: { phase: 'ended', trigger: 'token_threshold', elapsedMs: 6_000, ...ended } },
    ]);
    expect(compact).toHaveBeenCalledExactlyOnceWith('token_threshold');
    // Cleared tool results come off the record (4 bytes per token); a no-op keeps it.
    const freed = Math.floor((compactResult.microcompaction?.bytesReclaimed ?? 0) / 4);
    expect(state.lastUsage?.contextWindowTokens).toBe(compactResult.compacted ? undefined : 150_000 - freed);
    // Cooldown: the same footprint does not try, or announce, again.
    if (!compactResult.compacted) expect(await drain()).toEqual([]);
    expect(compact).toHaveBeenCalledOnce();
  });

  it('writes the cause of a failed summary to the debug log', async () => {
    const log = vi.spyOn(debugModule, 'debugLog').mockImplementation(() => {});
    const { drain } = await overThreshold(async () => result({ reason: 'summarization-failed: 503' }));
    await drain();
    expect(log).toHaveBeenCalledExactlyOnceWith('[auto-compact] skipped: summarization-failed: 503');
    log.mockRestore();
  });

  it('announces a throw as failed, then rethrows it', async () => {
    const boom = new Error('boom');
    const { ctx, abort } = await overThreshold(async () => { throw boom; });
    const events: ProviderEvent[] = [];
    await expect((async () => {
      for await (const event of maybeAutoCompact(ctx)) events.push(event);
    })()).rejects.toBe(boom);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ compaction: { phase: 'ended', outcome: 'failed', reason: 'boom' } });
    expect(abort.isIdle()).toBe(true);
  });

  it.each(['blocked', 'closed', 'disabled'])('emits nothing when %s', async (mode) => {
    const { state, dispatch, compact, drain } = await overThreshold(async () => result({}));
    if (mode === 'blocked') dispatch.mockRejectedValueOnce(new HookBlockedError('blocked', 'PreCompact'));
    if (mode === 'closed') dispatch.mockImplementationOnce(async () => { state.closed = true; return {}; });
    if (mode === 'disabled') state.autoCompactThreshold = undefined;
    expect(await drain()).toEqual([]);
    expect(compact).not.toHaveBeenCalled();
  });
});

describe('driveTurns with an auto-compaction between turns', () => {
  /** Four sends: baseline, over the threshold, the one that triggers and reads the notices, one more. */
  function session() {
    const abort = new AbortCoordinator();
    const sizes = [100_000, 150_000, 20_000, 20_000];
    const signals: boolean[] = [];
    const state = {
      messages: [] as unknown[], currentModel: 'opus', requestedModel: 'opus', currentPermissionMode: 'default',
      toolDispatcher: {}, lastUsage: null, closed: false, autoCompactThreshold: 0.45, journalSync: { sync: () => {} },
    };
    const ctx = {
      initSessionId: 'session', cwd: process.cwd(), tools: null, maxTokens: 1024, abort, state,
      promptStream: (async function* () { for (const content of ['one', 'two', 'three', 'four']) yield { content }; })(),
      retry: {
        authMode: 'api-key', client: {},
        turnWithRetries: async function* () { yield { type: 'turn.completed', usage: usage(sizes.shift()!) }; },
      },
      composeSystem: () => null,
      makeInterruptedTurnEvent: () => ({ type: 'turn.completed', usage: { stopReason: 'interrupted' } }),
      compact: async () => {
        const scope = abort.begin(); // as compactHistory does: drains a parked interrupt
        signals.push(scope.signal.aborted);
        abort.clear(scope);
        return scope.signal.aborted ? result({ reason: 'aborted' }) : result({ compacted: true });
      },
    } as unknown as TurnDriverContext;
    return { ctx, abort, signals };
  }
  const label = (e: ProviderEvent) => (e.type === 'notice' ? e.compaction?.phase : e.type);
  const expected = ['session.init', 'turn.completed', 'turn.completed', 'started', 'ended', 'turn.completed', 'turn.completed'];

  it('delivers the notices at the head of the next turn', async () => {
    const { ctx } = session();
    const events: ProviderEvent[] = [];
    for await (const event of driveTurns(ctx)) events.push(event);
    expect(events.map(label)).toEqual(expected);
  });

  // An interrupt parked between turns would pre-abort the next turn, which ends
  // this generator, and with it the session. It cancels 'three' only.
  it.each(['started', 'ended'])('drops only the pending prompt when interrupted on the %s notice', async (phase) => {
    const { ctx, abort, signals } = session();
    const sync = vi.spyOn(ctx.state.journalSync, 'sync');
    const events: ProviderEvent[] = [];
    for await (const event of driveTurns(ctx)) {
      events.push(event);
      if (label(event) === phase) abort.requestAbort('interrupted');
    }
    expect(events.map(label)).toEqual(expected);
    expect(signals).toEqual([phase === 'started']);
    expect(events.at(-2)).toMatchObject({ usage: { stopReason: 'interrupted' } });
    const history = ctx.state.messages.map((m) => m.content);
    expect(history).not.toContain('three');
    expect(history.at(-1)).toBe('four');
    expect(sync).toHaveBeenCalledTimes(3);
  });
});
