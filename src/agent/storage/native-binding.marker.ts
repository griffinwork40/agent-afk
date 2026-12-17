/**
 * Per-process "which better-sqlite3 binding did I load" markers.
 *
 * Contract: a process that resolved the cached Windows binding (see
 * `native-binding.ts`) writes `<nativeCacheDir>/procs/<pid>.json` and removes
 * it on exit. `afk update`'s Windows guard reads these to learn that a live
 * session/daemon/bot will not hold `node_modules` open, so it need not block.
 *
 * Invariant: a marker is trusted only for the SAME process instance. It
 * records `pidStartedAt` (this process's start epoch from
 * `ownProcessStartedAt()`), and {@link usesCachedNativeBinding} requires the
 * caller to supply the start time the OS reports for the live PID today
 * (`probeWindowsStartTimes`), within {@link MARKER_START_TOLERANCE_MS}. A
 * hard-killed process never runs its exit hook, so its marker can outlive
 * it; when the OS recycles that PID for another AFK process, the start times
 * differ and the new process stays a blocker. A missing stamp on either side
 * (probe failed, marker from an older schema) also means "blocker". Markers for dead PIDs are pruned best-effort whenever
 * a marker is written. Everything here only ever makes the guard MORE
 * conservative on failure.
 *
 * @module agent/storage/native-binding.marker
 */

import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getNativeProcessMarkerDir } from '../../paths.native.js';
import { isProcessAlive } from '../process-liveness.js';
import { ownProcessStartedAt } from '../process-liveness.start-time.js';

/** Marker schema written for a process using the cached binding. */
export interface NativeBindingMarker {
  pid: number;
  /** Start epoch ms of the process owning `pid` (`ownProcessStartedAt()`). */
  pidStartedAt: number;
  binding: 'cached';
  path: string;
}

/**
 * Allowed skew between the marker's `pidStartedAt` (derived from
 * `Date.now() - process.uptime()` at module load) and the OS creation time of
 * the same process: Node's own startup sits between the two. A recycled PID
 * is virtually always minutes to hours off. Mirrors presence.liveness.ts.
 */
export const MARKER_START_TOLERANCE_MS = 5_000;

const MARKER_RE = /^(\d+)\.json$/;

function markerPath(pid: number, dir: string): string {
  return join(dir, `${pid}.json`);
}

/**
 * Best-effort removal of markers whose PID is no longer running. A live PID's
 * marker is kept even if stale: the start-stamp check rejects it. Never throws.
 */
export function pruneDeadNativeBindingMarkers(
  dir: string = getNativeProcessMarkerDir(),
  isAlive: (pid: number) => boolean = isProcessAlive,
): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const pid = Number(MARKER_RE.exec(entry)?.[1] ?? NaN);
    if (!Number.isSafeInteger(pid) || pid <= 0 || isAlive(pid)) continue;
    try { unlinkSync(join(dir, entry)); } catch { /* raced or locked — skip */ }
  }
}

/** Record that this process loads better-sqlite3 from `cachedPath`. Never throws. */
export function writeNativeBindingMarker(
  cachedPath: string,
  pid: number = process.pid,
  dir: string = getNativeProcessMarkerDir(),
  pidStartedAt: number = ownProcessStartedAt(),
): void {
  try {
    mkdirSync(dir, { recursive: true });
    pruneDeadNativeBindingMarkers(dir);
    const marker: NativeBindingMarker = { pid, pidStartedAt, binding: 'cached', path: cachedPath };
    writeFileSync(markerPath(pid, dir), JSON.stringify(marker), { encoding: 'utf8', mode: 0o644 });
    // Ordered-operation constraint: remove on a clean exit. Hard kills skip
    // this; the start-stamp check and dead-PID pruning cover that case.
    process.once('exit', () => removeNativeBindingMarker(pid, dir));
  } catch {
    // Best-effort: without a marker the update guard simply stays conservative.
  }
}

/** Remove a process marker. Never throws. */
export function removeNativeBindingMarker(pid: number = process.pid, dir?: string): void {
  try {
    // Resolved inside the try: a bad AFK_NATIVE_CACHE_DIR must not escape.
    unlinkSync(markerPath(pid, dir ?? getNativeProcessMarkerDir()));
  } catch {
    // Already gone or unreadable — nothing to do.
  }
}

/**
 * True only when `pid` has a well-formed cached-binding marker written by the
 * process instance the OS reports as started at `osStartedAtMs` (within
 * {@link MARKER_START_TOLERANCE_MS}). `undefined` (unknown start) → false.
 */
export function usesCachedNativeBinding(
  pid: number,
  osStartedAtMs: number | undefined,
  dir: string = getNativeProcessMarkerDir(),
): boolean {
  if (typeof osStartedAtMs !== 'number' || !Number.isFinite(osStartedAtMs)) return false;
  try {
    const parsed = JSON.parse(readFileSync(markerPath(pid, dir), 'utf8')) as Partial<NativeBindingMarker>;
    return (
      parsed.pid === pid &&
      parsed.binding === 'cached' &&
      typeof parsed.path === 'string' &&
      typeof parsed.pidStartedAt === 'number' &&
      Math.abs(parsed.pidStartedAt - osStartedAtMs) <= MARKER_START_TOLERANCE_MS
    );
  } catch {
    return false;
  }
}
