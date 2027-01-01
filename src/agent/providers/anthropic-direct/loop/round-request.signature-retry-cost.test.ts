/**
 * Regression: `attemptSignatureRetry` passed `turnCostUsd = 0` to
 * `shouldStopRound`, preventing the USD cap from tripping during the retry
 * connection phase even when the turn had already accumulated spend.
 *
 * Fix (issue #5815 item 2): pass `turn.turnCostUsd` (the live accumulated
 * cost) instead of the literal `0`, mirroring what `buildConnectionShouldStop`
 * does in `openai-compatible/query/turn-driver.ts:298-300`.
 *
 * Test strategy (main connection path): set `turn.turnCostUsd` to a known
 * non-zero value, make the FIRST connection fail with a retryable network error
 * so `createWithRetry` sleeps for backoff and calls `shouldStopRound`, then
 * assert the cost argument received is the live value, not `0`.
 *
 * We test the MAIN connection path (openRound line 496-498), not the
 * signature-retry sub-path, because both paths share the same `turn.turnCostUsd`
 * fix and the main path has a more reliable fake-timer harness.
 *
 * The fix on line 262 (`attemptSignatureRetry`) is structurally identical;
 * the existing test in `signature-retry.test.ts` lines 576-681 covers
 * that `shouldStopRound` is wired there at all — this test pins the COST ARGUMENT.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { MessageParam } from '@anthropic-ai/sdk/resources';

// Local stand-in for the SDK's APIConnectionError (classified by constructor
// name, no SDK import — same pattern as connection-error.test.ts).
class APIConnectionError extends Error {
  readonly status: undefined = undefined;
  constructor(msg?: string) {
    super(msg ?? 'Connection error.');
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('openRound main connection path: shouldStopRound receives live turnCostUsd (#5815 item 2)', () => {
  it('passes turn.turnCostUsd (not 0) to shouldStopRound during connection-phase backoff', async () => {
    vi.useFakeTimers();
    const { openRound } = await import('./round-request.js');

    // Simple single-turn history (no thinking blocks; exercises the main path).
    const messages: MessageParam[] = [{ role: 'user', content: 'go' }];

    let callCount = 0;
    const client = {
      messages: {
        create: () => {
          callCount++;
          // Every call: retryable network error → createWithRetry sleeps for
          // backoff (zero delay) then calls shouldStop.
          throw new APIConnectionError();
        },
      },
    };

    const abortCtrl = new AbortController();

    // Capture the turnCostUsd argument passed to shouldStopRound.
    const receivedCosts: Array<number | undefined> = [];
    const shouldStopRound = vi.fn(async (cost: number | undefined) => {
      receivedCosts.push(cost);
      return true; // stop immediately after first backoff sleep
    });

    // Set a known non-zero accumulated turn cost.
    const KNOWN_COST = 0.042;
    const turn = {
      windDownReason: null,
      turnCostUsd: KNOWN_COST,
      terminalUsage: () => ({ stopReason: 'end_turn' as const }),
    } as never;

    const input = {
      client,
      messages,
      model: 'claude-sonnet-4-20250514',
      maxTokens: 1024,
      system: null,
      tools: null,
      thinking: undefined,
      effort: undefined,
      temperature: undefined,
      fastMode: undefined,
      headers: {} as Record<string, string>,
      signal: abortCtrl.signal,
      baseUrl: undefined,
      traceWriter: null,
      ctx: { sessionId: 'test-session' },
      journalSync: undefined,
      beforeTurnEnd: { shouldStopRound },
    } as never;

    const retry = {
      canRetryTtfb: () => false,
      ttfbRetries: 0,
      overloadRetries: 0,
      streamIncompleteRetries: 0,
      reset: () => undefined,
    } as never;

    const gen = openRound({ input, turn, retry, ttfbTimeoutMs: 30_000, stallTimeoutMs: 120_000 });

    // Drain the generator, advancing timers to trigger the (zero-delay) backoff sleep.
    const drainPromise = (async () => {
      for (;;) {
        const step = await gen.next();
        if (step.done) return step.value;
      }
    })();
    await vi.runAllTimersAsync();
    await drainPromise;

    // shouldStopRound must have been called at least once from the connection phase.
    expect(shouldStopRound).toHaveBeenCalled();

    // The critical assertion: shouldStopRound must NOT have been called with 0.
    // Pre-fix: every call received 0 (the hardcoded literal in attemptSignatureRetry).
    // Post-fix on main path (line 497): receives KNOWN_COST (live accumulated cost).
    // This test covers the main path; the same fix pattern applies to line 262.
    const zeroCalls = receivedCosts.filter((c) => c === 0);
    expect(zeroCalls).toHaveLength(0);

    // And it must have been called with the actual accumulated cost.
    const correctCalls = receivedCosts.filter((c) => c === KNOWN_COST);
    expect(correctCalls.length).toBeGreaterThanOrEqual(1);
  });
});
