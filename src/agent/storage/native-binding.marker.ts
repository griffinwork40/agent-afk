/**
 * Per-process "which better-sqlite3 binding did I load" markers.
 *
 * Contract: a process that resolved the cached Windows binding (see
 * `native-binding.ts`) writes `<afkHome>/native/procs/<pid>.json` and removes
 * it on exit. `afk update`'s Windows guard reads these to learn that a live
 * session/daemon/bot will not hold `node_modules` open, so it need not block.
 * A process with no marker (older AFK versions, default-binding fallback, or
 * unknown state) is still treated as a blocker. Everything here is
 * best-effort: marker failures only make the guard more conservative.
 *
 * @module agent/storage/native-binding.marker
 */

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getNativeProcessMarkerDir } from '../../paths.native.js';

/** Marker schema written for a process using the cached binding. */
export interface NativeBindingMarker {
  pid: number;
  binding: 'cached';
  path: string;
}

function markerPath(pid: number, dir: string): string {
  return join(dir, `${pid}.json`);
}

/** Record that this process loads better-sqlite3 from `cachedPath`. Never throws. */
export function writeNativeBindingMarker(
  cachedPath: string,
  pid: number = process.pid,
  dir: string = getNativeProcessMarkerDir(),
): void {
  try {
    mkdirSync(dir, { recursive: true });
    const marker: NativeBindingMarker = { pid, binding: 'cached', path: cachedPath };
    writeFileSync(markerPath(pid, dir), JSON.stringify(marker), { encoding: 'utf8', mode: 0o644 });
    // Ordered-operation constraint: remove on exit so a recycled PID never
    // inherits this process's "safe to update" claim.
    process.once('exit', () => removeNativeBindingMarker(pid, dir));
  } catch {
    // Best-effort: without a marker the update guard simply stays conservative.
  }
}

/** Remove a process marker. Never throws. */
export function removeNativeBindingMarker(pid: number = process.pid, dir: string = getNativeProcessMarkerDir()): void {
  try {
    unlinkSync(markerPath(pid, dir));
  } catch {
    // Already gone or unreadable — nothing to do.
  }
}

/** True only when `pid` has a well-formed marker declaring the cached binding. */
export function usesCachedNativeBinding(pid: number, dir: string = getNativeProcessMarkerDir()): boolean {
  try {
    const parsed = JSON.parse(readFileSync(markerPath(pid, dir), 'utf8')) as Partial<NativeBindingMarker>;
    return parsed.pid === pid && parsed.binding === 'cached' && typeof parsed.path === 'string';
  } catch {
    return false;
  }
}
