/**
 * #5762 R3: persistent limits gate a segment BEFORE its input enters history.
 * A refused initial prompt or Stop-hook nudge must not reach history, the
 * journal, rewind targets or the next request, and a request-less terminal
 * must not erase the previous turn's context occupancy. Partial usage must
 * never be priced as free.
 *
 * #5771 additions: retry-tier replay rechecks limits, in-loop cost is visible
 * to the inter-round limit check, enabled file checkpoints stamp userMessageId
 * on turn.completed, and streamed usage without message_delta.usage leaves
 * totalCostUsd unset (end-to-end path, complementing translate.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { Usage } from '@anthropic-ai/sdk/resources';
import type { BeforeTurnEndFn, ProviderEvent, ProviderUsage } from '../../provider.js';
import type { JournalMessage, MessageJournal } from '../../journal/index.js';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources';
import { AnthropicDirectProvider, __setAnthropicClientFactory } from './index.js';
import { fromArray, makeTextStream } from './loop.test-helpers.js';
import { toProviderUsage } from './usage.js';
import { runTurn } from './loop.js';
import { TurnAccumulator } from './loop/turn-accumulator.js';
import { makeClient, makeDispatcher, ctx } from './loop.test-helpers.js';
import type { AnthropicClientLike } from './types.js';
import { DEFAULT_MODEL_TTFB_TIMEOUT_MS } from '../shared/first-byte-timeout.js';
import { ttfbAttemptTimeoutMs } from './loop/retry-budget.js';

vi.mock('../../awareness/workspace-source.js', () => ({
  gatherWorkspace: vi.fn(() => ({ branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null })),
}));

class FakeJournal implements MessageJournal {
  arr: JournalMessage[] = [];
  get length(): number { return this.arr.length; }
  append(_index: number, message: JournalMessage): void { this.arr.push(structuredClone(message)); }
  truncate(length: number): void { this.arr.length = length; }
  mark(): void {}
  forSubagent(): MessageJournal { return new FakeJournal(); }
  flush(): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
}

const createMock = vi.fn();
class MockAnthropic { messages = { create: createMock }; }

describe('anthropic-direct persistent admission', () => {
  beforeEach(() => {
    createMock.mockReset();
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });
  afterEach(() => { __setAnthropicClientFactory(null); });

  it.each(['initial', 'continuation'])('keeps rejected %s input out of history, journal and the next request', async (segment) => {
    const initial = segment === 'initial';
    createMock.mockImplementation(() => fromArray(makeTextStream(createMock.mock.calls.length === 1 && !initial ? 'first' : 'done')));
    async function* prompts() {
      yield { content: initial ? 'unsent' : 'accepted' };
      yield { content: 'next' };
    }
    const journal = new FakeJournal();
    const q = new AnthropicDirectProvider().query({
      prompt: prompts(),
      config: { model: 'claude-sonnet-4-6', apiKey: 'sk-ant-oat01-test', messageJournal: journal },
    });
    const state = (q as unknown as { state: { lastUsage: ProviderUsage | null; messages: unknown[] } }).state;
    state.lastUsage = { inputTokens: 12_000, outputTokens: 0, contextWindowTokens: 12_000, stopReason: 'end_turn' };
    const prior = await q.getContextUsage?.();
    let reject = initial;
    const seam = Object.assign(async () => { reject = true; return { continueWith: 'unsent' }; },
      { shouldStopRound: async () => reject }) as unknown as BeforeTurnEndFn;
    q.setBeforeTurnEnd?.(seam);

    const completed: ProviderUsage[] = [];
    for await (const ev of q as AsyncIterable<ProviderEvent>) {
      if (ev.type !== 'turn.completed') continue;
      completed.push(ev.usage);
      if (completed.length !== 1) continue;
      expect(q.listRewindTargets?.() ?? []).toHaveLength(initial ? 0 : 1);
      if (initial) {
        expect(await q.getContextUsage?.()).toEqual(prior);
        expect(ev.usage.inputTokens).toBeUndefined();
        expect(state.messages).toHaveLength(0);
      } else {
        // The assistant answer stays; the refused nudge never follows it.
        expect(state.messages.map((m) => (m as { role: string }).role)).toEqual(['user', 'assistant']);
      }
      q.setBeforeTurnEnd?.(undefined);
    }
    expect(completed).toHaveLength(2);
    expect(createMock).toHaveBeenCalledTimes(initial ? 1 : 2);
    expect(JSON.stringify([createMock.mock.calls, journal.arr, state.messages])).not.toContain('unsent');
  });
});

describe('anthropic-direct admission edge cases', () => {
  beforeEach(() => {
    createMock.mockReset();
    createMock.mockImplementation(() => fromArray(makeTextStream('done')));
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });
  afterEach(() => { __setAnthropicClientFactory(null); });

  async function runOnce(shouldStopRound: (cost: number | undefined, signal: AbortSignal) => Promise<boolean>, onQuery?: (q: { interrupt?: () => Promise<void> }) => void) {
    async function* prompts() { yield { content: 'go' }; yield { content: 'next' }; }
    const q = new AnthropicDirectProvider().query({
      prompt: prompts(),
      config: { model: 'claude-sonnet-4-6', apiKey: 'sk-ant-oat01-test' },
    });
    onQuery?.(q as never);
    const seam = Object.assign(async () => undefined, { shouldStopRound }) as unknown as BeforeTurnEndFn;
    q.setBeforeTurnEnd?.(seam);
    const terminals: ProviderEvent[] = [];
    for await (const ev of q as AsyncIterable<ProviderEvent>) {
      if (ev.type !== 'turn.completed' && ev.type !== 'error') continue;
      terminals.push(ev);
      q.setBeforeTurnEnd?.(undefined);
    }
    return { terminals, messages: (q as unknown as { state: { messages: unknown[] } }).state.messages };
  }

  it('a limit crossed after driver admission does not strand the admitted prompt', async () => {
    let calls = 0;
    // Admits once, then refuses every later check (deadline crossed).
    const { terminals } = await runOnce(async () => ++calls > 1);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(calls).toBe(1);
    expect(terminals.every((e) => e.type === 'turn.completed')).toBe(true);
  });

  it('an abort during admission reports an interrupt, not a limit stop', async () => {
    let query: { interrupt?: () => Promise<void> } = {};
    const { terminals, messages } = await runOnce(async () => { await query.interrupt?.(); return true; }, (q) => { query = q; });
    const first = terminals[0];
    expect(first?.type === 'turn.completed' && first.usage.stopReason).toBe('interrupted');
    expect(JSON.stringify(messages)).not.toContain('"go"');
  });

  it('a throwing limit check fails closed with an error and keeps the session alive', async () => {
    const { terminals, messages } = await runOnce(async () => { throw new Error('limit check broke'); });
    expect(terminals[0]?.type).toBe('error');
    expect(terminals).toHaveLength(2);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(messages)).not.toContain('"go"');
  });
});

describe('anthropic-direct partial usage pricing', () => {
  const model = 'claude-sonnet-4-6';
  it.each([
    ['missing output', { input_tokens: 10 }],
    ['missing input', { output_tokens: 10 }],
    ['negative input', { input_tokens: -1, output_tokens: 10 }],
  ])('leaves cost unset on %s', (_label, usage) => {
    const out = toProviderUsage(usage as unknown as Usage, 'end_turn', model);
    expect(out.totalCostUsd).toBeUndefined();
  });
  it('prices complete counts, including explicit zeros', () => {
    expect(toProviderUsage({ input_tokens: 0, output_tokens: 0 } as unknown as Usage, 'end_turn', model).totalCostUsd).toBe(0);
    expect(toProviderUsage({ input_tokens: 1000, output_tokens: 10 } as unknown as Usage, 'end_turn', model).totalCostUsd).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// #5771 — gaps in coverage not present in the existing tests above
// ---------------------------------------------------------------------------

describe('anthropic-direct retry-tier replay rechecks limits (#5771)', () => {
  // `preAdmitted` is a one-shot flag: it is consumed by the FIRST admitRound
  // call so the driver does not re-ask a limit that was already consulted.
  // A retry-tier replay (second runTurn call with the same TurnAccumulator)
  // must NOT carry preAdmitted=true — it must call shouldStopRound afresh so
  // any limit that crossed during the backoff is caught.
  it('the second runTurn call on the same accumulator rechecks shouldStopRound', async () => {
    const turn = new TurnAccumulator();
    // First call: pre-admit (mirrors what query-turn-driver.ts does).
    turn.preAdmitted = true;

    const shouldStop = vi.fn().mockResolvedValue(false);
    const beforeTurnEnd = Object.assign(async () => undefined, { shouldStopRound: shouldStop }) as unknown as BeforeTurnEndFn;

    const client1 = makeClient(() => fromArray(makeTextStream('first')));
    const events1: ProviderEvent[] = [];
    for await (const ev of runTurn({
      client: client1, messages: [{ role: 'user', content: 'go' }],
      system: null, tools: null,
      toolDispatcher: makeDispatcher(() => Promise.resolve({ content: 'ok' })),
      model: 'claude-sonnet-4-6', maxTokens: 1024, headers: {},
      signal: new AbortController().signal, ctx,
      beforeTurnEnd, turnState: turn,
    })) events1.push(ev);

    // preAdmitted consumed: first call did NOT invoke shouldStopRound.
    expect(shouldStop).not.toHaveBeenCalled();

    // Simulate a retry-tier replay: preAdmitted is false (already consumed).
    // The second runTurn with the same accumulator MUST recheck.
    const client2 = makeClient(() => fromArray(makeTextStream('retry answer')));
    const events2: ProviderEvent[] = [];
    for await (const ev of runTurn({
      client: client2, messages: [{ role: 'user', content: 'go' }],
      system: null, tools: null,
      toolDispatcher: makeDispatcher(() => Promise.resolve({ content: 'ok' })),
      model: 'claude-sonnet-4-6', maxTokens: 1024, headers: {},
      signal: new AbortController().signal, ctx,
      beforeTurnEnd, turnState: turn,
    })) events2.push(ev);

    // On the replay, shouldStopRound must have been called.
    expect(shouldStop).toHaveBeenCalledOnce();
    expect(events2.some(e => e.type === 'turn.completed')).toBe(true);
  });

  it('a limit that fires on retry-tier replay stops before another request', async () => {
    const turn = new TurnAccumulator();
    // First call: pre-admitted — no check, runs fine.
    turn.preAdmitted = true;
    const client1 = makeClient(() => fromArray(makeTextStream('first')));
    for await (const _ of runTurn({
      client: client1, messages: [{ role: 'user', content: 'go' }],
      system: null, tools: null,
      toolDispatcher: makeDispatcher(() => Promise.resolve({ content: 'ok' })),
      model: 'claude-sonnet-4-6', maxTokens: 1024, headers: {},
      signal: new AbortController().signal, ctx, turnState: turn,
    })) { /* drain */ }

    // Second call (retry replay): limit fires immediately.
    const shouldStop = vi.fn().mockResolvedValue(true);
    const beforeTurnEnd = Object.assign(async () => undefined, { shouldStopRound: shouldStop }) as unknown as BeforeTurnEndFn;
    let client2Called = false;
    const client2 = makeClient(() => { client2Called = true; return fromArray(makeTextStream('should not reach')); });
    const events2: ProviderEvent[] = [];
    for await (const ev of runTurn({
      client: client2, messages: [{ role: 'user', content: 'go' }],
      system: null, tools: null,
      toolDispatcher: makeDispatcher(() => Promise.resolve({ content: 'ok' })),
      model: 'claude-sonnet-4-6', maxTokens: 1024, headers: {},
      signal: new AbortController().signal, ctx,
      beforeTurnEnd, turnState: turn,
    })) events2.push(ev);

    expect(shouldStop).toHaveBeenCalledOnce();
    // No model request should have been made.
    expect(client2Called).toBe(false);
    expect(events2.some(e => e.type === 'turn.completed')).toBe(true);
  });
});

describe('anthropic-direct inter-round cost visible to limit check (#5771)', () => {
  // After a tool-use round, turnCostUsd reflects that round's spend.
  // The inter-round shouldStopRound check at loop.ts line 386 must see
  // the accumulated cost — not the initial zero — so a budget limit fires
  // before the next dispatch instead of after.
  it('shouldStopRound is called with accumulated cost after a priced tool round', async () => {
    // Build a tool-use stream whose message_delta carries BOTH input and output
    // tokens so toProviderUsage can price it (validTokenCount requires both).
    const toolStreamWithFullUsage: RawMessageStreamEvent[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_t', type: 'message', role: 'assistant', content: [],
          model: 'claude-test', stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      } as unknown as RawMessageStreamEvent,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'probe', input: {} } } as unknown as RawMessageStreamEvent,
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } } as unknown as RawMessageStreamEvent,
      { type: 'content_block_stop', index: 0 } as unknown as RawMessageStreamEvent,
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 10, input_tokens: 100 },
      } as unknown as RawMessageStreamEvent,
      { type: 'message_stop' } as unknown as RawMessageStreamEvent,
    ];

    const seenCosts: (number | undefined)[] = [];
    const shouldStop = vi.fn(async (cost: number | undefined) => {
      seenCosts.push(cost);
      return true; // stop immediately — do not proceed to dispatch
    });
    const beforeTurnEnd = Object.assign(async () => undefined, { shouldStopRound: shouldStop }) as unknown as BeforeTurnEndFn;

    // Pre-admit so the admission check (cost=0) is skipped for the first round.
    // This mirrors what query-turn-driver.ts does: the driver pre-admits to avoid
    // a redundant check, and the first shouldStopRound call comes from the
    // inter-round gate (loop.ts:386) with the round's accumulated cost.
    const turn = new TurnAccumulator();
    turn.preAdmitted = true;

    const client = makeClient(() => fromArray(toolStreamWithFullUsage));
    const events: ProviderEvent[] = [];
    for await (const ev of runTurn({
      client, messages: [{ role: 'user', content: 'go' }],
      system: null, tools: null,
      toolDispatcher: makeDispatcher(() => Promise.resolve({ content: 'ok' })),
      model: 'claude-sonnet-4-6', maxTokens: 1024, headers: {},
      signal: new AbortController().signal, ctx, beforeTurnEnd, turnState: turn,
    })) events.push(ev);

    // shouldStopRound must have been called with the round's accumulated cost.
    expect(shouldStop).toHaveBeenCalledOnce();
    const [cost] = seenCosts;
    // Cost must be a priced non-zero number — not undefined and not zero.
    expect(typeof cost).toBe('number');
    expect((cost as number)).toBeGreaterThan(0);
    expect(events.some(e => e.type === 'turn.completed')).toBe(true);
  });
});

describe('anthropic-direct enabled file checkpoints stamp userMessageId (#5771)', () => {
  beforeEach(() => {
    createMock.mockReset();
    createMock.mockImplementation(() => fromArray(makeTextStream('done')));
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });
  afterEach(() => { __setAnthropicClientFactory(null); });

  it('turn.completed carries userMessageId when enableFileCheckpointing is true', async () => {
    async function* prompts() { yield { content: 'go', userMessageId: 'msg-uuid-1' }; }
    const q = new AnthropicDirectProvider().query({
      prompt: prompts(),
      config: {
        model: 'claude-sonnet-4-6',
        apiKey: 'sk-ant-oat01-test',
        enableFileCheckpointing: true,
      },
    });
    const completed: ProviderEvent[] = [];
    for await (const ev of q as AsyncIterable<ProviderEvent>) {
      if (ev.type === 'turn.completed') completed.push(ev);
    }
    expect(completed).toHaveLength(1);
    // userMessageId must be stamped on the event.
    expect((completed[0] as Record<string, unknown>)['userMessageId']).toBeDefined();
  });

  it('turn.completed has no userMessageId when checkpointing is disabled', async () => {
    async function* prompts() { yield { content: 'go' }; }
    const q = new AnthropicDirectProvider().query({
      prompt: prompts(),
      config: { model: 'claude-sonnet-4-6', apiKey: 'sk-ant-oat01-test' },
    });
    const completed: ProviderEvent[] = [];
    for await (const ev of q as AsyncIterable<ProviderEvent>) {
      if (ev.type === 'turn.completed') completed.push(ev);
    }
    expect(completed).toHaveLength(1);
    expect((completed[0] as Record<string, unknown>)['userMessageId']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #5771 gap (a): in-loop TTFB retry rechecks persistent limits
// ---------------------------------------------------------------------------

describe('anthropic-direct TTFB retry rechecks persistent limits (#5771)', () => {
  // A TTFB stall fires inside the round loop (connection-phase). After the
  // re-drive succeeds, the loop re-enters admitRound which calls
  // shouldStopRound again.  If a limit crossed during the stall, the loop
  // must catch it on the re-check and stop BEFORE delivering another response.
  //
  // Uses fake timers exactly like loop.ttfb.test.ts so no real wall-clock
  // sleeps run.

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('AFK_MODEL_TTFB_TIMEOUT_MS', '180000');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  /** Per-attempt bound at the default per-round budget, +1s to fire it. */
  const ATTEMPT_MS = ttfbAttemptTimeoutMs(DEFAULT_MODEL_TTFB_TIMEOUT_MS) + 1_000;

  async function runWithTtfbStall(shouldStopFn: (cost: number | undefined) => Promise<boolean>) {
    const shouldStop = vi.fn(shouldStopFn);
    const beforeTurnEnd = Object.assign(
      async () => undefined,
      { shouldStopRound: shouldStop },
    ) as unknown as BeforeTurnEndFn;

    // Connection-phase stall on attempt 1; attempt 2 streams normally.
    // Must use AnthropicClientLike directly (not makeClient) so the factory
    // receives `opts.signal` — the per-request signal that the TTFB watchdog
    // aborts.  Without it the stall promise never rejects and the test hangs.
    let callCount = 0;
    const client: AnthropicClientLike = {
      messages: {
        create: vi.fn((_params: unknown, opts: unknown) => {
          callCount += 1;
          const signal = (opts as { signal: AbortSignal }).signal;
          if (callCount === 1) {
            // Connection-phase stall: the promise rejects ONLY when the TTFB
            // watchdog aborts the request signal.  Mirrors connectionStall()
            // from loop.ttfb.test.ts.
            return new Promise<AsyncIterable<RawMessageStreamEvent>>((_res, rej) => {
              if (signal.aborted) { rej(new Error('aborted')); return; }
              signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
            });
          }
          // Attempt 2: stream normally.
          return Promise.resolve(fromArray(makeTextStream('recovered')));
        }),
      },
    };

    // preAdmitted=true mirrors query-turn-driver.ts: the driver already
    // consulted the limit before the first request, so admitRound skips the
    // check on the FIRST loop iteration. The check only fires on subsequent
    // iterations — including the one that follows the TTFB re-drive.
    const turn = new TurnAccumulator();
    turn.preAdmitted = true;

    const events: ProviderEvent[] = [];
    const runPromise = (async () => {
      for await (const ev of runTurn({
        client,
        messages: [{ role: 'user', content: 'go' }],
        system: null, tools: null,
        toolDispatcher: makeDispatcher(() => Promise.resolve({ content: 'ok' })),
        model: 'claude-sonnet-4-6', maxTokens: 1024, headers: {},
        signal: new AbortController().signal, ctx,
        beforeTurnEnd, turnState: turn,
      })) events.push(ev);
    })();

    // Advance past the per-attempt TTFB bound so the stall fires and the
    // connection-phase retry runs.
    await vi.advanceTimersByTimeAsync(ATTEMPT_MS);
    await runPromise;

    return { callCount, shouldStop, events };
  }

  it('a limit that fires after the TTFB retry stops the loop before delivering another response', async () => {
    // shouldStopRound returns true on its first call (simulates a limit that
    // crossed during the TTFB stall).
    const { callCount, shouldStop, events } = await runWithTtfbStall(async () => true);

    // Only one create() call: the stall fired and was counted as a TTFB retry,
    // then admitRound ran shouldStopRound which returned true — stopping the
    // loop BEFORE a second create() was opened.
    expect(callCount).toBe(1);
    // shouldStopRound called exactly once — on the admitRound after the retry.
    expect(shouldStop).toHaveBeenCalledOnce();
    // The TTFB retry DID fire (stream.retry emitted) before the check stopped it.
    expect(events.some(e => e.type === 'stream.retry')).toBe(true);
    // Loop stopped: the turn completes but no assistant text surfaces.
    expect(events.some(e => e.type === 'turn.completed')).toBe(true);
    expect(events.some(e => e.type === 'assistant.message')).toBe(false);
  });

  it('the loop continues normally when no limit fires after the TTFB retry', async () => {
    // shouldStopRound always admits.
    const { callCount, shouldStop, events } = await runWithTtfbStall(async () => false);

    expect(callCount).toBe(2);
    // shouldStopRound called once — admitted, so the round ran.
    expect(shouldStop).toHaveBeenCalledOnce();
    // Turn completed successfully, recovered text surfaced.
    expect(events.some(e => e.type === 'turn.completed')).toBe(true);
    expect(events.find(e => e.type === 'error')).toBeUndefined();
    expect(events.some(e => e.type === 'assistant.message' && (e as { text?: string }).text === 'recovered')).toBe(true);
  });
});

describe('anthropic-direct streamed partial usage leaves cost unset end-to-end (#5771)', () => {
  // Unit-level coverage lives in persistent-admission.test.ts
  // ("anthropic-direct partial usage pricing") and translate.test.ts.
  // This block tests the full AnthropicDirectProvider → translateMessageStream
  // → toProviderUsage path: a stream that emits message_start but no
  // message_delta.usage must surface a turn.completed with totalCostUsd unset,
  // not priced at the provisional output_tokens: 0 from message_start.
  beforeEach(() => {
    createMock.mockReset();
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });
  afterEach(() => { __setAnthropicClientFactory(null); });

  it('totalCostUsd is unset when message_delta carries no usage (shim path)', async () => {
    // Simulate a shim that sends message_start (provisional output_tokens: 0)
    // but whose message_delta omits the usage field entirely.
    const noUsageDeltaStream: RawMessageStreamEvent[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_x', type: 'message', role: 'assistant', content: [],
          model: 'claude-test', stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      } as unknown as RawMessageStreamEvent,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } as unknown as RawMessageStreamEvent,
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } } as unknown as RawMessageStreamEvent,
      { type: 'content_block_stop', index: 0 } as unknown as RawMessageStreamEvent,
      // message_delta with NO usage key — shim omits final output count.
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } } as unknown as RawMessageStreamEvent,
      { type: 'message_stop' } as unknown as RawMessageStreamEvent,
    ];
    createMock.mockImplementation(() => fromArray(noUsageDeltaStream));

    async function* prompts() { yield { content: 'go' }; }
    const q = new AnthropicDirectProvider().query({
      prompt: prompts(),
      config: { model: 'claude-sonnet-4-6', apiKey: 'sk-ant-oat01-test' },
    });
    const completed: ProviderEvent[] = [];
    for await (const ev of q as AsyncIterable<ProviderEvent>) {
      if (ev.type === 'turn.completed') completed.push(ev);
    }
    expect(completed).toHaveLength(1);
    const done = completed[0]!;
    if (done.type !== 'turn.completed') throw new Error('expected turn.completed');
    // totalCostUsd must be unset — the provisional 0 output count must not be priced.
    expect(done.usage.totalCostUsd).toBeUndefined();
    // inputTokens from message_start is preserved.
    expect(done.usage.inputTokens).toBe(100);
  });
});
