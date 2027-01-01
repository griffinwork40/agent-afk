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
 *  - `lastRequestStartedAt` — epoch-ms of the previous successful cache write;
 *    undefined on the first round.
 *
 * History note — retry-ttfb and lastRequestStartedAt (#6062 item 1):
 * A `retry-ttfb` exit in `openRound` returns WITHOUT setting `handedOff = true`,
 * so the `finally` block skips `turn.lastRequestStartedAt = requestStartedAt`.
 * That is intentional: a request that timed out before its first byte never
 * committed a cache write — the gap clock MUST NOT be reset. Resetting it would
 * shorten the gap seen by the next attempt and suppress a legitimate TTL upgrade
 * that the real cache state (anchored at the PREVIOUS successful write) warrants.
 *
 * Observability (#6062 item 3):
 * Emits a fire-and-forget `cache_ttl_upgrade` session_phase event when the
 * gap-triggered upgrade actually fires (TTL changes vs. the no-gap baseline).
 * Never throws — `emitSessionPhase` is void / fire-and-forget.
 */
export function resolveRoundCacheTtl(
  isForkedChild: boolean,
  lastRequestStartedAt: number | undefined,
  traceWriter: RunTurnInput['traceWriter'],
  resolvedModel: string,
): '5m' | '1h' {
  const ttl = getEffectiveMessagesTtl(isForkedChild, lastRequestStartedAt);
  // Emit fire-and-forget only when the gap-triggered upgrade actually changed
  // the TTL (forked child, no operator override, gap ≥ threshold). Comparing
  // against the no-gap baseline detects the upgrade without coupling to
  // LONG_INTER_ROUND_THRESHOLD_MS here. Never throws — emitSessionPhase is void.
  const baseTtl = getEffectiveMessagesTtl(isForkedChild, undefined);
  if (ttl !== baseTtl && lastRequestStartedAt !== undefined) {
    void emitSessionPhase(traceWriter, {
      phase: 'cache_ttl_upgrade',
      resolvedModel,
      metadata: {
        gapMs: Date.now() - lastRequestStartedAt,
        resolvedTtl: ttl,
      },
    });
  }
  return ttl;
}
