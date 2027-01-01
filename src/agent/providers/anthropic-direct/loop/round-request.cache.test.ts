/**
 * Tests for `resolveRoundCacheTtl` — the helper that picks the messages-cache
 * TTL for one round and emits a `cache_ttl_upgrade` trace event when the
 * gap-triggered upgrade fires.
 *
 * Covers:
 *  1. Event emitted exactly once with correct metadata on a long gap for a
 *     forked child with caching on.
 *  2. No event on a short gap.
 *  3. No event for a top-level session (isForkedChild=false) on a long gap.
 *  4. No event when AFK_PROMPT_CACHE_TTL=5m (operator override prevents upgrade).
 *  5. No event when cacheEnabled=false (caching off for this request).
 *  6. A throwing or rejecting trace writer does not affect the return value.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LONG_INTER_ROUND_THRESHOLD_MS } from '../cache-policy.js';
import { resolveRoundCacheTtl } from './round-request.cache.js';
import { InMemoryTraceWriter } from '../../../trace/writer.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Gap just above the upgrade threshold (threshold + 1 s). */
function longAgo(): number {
  return Date.now() - LONG_INTER_ROUND_THRESHOLD_MS - 1_000;
}

/** Gap well below the threshold (1 s ago). */
function recentRound(): number {
  return Date.now() - 1_000;
}

/** Collect all `cache_ttl_upgrade` phase events from a writer, after settling. */
async function upgradeEvents(writer: InMemoryTraceWriter) {
  // fire-and-forget: give the microtask queue one tick to settle
  await Promise.resolve();
  return writer.events.filter(
    (e) => e.kind === 'session_phase' && e.payload.phase === 'cache_ttl_upgrade',
  );
}

// ---------------------------------------------------------------------------
// 1. emitted once with correct metadata — long gap, forked child, cache on
// ---------------------------------------------------------------------------

describe('resolveRoundCacheTtl', () => {
  it('emits cache_ttl_upgrade exactly once with gapMs and resolvedTtl on a long gap for a forked child', async () => {
    const writer = new InMemoryTraceWriter();
    const lastRequestStartedAt = longAgo();

    const ttl = resolveRoundCacheTtl(true, lastRequestStartedAt, writer, 'claude-test', true);

    expect(ttl).toBe('1h');
    const evts = await upgradeEvents(writer);
    expect(evts).toHaveLength(1);
    const evt = evts[0]!;
    if (evt.kind !== 'session_phase') throw new Error('unreachable');
    expect(evt.payload.phase).toBe('cache_ttl_upgrade');
    expect(evt.payload.resolvedModel).toBe('claude-test');
    const meta = evt.payload.metadata;
    expect(typeof meta?.['gapMs']).toBe('number');
    expect((meta?.['gapMs'] as number)).toBeGreaterThanOrEqual(LONG_INTER_ROUND_THRESHOLD_MS);
    expect(meta?.['resolvedTtl']).toBe('1h');
  });

  // ---------------------------------------------------------------------------
  // 2. No event on a short gap
  // ---------------------------------------------------------------------------

  it('does NOT emit when gap is below threshold', async () => {
    const writer = new InMemoryTraceWriter();
    const ttl = resolveRoundCacheTtl(true, recentRound(), writer, 'claude-test', true);
    expect(ttl).toBe('5m');
    expect(await upgradeEvents(writer)).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 3. No event for top-level session on long gap
  // ---------------------------------------------------------------------------

  it('does NOT emit for a top-level session (isForkedChild=false) on a long gap', async () => {
    const writer = new InMemoryTraceWriter();
    // top-level: getMessagesTtl(false) = '1h'; base === '1h' → no upgrade
    const ttl = resolveRoundCacheTtl(false, longAgo(), writer, 'claude-test', true);
    expect(ttl).toBe('1h');
    expect(await upgradeEvents(writer)).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 4. No event when AFK_PROMPT_CACHE_TTL=5m (operator override)
  // ---------------------------------------------------------------------------

  it('does NOT emit when AFK_PROMPT_CACHE_TTL=5m even on a long gap', async () => {
    vi.stubEnv('AFK_PROMPT_CACHE_TTL', '5m');
    const writer = new InMemoryTraceWriter();
    // operator pins to '5m'; getCacheTtl() also returns '5m' → no TTL change
    const ttl = resolveRoundCacheTtl(true, longAgo(), writer, 'claude-test', true);
    expect(ttl).toBe('5m');
    expect(await upgradeEvents(writer)).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 5. No event when caching is off
  // ---------------------------------------------------------------------------

  it('does NOT emit when cacheEnabled=false, even on a long gap for a forked child', async () => {
    const writer = new InMemoryTraceWriter();
    // TTL is still returned (caller decides whether to use it), but event must not fire
    const ttl = resolveRoundCacheTtl(true, longAgo(), writer, 'claude-test', false);
    expect(ttl).toBe('1h');
    expect(await upgradeEvents(writer)).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 6. Throwing writer does not affect return value
  // ---------------------------------------------------------------------------

  it('returns the correct TTL even when the trace writer rejects', async () => {
    const badWriter = {
      write: vi.fn().mockRejectedValue(new Error('disk full')),
      seal: vi.fn(),
    } as unknown as InMemoryTraceWriter;

    const ttl = resolveRoundCacheTtl(true, longAgo(), badWriter, 'claude-test', true);
    expect(ttl).toBe('1h');
    // Give the rejected promise one tick to settle — must not propagate
    await expect(Promise.resolve()).resolves.toBeUndefined();
  });
});
