/**
 * Integration tests for the network-retry tier.
 *
 * Uses the same pattern as overload-pause-tier.test.ts: mock `runTurn`, drive
 * the tier via `RetryLayer.turnWithRetries`, and assert event sequences.
 *
 * Coverage:
 *   - Non-network errors pass through unchanged
 *   - Happy path: network error → paused → backoff → recovered → resumed → turn.completed
 *   - Exhaustion: persistent network error → max attempts → original error surfaces
 *   - Abort during wait: paused → abort → no resumed, no replay
 *   - isClosed() during wait → original error surfaces (session seals cleanly)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { ProviderEvent } from '../../../provider.js';
import type { RunTurnInput } from '../types.js';

const runTurnMock = vi.hoisted(() => vi.fn());
vi.mock('../loop.js', () => ({ runTurn: runTurnMock }));
vi.mock('../../../auth/keychain.js', () => ({
  loadClaudeCodeOauthToken: () => 'tok',
  parseAccountIdentifier: () => 'acct',
}));
vi.mock('../auth.js', () => ({ buildRequestHeaders: () => ({ 'x-req': 'new' }) }));
vi.mock('../../../trace/emit.js', () => ({ emitSessionPhase: vi.fn().mockResolvedValue(undefined) }));

const { RetryLayer } = await import('./retry-layer.js');
import {
  NETWORK_RETRY_MAX_ATTEMPTS,
} from './retry-constants.js';

// ─── Event fixtures ───────────────────────────────────────────────────────────

const cleanDone: ProviderEvent = {
  type: 'turn.completed',
  usage: { stopReason: 'end_turn' },
  sessionId: 's1',
};

function makeNetworkError(msg = 'connect ECONNREFUSED 127.0.0.1:443'): Error {
  return Object.assign(new Error(msg), { code: 'ECONNREFUSED' });
}

function networkErrorEvent(msg?: string): ProviderEvent {
  return { type: 'error', error: makeNetworkError(msg) };
}

function nonNetworkErrorEvent(): ProviderEvent {
  return { type: 'error', error: new Error('Something unrelated failed') };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeLayer() {
  return new RetryLayer({
    client: {} as unknown as Anthropic,
    authMode: 'api-key',
    initSessionId: 's1',
    autoResumeOnUsageLimit: true,
    surface: 'cli',
  });
}

function makeInput(signal: AbortSignal): RunTurnInput {
  return {
    client: {} as never,
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    tools: null,
    toolDispatcher: {} as never,
    model: 'claude-test',
    maxTokens: 1024,
    headers: {},
    signal,
    ctx: { sessionId: 's1' } as never,
  };
}

/** Feed a scripted sequence of per-attempt event arrays to the mocked runTurn. */
function scriptTurns(...attempts: ProviderEvent[][]): void {
  let i = 0;
  runTurnMock.mockImplementation(() => {
    const events = attempts[Math.min(i, attempts.length - 1)] ?? [];
    i++;
    return (async function* () {
      for (const e of events) yield e;
    })();
  });
}

async function drain(gen: AsyncGenerator<ProviderEvent, void, void>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

// ─── Setup ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  runTurnMock.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('network-retry tier — pass-through', () => {
  it('passes clean turns straight through untouched', async () => {
    scriptTurns([{ type: 'delta.text', text: 'hello', sessionId: 's1' }, cleanDone]);
    const events = await drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    expect(runTurnMock).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe('delta.text');
    expect(events[1]?.type).toBe('turn.completed');
  });

  it('passes non-network errors through unchanged', async () => {
    scriptTurns([nonNetworkErrorEvent()]);
    const events = await drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    expect(runTurnMock).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.message).toBe('Something unrelated failed');
    }
  });
});

describe('network-retry tier — happy path', () => {
  it('emits paused, retries, emits resumed, then turn.completed on recovery', async () => {
    // Attempt 1: network error. Attempt 2: success.
    scriptTurns([networkErrorEvent()], [cleanDone]);

    const promise = drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    // Advance past the first backoff sleep (5s base).
    await vi.advanceTimersByTimeAsync(10_000);
    const events = await promise;

    expect(runTurnMock).toHaveBeenCalledTimes(2);

    const pausedIdx = events.findIndex((e) => e.type === 'paused');
    expect(pausedIdx).toBeGreaterThanOrEqual(0);
    const paused = events[pausedIdx];
    if (paused?.type === 'paused') {
      expect(paused.reason).toBe('network');
      expect(paused.autoResume).toBe(true);
      expect(paused.waitDeadline).toBeInstanceOf(Date);
    }

    const resumedIdx = events.findIndex((e) => e.type === 'resumed');
    expect(resumedIdx).toBeGreaterThan(pausedIdx);
    const resumed = events[resumedIdx];
    if (resumed?.type === 'resumed') {
      expect(resumed.hotSwapped).toBe(false);
    }

    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('emits stream.retry before the replay so the surface resets', async () => {
    scriptTurns(
      [{ type: 'delta.text', text: 'partial', sessionId: 's1' }, networkErrorEvent()],
      [cleanDone],
    );
    const promise = drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const events = await promise;

    const retryIdx = events.findIndex((e) => e.type === 'stream.retry');
    expect(retryIdx).toBeGreaterThan(-1);
    const resumedIdx = events.findIndex((e) => e.type === 'resumed');
    expect(resumedIdx).toBeGreaterThan(retryIdx);
  });

  it('emits paused only once across multiple retry attempts', async () => {
    // Fail twice, succeed on third.
    scriptTurns([networkErrorEvent()], [networkErrorEvent()], [cleanDone]);
    const promise = drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    await vi.advanceTimersByTimeAsync(100_000);
    const events = await promise;

    const pausedEvents = events.filter((e) => e.type === 'paused');
    expect(pausedEvents).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('turn.completed');
  });
});

describe('network-retry tier — exhaustion', () => {
  it('surfaces the original error after max attempts', async () => {
    // Always network error.
    scriptTurns([networkErrorEvent('connect ETIMEDOUT')]);

    const promise = drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    // Advance enough time to exhaust all retries (each doubles: 5+10+20+40+60+60+60+60+60+60 = 435s, but cap at 300s total)
    await vi.advanceTimersByTimeAsync(600_000);
    const events = await promise;

    // Last event must be the original error (not silence).
    expect(events.at(-1)?.type).toBe('error');
    const last = events.at(-1);
    if (last?.type === 'error') {
      expect(last.error.message).toContain('ETIMEDOUT');
    }

    // Bounded: at most MAX_ATTEMPTS + 1 runTurn calls (initial + retries).
    expect(runTurnMock.mock.calls.length).toBeLessThanOrEqual(NETWORK_RETRY_MAX_ATTEMPTS + 1);
  });

  it('surfaces the error after the total time cap (300s) even with few attempts', async () => {
    scriptTurns([networkErrorEvent()]);

    const promise = drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    // Advance just past the 5-minute budget.
    await vi.advanceTimersByTimeAsync(310_000);
    const events = await promise;

    expect(events.at(-1)?.type).toBe('error');
  });
});

describe('network-retry tier — abort during wait', () => {
  it('returns without resumed when signal is aborted during backoff sleep', async () => {
    scriptTurns([networkErrorEvent()]);
    const ac = new AbortController();
    const promise = drain(makeLayer().turnWithRetries(makeInput(ac.signal), () => false));

    // Let attempt 1 fire and enter the sleep.
    await vi.advanceTimersByTimeAsync(100);
    ac.abort('interrupted');
    await vi.advanceTimersByTimeAsync(10_000);
    const events = await promise;

    // No replay attempted.
    expect(runTurnMock).toHaveBeenCalledTimes(1);
    // No resumed event emitted.
    expect(events.some((e) => e.type === 'resumed')).toBe(false);
  });

  it('yields the error and returns when isClosed() fires during the wait', async () => {
    scriptTurns([networkErrorEvent()]);
    let closed = false;
    const promise = drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => closed),
    );

    await vi.advanceTimersByTimeAsync(100);
    closed = true;
    await vi.advanceTimersByTimeAsync(10_000);
    const events = await promise;

    expect(runTurnMock).toHaveBeenCalledTimes(1);
    // On close, the tier surfaces the original error so the session seals.
    expect(events.at(-1)?.type).toBe('error');
    expect(events.some((e) => e.type === 'resumed')).toBe(false);
  });
});

describe('network-retry tier — error code variants', () => {
  it.each([
    'connect ECONNREFUSED 127.0.0.1:443',
    'connect ETIMEDOUT',
    'getaddrinfo ENOTFOUND api.anthropic.com',
    'network socket disconnected',
    'Connection timeout exceeded',
  ])('classifies "%s" as a network error and retries', async (msg) => {
    scriptTurns([{ type: 'error', error: new Error(msg) }], [cleanDone]);
    const promise = drain(
      makeLayer().turnWithRetries(makeInput(new AbortController().signal), () => false),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const events = await promise;
    expect(events.some((e) => e.type === 'paused' && e.reason === 'network')).toBe(true);
    expect(events.at(-1)?.type).toBe('turn.completed');
  });
});
