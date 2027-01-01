/**
 * Outermost retry tier: exponential-backoff replay after transient network errors.
 *
 * Wraps the entire existing tier stack (overload-pause → usage-limit → auth).
 * On a network-class error it emits a `paused` event with `reason: 'network'`,
 * sleeps with exponential backoff, then replays the turn. The park is capped at
 * {@link NETWORK_RETRY_MAX_WAIT_MS} (5 min) and {@link NETWORK_RETRY_MAX_ATTEMPTS}
 * attempts; once either limit is reached the original error surfaces.
 *
 * Network-class detection delegates to {@link isTierNetworkError}: the
 * message test from `src/utils/error-classifiers.ts` (ECONNREFUSED,
 * ETIMEDOUT, ENOTFOUND and similar) plus the SDK's typed connection errors,
 * including `APIConnectionTimeoutError` ("Request to … timed out"), which the
 * message test alone misses.
 *
 * Each pause sequence gets its own budget. Once a replay shows model progress
 * (see {@link isModelProgressEvent}) the sequence is closed out, so a later
 * blip in the same long turn starts a fresh budget and a fresh `paused` card
 * instead of inheriting a clock that started minutes earlier.
 *
 * @module agent/providers/anthropic-direct/query/network-retry-tier
 */

import type { ProviderEvent } from '../../../provider.js';
import { isModelProgressEvent, isTierNetworkError } from './network-retry-tier.classify.js';
import { sleepWithAbort } from '../../shared/sleep-with-abort.js';
import { emitSessionPhase } from '../../../trace/emit.js';
import type { RunTurnInput } from '../types.js';
import type { RetryTierContext, TierGenerator } from './retry-context.js';
import {
  NETWORK_RETRY_BASE_DELAY_MS,
  NETWORK_RETRY_MAX_ATTEMPTS,
  NETWORK_RETRY_MAX_DELAY_MS,
  NETWORK_RETRY_MAX_WAIT_MS,
} from './retry-constants.js';

/**
 * Compute the next backoff delay given the attempt number (1-based).
 * Doubles from the base each attempt, capped at the per-attempt max, and
 * further clamped to the remaining budget so the tier never oversleeps.
 */
function nextBackoffMs(attempt: number, remainingMs: number): number {
  const raw = NETWORK_RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
  const capped = Math.min(raw, NETWORK_RETRY_MAX_DELAY_MS);
  return Math.min(capped, Math.max(0, remainingMs));
}

/** Record that a pause sequence ended because the network came back. */
function emitRecovered(runInput: RunTurnInput, pauseStartedAt: number, attempts: number): void {
  void emitSessionPhase(runInput.traceWriter, {
    phase: 'network_retry_pause',
    durationMs: Date.now() - pauseStartedAt,
    metadata: { source: 'network-retry-tier', outcome: 'recovered', attempts },
  });
}

/**
 * Outermost tier: catch transient network errors and replay with exponential
 * backoff, emitting `paused` / `resumed` events so the REPL can render a
 * "waiting for connectivity" card matching the usage-limit pause UX.
 *
 * Invariant: this tier keys on `event.type === 'error'` where
 * `isTierNetworkError(event.error)` is true. It does NOT intercept overload or
 * usage-limit errors — those are handled by the inner tiers. Because this is
 * the outermost wrapper it sees every error that escapes the inner stack.
 *
 * Exit paths:
 *   1. No network error — all events forwarded unchanged.
 *   2. Network error + retries remaining + time remaining → pause, sleep, replay.
 *   3. Network error + budget exhausted (attempts or time) → surface original error.
 *   4. `isClosed()` or `signal.aborted` during sleep → clean exit (no resumed).
 *
 * @param next - the next tier in the composition (overload-pause).
 */
export async function* turnWithNetworkRetry(
  ctx: RetryTierContext,
  runInput: RunTurnInput,
  isClosed: () => boolean,
  next: TierGenerator,
): AsyncGenerator<ProviderEvent, void, void> {
  let attempt = 0;
  let pauseStartedAt: number | null = null;
  let pauseEmitted = false;
  let pendingError: ProviderEvent | null = null;

  for (;;) {
    pendingError = null;

    for await (const event of next(ctx, runInput, isClosed)) {
      if (event.type === 'error' && isTierNetworkError(event.error)) {
        pendingError = event;
        break;
      }
      // First model output after a pause: the network is back. Close the
      // sequence so a later blip in this turn gets its own full budget.
      if (pauseStartedAt !== null && isModelProgressEvent(event)) {
        if (pauseEmitted) emitRecovered(runInput, pauseStartedAt, attempt);
        attempt = 0;
        pauseStartedAt = null;
        pauseEmitted = false;
      }
      yield event;
    }

    // No network error — clean completion or non-network error forwarded above.
    if (!pendingError) {
      if (pauseEmitted && pauseStartedAt !== null) emitRecovered(runInput, pauseStartedAt, attempt);
      return;
    }

    attempt += 1;
    pauseStartedAt ??= Date.now();
    const elapsed = Date.now() - pauseStartedAt;
    const remaining = NETWORK_RETRY_MAX_WAIT_MS - elapsed;

    // Budget exhausted: surface the original error.
    if (attempt > NETWORK_RETRY_MAX_ATTEMPTS || remaining <= 0) {
      if (pauseEmitted) {
        void emitSessionPhase(runInput.traceWriter, {
          phase: 'network_retry_pause',
          durationMs: Date.now() - pauseStartedAt,
          metadata: { source: 'network-retry-tier', outcome: 'exhausted', attempts: attempt },
        });
      }
      yield pendingError;
      return;
    }

    // Abort / close fast-path: surface the error so the session seals cleanly.
    if (isClosed() || runInput.signal.aborted) {
      yield pendingError;
      return;
    }

    // Emit paused on the FIRST network error (and only once per retry sequence).
    if (!pauseEmitted) {
      const waitDeadline = new Date(pauseStartedAt + NETWORK_RETRY_MAX_WAIT_MS);
      yield {
        type: 'paused',
        reason: 'network',
        autoResume: true,
        waitDeadline,
        attempt,
      };
      void emitSessionPhase(runInput.traceWriter, {
        phase: 'network_retry_pause',
        metadata: {
          source: 'network-retry-tier',
          attempt,
          maxAttempts: NETWORK_RETRY_MAX_ATTEMPTS,
          maxWaitMs: NETWORK_RETRY_MAX_WAIT_MS,
        },
      });
      pauseEmitted = true;
    }

    const sleepMs = nextBackoffMs(attempt, remaining);
    await sleepWithAbort(sleepMs, runInput.signal);

    // Re-check after the sleep.
    if (isClosed()) { yield pendingError; return; }
    // abort = caller already knows the error; swallow it so the session doesn't
    // double-surface. close = session needs the error to seal cleanly (above).
    if (runInput.signal.aborted) return;

    // Rotate headers before replaying (fresh request-id, same client).
    runInput.headers = ctx.rotateHeaders(runInput);
    yield { type: 'stream.retry', sessionId: runInput.ctx.sessionId };

    // Emit resumed before the replay so the REPL can reset its accumulators.
    yield { type: 'resumed', hotSwapped: false };
  }
}
