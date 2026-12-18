/**
 * Duplicate-detection keys for patch_apply (#5694).
 *
 * Contract: `patchDedupKey` is used ONLY to detect two patch entries that
 * name the same file. It must never be used as a write target, a map key for
 * file contents, or a path-policy input — those keep the case-preserving
 * `realpathSafe` result so new files are created with the exact name asked for.
 *
 * @module agent/tools/handlers/patch-dedup-key
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

/** Walk up from `p` to the closest path that exists on disk (or undefined). */
function nearestExistingAncestor(p: string): string | undefined {
  let current = p;
  for (;;) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Platform default when the filesystem cannot be probed directly. */
function platformDefaultCaseInsensitive(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32';
}

/**
 * Probe whether the filesystem holding `p` folds letter case: stat a
 * case-flipped spelling of the nearest existing ancestor and compare inodes.
 * Falls back to the platform default when no ancestor has a cased letter.
 */
export function isCaseInsensitiveFsAt(p: string): boolean {
  const anchor = nearestExistingAncestor(p);
  if (anchor === undefined) return platformDefaultCaseInsensitive();
  const upper = anchor.toUpperCase();
  const variant = upper !== anchor ? upper : anchor.toLowerCase();
  if (variant === anchor) return platformDefaultCaseInsensitive();
  try {
    const a = statSync(anchor);
    const b = statSync(variant);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false; // variant spelling does not exist → case-sensitive
  }
}

/**
 * Key used to detect duplicate patch destinations. Case-folded only on a
 * case-insensitive filesystem, where `Foo.ts` and `foo.ts` are the same file.
 */
export function patchDedupKey(resolvedPath: string): string {
  return isCaseInsensitiveFsAt(resolvedPath) ? resolvedPath.toLowerCase() : resolvedPath;
}
