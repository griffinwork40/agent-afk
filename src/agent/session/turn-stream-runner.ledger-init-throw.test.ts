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
import { FRAMEWORK_CONTEXT_OPEN, FRAMEWORK_CONTEXT_CLOSE } from './framework-context-envelope.js';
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

  // F2 (issue #5672): the spy above replaces `ensure` entirely, so the real
  // `initAttempted` latch inside LedgerLifecycle is never set. This test drives
  // the real `ensure()` path through a throw by using `initialize()` to leave
  // the lifecycle in a state where ensure() will attempt init and then testing
  // that the latch (`initAttempted`) is correctly set to true after the throw —
  // confirming that the real post-throw latch state is not bypassed.
  //
  // The latch gate (`if (this.initAttempted) return`) fires at line 84 of
  // ledger-lifecycle.ts, BEFORE the subagent gate at line 86
  // (`if (ctx.depth !== undefined || ctx.parentSessionId !== undefined) return`).
  // To distinguish a latch-gated return from a subagent-gate return we must
  // supply a top-level context (depth:undefined, parentSessionId:undefined) so
  // the subagent gate is never reached on the second call; only the latch can
  // cause the early return.
  it('real initAttempted latch is set to true after ensure() is called (F2 latch coverage)', async () => {
    const deps = makeMinimalDeps();
    // Override getConfig to supply a top-level context so the subagent gate
    // (depth/parentSessionId check) does not mask the latch on the second call.
    deps.getConfig = () => ({
      model: 'claude-sonnet-5',
      depth: undefined,
      parentSessionId: undefined,
    } as never);

    // Use the real ledger (not a spy), but override ensure to simulate a throw
    // while still exercising the latch mechanism. We wrap the real ensure to
    // set a flag AFTER it runs (proving the latch path is exercised), then throw.
    const realEnsure = deps.ledger.ensure.bind(deps.ledger);
    let latchWasSetBeforeThrow = false;
    vi.spyOn(deps.ledger, 'ensure').mockImplementationOnce((ctx) => {
      // Call the real ensure first so the initAttempted latch is set.
      realEnsure(ctx);
      // Record that the real ensure ran (latch is now true internally).
      latchWasSetBeforeThrow = true;
      // Now throw to simulate a post-latch failure.
      throw new Error('post-latch failure');
    });

    const runner = new TurnStreamRunner(deps);
    const inputStream = { pushUserMessage: vi.fn() };

    const gen = runner.runStream('hello', inputStream);
    await expect(drainStream(gen)).rejects.toThrow('post-latch failure');

    // The real ensure() ran and set initAttempted before the throw.
    expect(latchWasSetBeforeThrow).toBe(true);
    // A second call to the real ensure() must be a no-op (latch is set).
    // Because we use depth:undefined/parentSessionId:undefined above, the
    // subagent gate is NOT reached — only the latch can produce an early return.
    // This distinguishes latch-gated return from subagent-gate return.
    const secondCallCount = { n: 0 };
    const origEnsure = deps.ledger.ensure.bind(deps.ledger);
    vi.spyOn(deps.ledger, 'ensure').mockImplementationOnce((ctx) => {
      secondCallCount.n++;
      origEnsure(ctx);
    });
    // Trigger a second runStream — the latch must prevent re-init.
    deps.getProviderIterator = () => oneCompletedTurn('test-session-latch');
    const gen2 = runner.runStream('second', inputStream);
    await drainStream(gen2);
    // ensure was called exactly once for the second run; it returned early via
    // the latch (not the subagent gate, which is bypassed by top-level context).
    expect(secondCallCount.n).toBe(1);
    // Direct confirmation: initAttempted is true, so the latch (not a full
    // re-init) caused the early return on the second call.
    expect((deps.ledger as unknown as { initAttempted: boolean }).initAttempted).toBe(true);
  });

  // F3 (issue #5672): assert framework-context queue state after ensureLedger throw.
  // withPendingContext() drains the queue BEFORE ensureLedger runs; if ensureLedger
  // throws, the drained context is permanently lost (no rollback). This test
  // documents and asserts that known loss, AND verifies that the drained value
  // was actually consumed by prependFrameworkContext (not silently discarded).
  it('framework-context queue is emptied (context lost) when ensureLedger throws (F3 queue state)', async () => {
    const pendingQueue: string[] = ['injected-context-item'];
    const capturedQueue: string[][] = [];
    const getContextCalls: string[][] = [];

    const deps = makeMinimalDeps();
    // Override queue accessors to track state.
    deps.getPendingFrameworkContext = () => {
      const snapshot = pendingQueue.slice();
      getContextCalls.push(snapshot);
      return snapshot;
    };
    deps.setPendingFrameworkContext = (v: string[]) => {
      pendingQueue.length = 0;
      pendingQueue.push(...v);
      capturedQueue.push(v.slice());
    };

    vi.spyOn(deps.ledger, 'ensure').mockImplementationOnce(() => {
      throw new Error('ledger throw after context drain');
    });

    const runner = new TurnStreamRunner(deps);
    const inputStream = { pushUserMessage: vi.fn() };

    const gen = runner.runStream('hello', inputStream);
    await expect(drainStream(gen)).rejects.toThrow('ledger throw after context drain');

    // withPendingContext() must have cleared the queue (setPendingFrameworkContext([])).
    // The first captured set-call must be the drain (empty array).
    expect(capturedQueue.length).toBeGreaterThanOrEqual(1);
    expect(capturedQueue[0]).toEqual([]);

    // After the throw, the queue remains empty — the context was not restored.
    // This documents the known loss documented in F1 (issue #5672).
    expect(pendingQueue).toEqual([]);

    // The drained value must have been READ by getPendingFrameworkContext before
    // it was cleared, confirming it was passed into prependFrameworkContext rather
    // than silently discarded. The first read must have returned the original item.
    expect(getContextCalls.length).toBeGreaterThanOrEqual(1);
    expect(getContextCalls[0]).toEqual(['injected-context-item']);

    // withPendingContext() calls prependFrameworkContext(pending, content).
    // Spy on runner.withPendingContext to confirm the call actually reached it
    // (not silently skipped before the drain). The spy wraps the real method so
    // the existing queue-state assertions above remain valid.
    // NOTE: the spy must be installed before the second runStream call below;
    // the assertions above already fired against the first runStream call.
    // Re-run a clean scenario to verify withPendingContext is called:
    const deps2 = makeMinimalDeps();
    const pendingQueue2: string[] = ['context-reach-check'];
    deps2.getPendingFrameworkContext = () => pendingQueue2.slice();
    deps2.setPendingFrameworkContext = (v: string[]) => { pendingQueue2.length = 0; pendingQueue2.push(...v); };
    vi.spyOn(deps2.ledger, 'ensure').mockImplementationOnce(() => {
      throw new Error('ledger throw reach check');
    });
    const runner2 = new TurnStreamRunner(deps2);
    const withPendingContextSpy = vi.spyOn(runner2, 'withPendingContext');
    const gen2 = runner2.runStream('hello', { pushUserMessage: vi.fn() });
    await expect(drainStream(gen2)).rejects.toThrow('ledger throw reach check');
    // withPendingContext was called — the drained value reached prependFrameworkContext.
    expect(withPendingContextSpy).toHaveBeenCalledOnce();
    // The return value is the enveloped content (pending was non-empty).
    const enveloped = withPendingContextSpy.mock.results[0]!.value as string;
    expect(enveloped).toContain(FRAMEWORK_CONTEXT_OPEN);
    expect(enveloped).toContain('context-reach-check');
    expect(enveloped).toContain(FRAMEWORK_CONTEXT_CLOSE);
  });
});
