/**
 * Integration tests for issue #5736: done-guard coverage gaps from PR #5720 review.
 *
 * Finding 1 (F2 integration, lines 63-99 of turn-stream-runner.5673.test.ts):
 *   The existing layer-1 unit tests only simulate try/finally semantics locally
 *   and never invoke `consumeDoneEvent` or any production class. This file adds
 *   a true integration test that uses a mock provider which sets
 *   `stopDispatchedBySeam = true` via its `setBeforeTurnEnd` seam, confirming
 *   that `consumeDoneEvent` skips `dispatchTurnStop` on the try branch while
 *   the finally block still records `done` and broadcasts it exactly once.
 *
 * Finding 2 (F5, `TurnStreamRunner.runStream` outer-finally suppression branch):
 *   The F5 debugLog suppression branch (`!doneYielded && _doneRecordedThisTurn`)
 *   is reachable only when `dispatchTurnStop` itself throws an `AbortError` —
 *   plain hook errors are swallowed by `dispatchStopHook` and never propagate.
 *   We mock the `turn-stream-runner.stop` module so `dispatchTurnStop` throws
 *   an `AbortError`, which propagates through `consumeDoneEvent`'s try block
 *   after the finally sets `_doneRecordedThisTurn = true`. The outer finally
 *   then hits `!doneYielded && _doneRecordedThisTurn` and logs the suppression.
 *
 * @module agent/session/turn-stream-runner.5736.test
 */

// History: #5736 — adds integration-layer coverage for the F2 seam path and
// the F5 debugLog suppression branch left unexercised after PR #5720.

// Ledger writes are isolated by the global setup file
// src/__test-utils__/redirect-paths-env.ts (per-file AFK_HOME sentinel).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgentSession } from './agent-session.js';
import { createMockProvider } from '../__fixtures__/mock-provider.js';
import { readLedger, type LedgerRecord } from '../session-ledger.js';
import { AbortError } from '../../utils/errors.js';
import type { OutputEvent } from '../types.js';
import type { StopWiring } from '../types/session-types.js';

// ---------------------------------------------------------------------------
// Module-level mocks — declared before all imports so Vitest's static
// hoisting moves them before the module graph is resolved.
//
// Contract:
//   1. debug.js → vi.fn() so the F5 suppression log call is captured without
//      touching stderr.
//   2. turn-stream-runner.stop → controllable factory; a mutable flag
//      (_throwAbortFromDispatch) makes dispatchTurnStop throw AbortError for
//      F5 tests. AbortError is the ONLY error class that escapes
//      dispatchStopHook and propagates through consumeDoneEvent's try block,
//      triggering the outer finally's suppression branch.
// ---------------------------------------------------------------------------
vi.mock('../../utils/debug.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../utils/debug.js')>();
  return { ...original, debugLog: vi.fn() };
});

// Mutable per-test flag read by the hoisted factory below.
let _throwAbortFromDispatch = false;

vi.mock('./turn-stream-runner.stop.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./turn-stream-runner.stop.js')>();
  return {
    ...original,
    dispatchTurnStop: vi.fn(async (...args: Parameters<typeof original.dispatchTurnStop>) => {
      if (_throwAbortFromDispatch) {
        throw new AbortError('test-abort-5736-f5');
      }
      return original.dispatchTurnStop(...args);
    }),
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function collectEvents(session: AgentSession, message: string): Promise<OutputEvent[]> {
  const events: OutputEvent[] = [];
  for await (const event of session.sendMessageStream(message)) {
    events.push(event);
  }
  return events;
}

async function collectLedger(sessionId: string): Promise<LedgerRecord[]> {
  const out: LedgerRecord[] = [];
  for await (const r of readLedger(sessionId)) out.push(r);
  return out;
}

function makeStopWiring(overrides?: Partial<StopWiring>): StopWiring {
  return {
    getHasNextTurn: () => false,
    onStopInjectContext: vi.fn(),
    onStopBlocked: vi.fn(),
    onStopTimeout: vi.fn(),
    stopDispatchedBySeam: false,
    ...overrides,
  } as unknown as StopWiring;
}

// ---------------------------------------------------------------------------
// Finding 1 — F2 integration: mock provider drives stopDispatchedBySeam via
// setBeforeTurnEnd, confirming consumeDoneEvent skips dispatchTurnStop while
// finally still records done exactly once.
// ---------------------------------------------------------------------------

describe('F2 (#5736 finding 1): seam-driven stopDispatchedBySeam integration', () => {
  /**
   * Contract: build a mock provider that exposes setBeforeTurnEnd. When the
   * seam is called by the provider loop it sets stopDispatchedBySeam = true on
   * the wiring — exactly what stop-hook-continuation.ts does in production.
   * The test verifies that consumeDoneEvent's try block is bypassed
   * (dispatchTurnStop is not invoked) while the finally block still records
   * done to the ledger and broadcasts it to the stream.
   */

  it('records done exactly once when the provider seam already dispatched Stop', async () => {
    const sessionId = `5736-f2-seam-ledger-${Date.now()}`;

    // Capture the wiring reference after wireStopHook so the seam closure
    // can flip stopDispatchedBySeam = true before turn.completed is emitted.
    let capturedWiring: StopWiring | null = null;

    const provider = createMockProvider({
      sessionId,
      onTurn: () => {
        // Simulate the provider seam firing before turn.completed.
        if (capturedWiring) capturedWiring.stopDispatchedBySeam = true;
      },
    });

    const session = new AgentSession({ model: 'sonnet', provider });
    const wiring = makeStopWiring();
    capturedWiring = wiring;
    session.wireStopHook(wiring);

    const events = await collectEvents(session, 'hello');
    await session.close();

    // The stream must yield exactly one done event.
    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents).toHaveLength(1);

    // The ledger must have exactly one done record — no synthetic duplicate.
    const records = await collectLedger(sessionId);
    const doneRecords = records.filter((r) => r.kind === 'done');
    expect(doneRecords).toHaveLength(1);
    expect(doneRecords[0]!.stopReason).toBe('end_turn');
  });

  it('stream done and ledger done agree on stopReason when seam sets stopDispatchedBySeam', async () => {
    /**
     * Stronger check: collect stream events AND ledger records and verify they
     * carry consistent stopReason values, confirming the finally block used the
     * real turn.completed payload (not a synthetic one) even though the try
     * body was bypassed by seamAlreadyDispatched.
     */
    const sessionId = `5736-f2-seam-payload-${Date.now()}`;
    let capturedWiring: StopWiring | null = null;

    const provider = createMockProvider({
      sessionId,
      onTurn: () => {
        if (capturedWiring) capturedWiring.stopDispatchedBySeam = true;
      },
    });

    const session = new AgentSession({ model: 'sonnet', provider });
    const wiring = makeStopWiring();
    capturedWiring = wiring;
    session.wireStopHook(wiring);

    const events = await collectEvents(session, 'hello');
    await session.close();

    const streamDone = events.find((e) => e.type === 'done') as
      | { type: 'done'; metadata?: { stopReason?: string } }
      | undefined;
    expect(streamDone).toBeDefined();

    const records = await collectLedger(sessionId);
    const ledgerDone = records.find((r) => r.kind === 'done');
    expect(ledgerDone).toBeDefined();

    // Both should reflect the real turn.completed stop reason.
    expect(streamDone!.metadata?.stopReason).toBe('end_turn');
    expect(ledgerDone!.stopReason).toBe('end_turn');
  });

  it('dispatchTurnStop is NOT called when seamAlreadyDispatched is true', async () => {
    /**
     * Verify the try-skip branch: when stopDispatchedBySeam is true the
     * session layer must not call dispatchTurnStop. We confirm this by
     * verifying the Stop hook is NOT invoked for the turn where the seam
     * already dispatched — a second dispatch would call the hook again.
     */
    const sessionId = `5736-f2-seam-no-double-${Date.now()}`;
    let capturedWiring: StopWiring | null = null;
    let stopHookCalls = 0;

    const { createHookRegistry } = await import('../hooks.js');
    const registry = createHookRegistry();
    registry.register('Stop', async () => {
      stopHookCalls++;
      return {};
    });

    const provider = createMockProvider({
      sessionId,
      onTurn: () => {
        // Simulate: seam already dispatched Stop (called the hook once).
        stopHookCalls++;
        if (capturedWiring) capturedWiring.stopDispatchedBySeam = true;
      },
    });

    const session = new AgentSession({ model: 'sonnet', provider, hookRegistry: registry });
    const wiring = makeStopWiring();
    capturedWiring = wiring;
    session.wireStopHook(wiring);

    await collectEvents(session, 'hello');
    await session.close();

    // The seam counted 1; dispatchTurnStop must NOT have fired again (would add 1).
    expect(stopHookCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Finding 2 — F5: debugLog suppression branch exercised when dispatchTurnStop
// throws an AbortError and consumeDoneEvent's finally has already set
// _doneRecordedThisTurn = true.
// ---------------------------------------------------------------------------

describe('F5 (#5736 finding 2): debugLog suppression when real done already recorded', () => {
  /**
   * Contract: the branch at turn-stream-runner.ts:493-501:
   *
   *   } else if (!doneYielded && this._doneRecordedThisTurn) {
   *     debugLog(
   *       'TurnStreamRunner: synthetic done suppressed — real done already recorded by consumeDoneEvent',
   *     );
   *   }
   *
   * To reach it, dispatchTurnStop must throw (so the done event is never
   * yielded, leaving doneYielded = false) while consumeDoneEvent's finally has
   * already set _doneRecordedThisTurn = true. Plain hook errors are swallowed
   * by dispatchStopHook; only AbortError propagates. We inject an AbortError
   * via the mocked dispatchTurnStop controlled by _throwAbortFromDispatch.
   */

  beforeEach(() => {
    _throwAbortFromDispatch = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    _throwAbortFromDispatch = false;
  });

  it('logs the suppression message when dispatchTurnStop throws AbortError and finally already recorded done', async () => {
    const { debugLog } = await import('../../utils/debug.js');
    const debugLogMock = vi.mocked(debugLog);

    _throwAbortFromDispatch = true;

    const sessionId = `5736-f5-suppress-log-${Date.now()}`;
    const provider = createMockProvider({ sessionId });

    const session = new AgentSession({ model: 'sonnet', provider });
    // Wire stop so dispatchTurnStop is not short-circuited by wiring === undefined.
    session.wireStopHook(makeStopWiring());

    try {
      await collectEvents(session, 'hello');
    } catch {
      // AbortError propagates through the stream — ignore for log assertion.
    }
    try {
      await session.close();
    } catch {
      // ignore
    }

    // The suppression branch must have logged the specific message.
    const suppressionCalls = debugLogMock.mock.calls.filter(
      (args) =>
        typeof args[0] === 'string' &&
        args[0].includes('synthetic done suppressed'),
    );
    expect(suppressionCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('does NOT call recordSyntheticDone when suppression branch fires (ledger has exactly one done)', async () => {
    /**
     * Complementary to the log assertion: when the suppression branch fires,
     * the ledger must contain exactly one done (the real one from
     * consumeDoneEvent's finally) — NOT a second synthetic done.
     */
    _throwAbortFromDispatch = true;

    const sessionId = `5736-f5-no-double-done-${Date.now()}`;
    const provider = createMockProvider({ sessionId });

    const session = new AgentSession({ model: 'sonnet', provider });
    session.wireStopHook(makeStopWiring());

    try {
      await collectEvents(session, 'hello');
    } catch {
      // ignore propagated AbortError.
    }
    try {
      await session.close();
    } catch {
      // ignore
    }

    const records = await collectLedger(sessionId);
    const doneRecords = records.filter((r) => r.kind === 'done');
    // consumeDoneEvent's finally wrote the real done; no synthetic second done.
    expect(doneRecords).toHaveLength(1);
  });

  it('suppression branch does not fire on a clean turn (no dispatchTurnStop throw)', async () => {
    /**
     * Control: on a clean turn the suppression message must NOT be logged,
     * confirming the branch is not hit spuriously.
     */
    const { debugLog } = await import('../../utils/debug.js');
    const debugLogMock = vi.mocked(debugLog);

    // _throwAbortFromDispatch stays false — normal path.
    const sessionId = `5736-f5-clean-${Date.now()}`;
    const provider = createMockProvider({ sessionId });
    const session = new AgentSession({ model: 'sonnet', provider });
    session.wireStopHook(makeStopWiring());

    await collectEvents(session, 'hello');
    await session.close();

    const suppressionCalls = debugLogMock.mock.calls.filter(
      (args) =>
        typeof args[0] === 'string' &&
        args[0].includes('synthetic done suppressed'),
    );
    expect(suppressionCalls).toHaveLength(0);
  });
});
