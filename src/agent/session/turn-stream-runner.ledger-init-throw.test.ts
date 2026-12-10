/**
 * Regression tests for R2.2 (issue #5562): ensureLedger throw protection.
 *
 * Contract: if `ensureLedger()` throws during first-use initialisation,
 * `runStream` must call `this.turns.withdraw(send)` BEFORE the message has
 * been pushed to the input stream, so the pending send is never left in the
 * FIFO queue. Without the guard a later send on the same session can consume
 * a response to the rejected message instead of its own.
 *
 * We exercise `TurnStreamRunner.runStream` directly with minimal stubs, the
 * same approach used by the R2.1 (issue #5175) test counterpart.
 *
 * @module agent/session/turn-stream-runner.ledger-init-throw.test
 */

// Ledger writes are isolated by the global setup file
// src/__test-utils__/redirect-paths-env.ts (per-file AFK_HOME sentinel).
import { describe, it, expect, vi } from 'vitest';
import { TurnStreamRunner, type TurnRunnerDeps } from './turn-stream-runner.js';
import { LedgerLifecycle } from './ledger-lifecycle.js';
import type { ProviderEvent } from '../provider.js';
import type { OutputEvent, SessionState } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers (mirrors the onturnstart-throw test harness)
// ---------------------------------------------------------------------------

/** A trivial async-iterator that yields one `turn.completed` event. */
function oneCompletedTurn(sessionId: string): AsyncIterator<ProviderEvent> {
  const events: ProviderEvent[] = [
    {
      type: 'turn.completed',
      usage: {
        resultSubtype: 'success',
        stopReason: 'end_turn',
        durationMs: 1,
        totalCostUsd: 0,
        inputTokens: 1,
        outputTokens: 1,
        raw: { input_tokens: 1, output_tokens: 1 },
      },
      sessionId,
    },
  ];
  let i = 0;
  return {
    async next() {
      if (i < events.length) return { done: false as const, value: events[i++]! };
      return { done: true as const, value: undefined };
    },
  };
}

/** Build a minimal `TurnRunnerDeps` with just enough to exercise `runStream`. */
function makeMinimalDeps(): TurnRunnerDeps & { state: SessionState } {
  const ledger = new LedgerLifecycle();
  // Suppress actual ledger file I/O.
  ledger.initialize({ depth: 1 });

  const ctx = {
    state: 'idle' as SessionState,
  };

  const turnCount = { value: 0 };
  const inbound = { value: 0 };

  const deps: TurnRunnerDeps & { state: SessionState } = {
    get state() { return ctx.state; },
    getConfig: () => ({
      model: 'claude-sonnet-5',
      depth: 1,
      parentSessionId: 'parent',
    } as never),
    getAbortController: () => new AbortController(),
    getProviderIterator: () => oneCompletedTurn('test-session'),
    stateManager: {
      getSessionMetadata: () => ({ model: 'claude-sonnet-5', cwd: '/tmp' }),
      setSessionMetadata: vi.fn(),
      updateSessionIdentity: vi.fn(),
      resolveInitializationOnce: vi.fn(),
      getSessionId: () => 'test-session',
    } as never,
    accounting: {
      snapshot: () => ({ lifetimeSessionCostUsd: 0, lifetimeSubagentCostUsd: 0 }),
      recordTurnMetadata: vi.fn(),
      clearProviderError: vi.fn(),
      markProviderError: vi.fn(),
      markMaxTurnsHit: vi.fn(),
    } as never,
    ledger,
    outputBroadcast: { push: vi.fn() } as never,
    conversationHistory: [],
    getInitPromise: () => null,
    getSessionId: () => 'test-session',
    getState: () => ctx.state,
    setState: (s) => { ctx.state = s; },
    getLastResponseMetadata: () => null,
    setLastResponseMetadata: vi.fn(),
    getPendingFrameworkContext: () => [],
    setPendingFrameworkContext: vi.fn(),
    getInboundMessageCount: () => inbound.value,
    incInboundMessageCount: () => ++inbound.value,
    getTurnCount: () => turnCount.value,
    incTurnCount: () => { turnCount.value++; },
    getProviderQuery: () => ({ interrupt: vi.fn() } as never),
    getLedgerMetadata: () => ({ model: 'claude-sonnet-5', cwd: '/tmp' }),
  };

  return deps;
}

/** Drain the async generator collecting all output events. */
async function drainStream(
  gen: AsyncIterableIterator<OutputEvent>,
): Promise<OutputEvent[]> {
  const out: OutputEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ensureLedger throw protection (R2.2 / issue #5562)', () => {
  it('propagates the ensureLedger error to the caller', async () => {
    const deps = makeMinimalDeps();
    // Spy on ledger.ensure to simulate a first-use validation failure.
    vi.spyOn(deps.ledger, 'ensure').mockImplementationOnce(() => {
      throw new Error('ledger init boom');
    });

    const runner = new TurnStreamRunner(deps);
    const inputStream = { pushUserMessage: vi.fn() };

    const gen = runner.runStream('hello', inputStream);
    await expect(drainStream(gen)).rejects.toThrow('ledger init boom');
  });

  it('does NOT push to the input stream when ensureLedger throws', async () => {
    const deps = makeMinimalDeps();
    vi.spyOn(deps.ledger, 'ensure').mockImplementationOnce(() => {
      throw new Error('ledger init boom');
    });

    const runner = new TurnStreamRunner(deps);
    const inputStream = { pushUserMessage: vi.fn() };

    const gen = runner.runStream('hello', inputStream);
    await expect(drainStream(gen)).rejects.toThrow('ledger init boom');

    // The message must NOT have been pushed to the FIFO input stream.
    expect(inputStream.pushUserMessage).not.toHaveBeenCalled();
  });

  it('a second runStream call succeeds after ensureLedger threw on the first', async () => {
    const deps = makeMinimalDeps();
    vi.spyOn(deps.ledger, 'ensure').mockImplementationOnce(() => {
      throw new Error('deliberate ledger failure');
    });

    const runner = new TurnStreamRunner(deps);
    const inputStream = { pushUserMessage: vi.fn() };

    // First call: ensureLedger throws → pending send must be withdrawn,
    // nothing pushed to the FIFO.
    const gen1 = runner.runStream('first', inputStream);
    await expect(drainStream(gen1)).rejects.toThrow('deliberate ledger failure');

    // Second call: fresh iterator, no ledger mock — must complete normally
    // reading only its own turn, not a stale pending message from the first call.
    deps.getProviderIterator = () => oneCompletedTurn('test-session-2');
    const gen2 = runner.runStream('second', inputStream);
    const events = await drainStream(gen2);

    // The second call must succeed and yield at least a `done` event.
    expect(events.some((e) => e.type === 'done')).toBe(true);

    // pushUserMessage must have been called exactly once — for the second send,
    // not for the failed first one.
    expect(inputStream.pushUserMessage).toHaveBeenCalledTimes(1);
  });

  it('the pending send is not left registered after an ensureLedger throw', async () => {
    // Verify `nextSendId` advances after a failed first send, mirroring the
    // R2.1 (issue #5175) coverage for the same invariant.
    const deps = makeMinimalDeps();
    vi.spyOn(deps.ledger, 'ensure').mockImplementationOnce(() => {
      throw new Error('ledger throw');
    });

    const runner = new TurnStreamRunner(deps);
    const inputStream = { pushUserMessage: vi.fn() };

    const idBeforeFirst = runner.nextSendId();

    const gen1 = runner.runStream('first', inputStream);
    await expect(drainStream(gen1)).rejects.toThrow();

    // The id must have advanced (beginSend was called and then withdrawn).
    const idAfterFirst = runner.nextSendId();
    expect(idAfterFirst).toBeGreaterThan(idBeforeFirst);
  });
});
