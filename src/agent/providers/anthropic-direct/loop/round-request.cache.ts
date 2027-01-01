/**
 * Cache-TTL resolution for one anthropic-direct round.
 *
 * Extracted from `round-request.ts` to keep that module under the 350-code-line
 * ceiling (#6062). Imported only by `round-request.ts`; do not import directly
 * from other modules — the public surface lives in `round-request.ts`.
 *
 * @module agent/providers/anthropic-direct/loop/round-request.cache
 */

import { getEffectiveMessagesTtl } from '../cache-policy.js';
import { emitSessionPhase } from '../../../trace/emit.js';
import type { RunTurnInput } from '../types.js';

/**
 * Choose the messages-breakpoint TTL for this round, emit a trace event when a
 * gap-triggered upgrade actually fires, and return the TTL to use.
 *
 * Contract:
 *  - `isForkedChild` — true when `subagentId` is set on the turn input.
 *  - `lastRequestStartedAt` — epoch-ms of the previous round's recorded start
 *    time; undefined on the first round.
 *  - `cacheEnabled` — result of `isCacheEnabled({ baseUrl })` for this turn.
 *    The event must only fire when the request will actually carry the upgraded
 *    TTL breakpoint; when caching is off no breakpoint is stamped, so no event
 *    is emitted.
 *
 * History note — retry-ttfb and lastRequestStartedAt (#6062 item 1):
 * A `retry-ttfb` exit in `openRound` returns WITHOUT setting `handedOff = true`,
 * so the `finally` block skips `turn.lastRequestStartedAt = requestStartedAt`.
 * That is intentional: we cannot tell whether a request that timed out before
 * its first byte committed a cache write — the server may have processed it
 * before the connection dropped. The gap clock is therefore left anchored at the
 * last request KNOWN to have succeeded, so the next attempt measures a gap from
 * the last confirmed write. The worst-case outcome is an unnecessary 1h write
 * (cost only); the alternative — resetting the clock — would shorten the gap and
 * suppress a legitimate TTL upgrade when the cache entry has genuinely expired.
 *
 * Observability (#6062 item 3):
 * Emits a fire-and-forget `cache_ttl_upgrade` session_phase event when the
 * gap-triggered upgrade actually fires (TTL changes vs. the no-gap baseline)
 * AND caching is enabled for this request. The event exists to measure the
 * upgrade's effect, so it must fire only when the request really carries the
 * upgraded TTL. Never throws — `emitSessionPhase` is void / fire-and-forget.
 */
export function resolveRoundCacheTtl(
  isForkedChild: boolean,
  lastRequestStartedAt: number | undefined,
  traceWriter: RunTurnInput['traceWriter'],
  resolvedModel: string,
  cacheEnabled: boolean,
): '5m' | '1h' {
  const ttl = getEffectiveMessagesTtl(isForkedChild, lastRequestStartedAt);
  // Emit fire-and-forget only when the gap-triggered upgrade actually changed
  // the TTL (forked child, no operator override, gap ≥ threshold) AND the
  // request will carry cache breakpoints. Comparing against the no-gap baseline
  // detects the upgrade without coupling to LONG_INTER_ROUND_THRESHOLD_MS here.
  // Never throws — emitSessionPhase is void.
  if (cacheEnabled && lastRequestStartedAt !== undefined) {
    const baseTtl = getEffectiveMessagesTtl(isForkedChild, undefined);
    if (ttl !== baseTtl) {
      void emitSessionPhase(traceWriter, {
        phase: 'cache_ttl_upgrade',
        resolvedModel,
        metadata: {
          gapMs: Date.now() - lastRequestStartedAt,
          resolvedTtl: ttl,
        },
      });
    }
  }
  return ttl;
}
