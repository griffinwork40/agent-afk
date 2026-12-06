/**
 * Cooldown-gated advisory closures for the interactive REPL.
 *
 * Generalizes {@link createVersionNotice} (`version-notice.ts`): each factory
 * call returns a per-REPL `() => string | undefined` closure that runs its
 * `check` at most once per `intervalMs` within this process, and at most once
 * per `intervalMs` ACROSS processes via a tiny JSON cache file
 * (`<cache>/advisory-<id>.json`, shape `{ checkedAt, data }`). The cache
 * records when the advisory was last SHOWN, so a notice surfaced in the
 * startup banner is not repeated by the between-turn drain or by the next
 * session until its cooldown lapses.
 *
 * Contract:
 *   - Synchronous only. The between-turn drain (`drainLoopNotifications`) is
 *     `void`, so cache reads use `readFileSync` and the write is the sync
 *     `atomicWriteFile`.
 *   - Never throws. Any error (corrupt cache, unreadable source, failing
 *     check) suppresses this one advisory and leaves every other one intact.
 *
 * @module cli/commands/interactive/turn-notice
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAfkCacheDir } from '../../../paths.js';
import { atomicWriteFile } from '../../../utils/atomic-write.js';

/** On-disk shape of one advisory's cache file. */
export interface TurnNoticeCache {
  /** Epoch ms when the advisory was last shown. */
  checkedAt: number;
  /** Advisory-specific payload (currently the shown message). */
  data: unknown;
}

/** Injectable seams for tests. */
export interface TurnNoticeOpts {
  now?: () => number;
  /** Directory holding the per-advisory cache files. Default: `getAfkCacheDir()`. */
  cacheDir?: string;
}

/** Absolute path of the cache file for advisory `id`. */
export function turnNoticeCachePath(id: string, cacheDir: string = getAfkCacheDir()): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`Invalid advisory id: ${JSON.stringify(id)}`);
  return join(cacheDir, `advisory-${id}.json`);
}

/** Read an advisory cache file. Missing or malformed files return `undefined`. */
export function readTurnNoticeCache(path: string): TurnNoticeCache | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return undefined;
    const checkedAt = (raw as { checkedAt?: unknown }).checkedAt;
    if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt)) return undefined;
    return { checkedAt, data: (raw as { data?: unknown }).data };
  } catch {
    return undefined;
  }
}

/**
 * Build a cooldown-gated advisory closure.
 *
 * @param id         Stable advisory id; names the cache file.
 * @param check      Returns the advisory text, or `null` when there is nothing to say.
 * @param intervalMs Minimum gap between evaluations (in-process) and between
 *                   displays (cross-process, via the cache file).
 */
export function createTurnNotice(
  id: string,
  check: () => string | null,
  intervalMs: number,
  opts: TurnNoticeOpts = {},
): () => string | undefined {
  const now = opts.now ?? Date.now;
  let lastCheck: number | undefined;
  return () => {
    try {
      const time = now();
      if (lastCheck !== undefined && time - lastCheck < intervalMs) return undefined;
      lastCheck = time;
      const cachePath = turnNoticeCachePath(id, opts.cacheDir);
      const cached = readTurnNoticeCache(cachePath);
      if (cached !== undefined && time - cached.checkedAt < intervalMs) return undefined;
      const message = check();
      if (!message) return undefined;
      const entry: TurnNoticeCache = { checkedAt: time, data: { message } };
      // Best-effort: an unwritable cache still shows the notice; the
      // in-process `lastCheck` gate keeps it from repeating this session.
      try { atomicWriteFile(cachePath, JSON.stringify(entry), { mode: 0o644 }); } catch { /* ignore */ }
      return message;
    } catch {
      return undefined;
    }
  };
}
