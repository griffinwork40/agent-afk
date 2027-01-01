/**
 * Regression tests for #6142: a send that waits behind an abandoned turn must
 * never become a second reader of the shared provider iterator.
 *
 * Pre-fix, the drain timeout force-ended the old turn in the bookkeeping only.
 * Its settlement loop kept calling `next()`, so the new turn and the old one
 * each took some of the events from one stream.
 *
 * @module agent/session/turn-stream-runner.drain-crossover.test
 */

// Ledger writes are isolated by src/__test-utils__/redirect-paths-env.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTLE_DRAIN_TIMEOUT_MS, SETTLE_WAIT_LIMIT_MS } from '../timeout.js';
import { AgentSession } from './agent-session.js';
import type { ModelProvider, ProviderEvent, ProviderQuery, ProviderQueryArgs } from '../provider.js';
import type { OutputEvent } from '../types.js';

const TICK_MS = 1_000;

interface StubbornProvider extends ModelProvider {
  startedTurns: string[];
  /** Highest number of `next()` calls that were pending at the same moment. */
  maxReaders: number;
  /** Let a stubborn turn reach its terminal event. */
  finish: () => void;
}

/**
 * One iterator shared across turns. A "stubborn" turn ignores its interrupt:
 * it yields a chunk every second (`silent`: nothing at all) until `finish()`.
 */
function createStubbornProvider(mode: 'chatty' | 'silent'): StubbornProvider {
  let finished = false;
  let wake: () => void = () => {};
  const done = new Promise<void>((resolve) => { wake = resolve; });
  const provider: StubbornProvider = {
    name: 'stubborn-provider',
    startedTurns: [],
    maxReaders: 0,
    finish: () => { finished = true; wake(); },
    query(args: ProviderQueryArgs): ProviderQuery {
      const prompts = args.prompt[Symbol.asyncIterator]();
      let close: () => void = () => {};
      const closed = new Promise<'closed'>((resolve) => { close = () => resolve('closed'); });
      async function* events(): AsyncGenerator<ProviderEvent, void, void> {
        yield { type: 'session.init', info: { sessionId: 's-6142', model: 'claude-sonnet-5' } };
        while (true) {
          const next = await Promise.race([prompts.next(), closed]);
          if (next === 'closed' || next.done) return;
          const text = String(next.value.content);
          provider.startedTurns.push(text);
          if (text === 'stubborn') {
            yield { type: 'delta.text', text: 'old-0' };
            yield { type: 'delta.text', text: 'old-1' };
            for (let n = 2; !finished; n++) {
              const tick = new Promise<void>((resolve) => { setTimeout(resolve, TICK_MS); });
              if (await Promise.race([mode === 'chatty' ? tick : done, done, closed]) === 'closed') return;
              if (mode === 'chatty') yield { type: 'delta.text', text: `old-${n}` };
            }
          } else {
            for (let n = 0; n < 4; n++) yield { type: 'delta.text', text: `${text}-${n}` };
          }
          yield { type: 'turn.completed', usage: { stopReason: 'end_turn' }, sessionId: 's-6142' };
        }
      }
      const inner = events();
      let readers = 0;
      return {
        [Symbol.asyncIterator]: () => ({
          async next() {
            provider.maxReaders = Math.max(provider.maxReaders, ++readers);
            try { return await inner.next(); } finally { readers--; }
          },
          return: () => inner.return(),
        }),
        async interrupt() {},
        close: () => close(),
      } as unknown as ProviderQuery;
    },
  };
  return provider;
}

const texts = (events: readonly OutputEvent[]): string[] =>
  events.flatMap((e) => (e.type === 'chunk' ? [e.chunk.content] : []));

/** ESC mid-turn, then stop reading at the next event, as the REPL does. */
async function abandonStubbornTurn(session: AgentSession): Promise<void> {
  let escPressed = false;
  for await (const _ of session.sendMessageStream('stubborn')) {
    if (escPressed) break;
    await session.interrupt();
    escPressed = true;
  }
}

/** Start a send and collect its events in the background. */
function startSend(session: AgentSession, message: string): { events: OutputEvent[]; finished: Promise<void> } {
  const events: OutputEvent[] = [];
  const finished = (async () => {
    for await (const event of session.sendMessageStream(message)) events.push(event);
  })();
  return { events, finished };
}

describe('send behind an abandoned turn that will not stop (#6142)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('gives the new turn exactly its own events when the old turn outlives the drain timeout', async () => {
    const provider = createStubbornProvider('chatty');
    const session = new AgentSession({ model: 'sonnet', provider });
    const broadcast: OutputEvent[] = [];
    void (async () => { for await (const e of session.getOutputStream()) broadcast.push(e); })();
    await abandonStubbornTurn(session);

    const send = startSend(session, 'new');
    await vi.advanceTimersByTimeAsync(SETTLE_DRAIN_TIMEOUT_MS * 2);
    // Still waiting, and the user has been told so exactly once.
    expect(provider.startedTurns).toEqual(['stubborn']);
    expect(send.events.map((e) => e.type)).toEqual(['notice']);

    provider.finish();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await send.finished;

    expect(texts(send.events)).toEqual(['new-0', 'new-1', 'new-2', 'new-3']);
    expect(send.events.at(-1)?.type).toBe('done');
    // The old turn lost nothing either: its chunks are an unbroken run.
    const old = texts(broadcast).filter((t) => t.startsWith('old-'));
    expect(old.length).toBeGreaterThan(SETTLE_DRAIN_TIMEOUT_MS / TICK_MS);
    expect(old).toEqual(old.map((_, n) => `old-${n}`));
    expect(provider.maxReaders).toBe(1);
    await session.close();
  });

  it.each(['chatty', 'silent'] as const)(
    'refuses the send with an error, in bounded time, when a %s turn never ends',
    async (mode) => {
      const provider = createStubbornProvider(mode);
      const session = new AgentSession({ model: 'sonnet', provider });
      await abandonStubbornTurn(session);

      const send = startSend(session, 'new');
      await vi.advanceTimersByTimeAsync(SETTLE_WAIT_LIMIT_MS);
      await send.finished;
      expect(send.events.map((e) => e.type)).toEqual(['notice', 'error']);
      expect(provider.startedTurns).toEqual(['stubborn']);
      expect(session.state).toBe('idle');

      // The refused message was never queued, and the session recovers.
      provider.finish();
      await vi.advanceTimersByTimeAsync(TICK_MS);
      const retry = startSend(session, 'retry');
      await vi.advanceTimersByTimeAsync(0);
      await retry.finished;
      expect(texts(retry.events)).toEqual(['retry-0', 'retry-1', 'retry-2', 'retry-3']);
      expect(provider.startedTurns).toEqual(['stubborn', 'retry']);
      expect(provider.maxReaders).toBe(1);
      await session.close();
    },
  );

  it('ESC cancels a send that has been told it is waiting', async () => {
    const provider = createStubbornProvider('chatty');
    const session = new AgentSession({ model: 'sonnet', provider });
    await abandonStubbornTurn(session);

    const send = startSend(session, 'new');
    await vi.advanceTimersByTimeAsync(SETTLE_DRAIN_TIMEOUT_MS);
    await session.interrupt();
    await vi.advanceTimersByTimeAsync(0);
    await send.finished;

    expect(send.events.map((e) => e.type)).toEqual(['notice', 'done']);
    expect(provider.startedTurns).toEqual(['stubborn']);
    provider.finish();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await session.close();
  });
});
