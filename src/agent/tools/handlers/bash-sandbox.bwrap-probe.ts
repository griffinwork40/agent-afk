/**
 * Locate bubblewrap on Linux and tell "not installed" apart from "installed but
 * not working".
 *
 * // Contract: `absent` requires that no candidate path exists. A binary that is
 * // present but fails its version check (no execute permission, crash, timeout)
 * // is `broken`, and the caller must refuse the spawn. Only `absent` may lead to
 * // an unconfined command, so an unreadable or unexpected state counts as
 * // present. The check is on the file, not on the exec error: exec also reports
 * // ENOENT for a deleted cwd or a missing loader.
 * // A cached `absent` holds only while no candidate path exists, so bubblewrap
 * // installed while afk runs is used from the next command on.
 *
 * @module agent/tools/handlers/bash-sandbox.bwrap-probe
 */

import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import * as path from 'node:path';

export type BwrapProbe =
  | { readonly status: 'ready'; readonly path: string }
  | { readonly status: 'absent' }
  | { readonly status: 'broken'; readonly path: string };

// Never resolve through PATH: the workspace may control its entries.
const CANDIDATES = [['usr', 'bin'], ['usr', 'local', 'bin'], ['usr', 'sbin']]
  .map((directory) => path.posix.join('/', ...directory, 'bwrap'));

/**
 * Cached `ready` / `absent`. `absent` is rechecked on disk at every probe;
 * `broken` is re-probed, since it may be transient.
 */
let cached: BwrapProbe | undefined;
let existsOverride: ((candidate: string) => boolean) | undefined;

/** @internal Exposed for testing only. Resets the bwrap availability cache. */
export function _resetBwrapCacheForTests(): void {
  cached = undefined;
  existsOverride = undefined;
}

/** @internal Exposed for testing only. Forces bwrap-unavailable without exec. */
export function _forceBwrapUnavailableForTests(): void {
  cached = { status: 'absent' };
  existsOverride = () => false;
}

/** @internal Exposed for testing only. Replaces the on-disk existence check. */
export function _setBwrapExistsForTests(exists: (candidate: string) => boolean): void {
  existsOverride = exists;
}

function candidateExists(candidate: string): boolean {
  if (existsOverride !== undefined) return existsOverride(candidate);
  try {
    lstatSync(candidate);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

export function probeBwrap(): BwrapProbe {
  // Up to three lstat calls per command while absent; nothing is executed.
  if (cached?.status === 'absent' && CANDIDATES.some(candidateExists)) cached = undefined;
  if (cached !== undefined) return cached;
  let broken: string | undefined;
  for (const candidate of CANDIDATES) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 3_000 });
      cached = { status: 'ready', path: candidate };
      return cached;
    } catch {
      // Try the remaining trusted locations; never fall back to PATH.
      if (broken === undefined && candidateExists(candidate)) broken = candidate;
    }
  }
  if (broken !== undefined) return { status: 'broken', path: broken };
  cached = { status: 'absent' };
  return cached;
}

/** True when a probe already established that bwrap is not installed. */
export function isBwrapKnownAbsent(): boolean {
  return cached?.status === 'absent';
}
