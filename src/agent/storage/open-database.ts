/**
 * The single entry point for opening a better-sqlite3 database in production.
 *
 * Invariant: every production `new Database(...)` lives here
 * (`tests/sqlite-open-database-guard.test.ts` enforces it). On Windows this
 * injects a cached `nativeBinding` so no AFK process holds the addon inside
 * `node_modules` open, which would block `afk update` (#5241). The binding is
 * resolved once per process; on other platforms, or when resolution fails,
 * the default binding is used exactly as before.
 *
 * @module agent/storage/open-database
 */

import Database from 'better-sqlite3';
import type BetterSqlite3 from 'better-sqlite3';
import { resolveNativeBindingPath, type NativeBindingDeps } from './native-binding.js';
import { removeNativeBindingMarker, writeNativeBindingMarker } from './native-binding.marker.js';

let resolved: { path: string | undefined } | undefined;

/** Resolve (once per process) the binding path to inject, or `undefined` for the default. */
export function getSqliteNativeBinding(deps?: NativeBindingDeps): string | undefined {
  if (resolved === undefined) {
    const path = resolveNativeBindingPath(deps);
    resolved = { path };
    if (path !== undefined) writeNativeBindingMarker(path);
    // On a win32 fallback to the default binding, a marker at this PID can
    // only be a leftover from a hard-killed process whose PID we inherited;
    // clear it so it cannot vouch for us while we hold node_modules open.
    else if ((deps?.platform ?? process.platform) === 'win32') removeNativeBindingMarker();
  }
  return resolved.path;
}

/** Test seam: forget the memoized binding. */
export function _resetSqliteNativeBindingForTest(): void {
  resolved = undefined;
}

/**
 * Open a better-sqlite3 database. Same signature as `new Database(path, opts)`;
 * an explicit `nativeBinding` in `options` wins over the cached one.
 */
export function openDatabase(filename: string, options: BetterSqlite3.Options = {}): BetterSqlite3.Database {
  const nativeBinding = getSqliteNativeBinding();
  if (nativeBinding === undefined || 'nativeBinding' in options) return new Database(filename, options);
  return new Database(filename, { ...options, nativeBinding });
}
