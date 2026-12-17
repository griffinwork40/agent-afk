import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findAddonPath, resolveNativeBindingPath } from './native-binding.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getNativeCacheDir, getNativeProcessMarkerDir } from '../../paths.native.js';
import { ownProcessStartedAt } from '../process-liveness.start-time.js';
import {
  MARKER_START_TOLERANCE_MS,
  pruneDeadNativeBindingMarkers,
  removeNativeBindingMarker,
  usesCachedNativeBinding,
  writeNativeBindingMarker,
} from './native-binding.marker.js';
import { _resetSqliteNativeBindingForTest, getSqliteNativeBinding, openDatabase } from './open-database.js';

afterEach(() => {
  _resetSqliteNativeBindingForTest();
  removeNativeBindingMarker();
});

describe('openDatabase', () => {
  it('opens a working DB with the default binding off Windows', () => {
    const db = openDatabase(':memory:');
    try {
      expect(db.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it('resolves the binding once per process', () => {
    const packageDir = vi.fn(() => { throw new Error('unresolvable'); });
    expect(getSqliteNativeBinding({ platform: 'win32', packageDir })).toBeUndefined();
    expect(getSqliteNativeBinding({ platform: 'win32', packageDir })).toBeUndefined();
    expect(packageDir).toHaveBeenCalledTimes(1);
    expect(usesCachedNativeBinding(process.pid, ownProcessStartedAt())).toBe(false);
  });

  it('clears a leftover marker at its own PID when falling back to the default binding', () => {
    // A hard-killed process that owned this PID left a marker behind.
    writeNativeBindingMarker('stale.node', process.pid, getNativeProcessMarkerDir(), ownProcessStartedAt());
    expect(usesCachedNativeBinding(process.pid, ownProcessStartedAt())).toBe(true);
    expect(getSqliteNativeBinding({ platform: 'win32', packageDir: () => { throw new Error('x'); } })).toBeUndefined();
    expect(existsSync(join(getNativeProcessMarkerDir(), `${process.pid}.json`))).toBe(false);
  });
});

describe('getNativeCacheDir', () => {
  it('honours AFK_NATIVE_CACHE_DIR, defaults to <AFK_HOME>/native, and rejects a relative override', () => {
    const custom = join(tmpdir(), 'afk-native-override');
    try {
      vi.stubEnv('AFK_NATIVE_CACHE_DIR', custom);
      expect(getNativeCacheDir()).toBe(custom);
      expect(getNativeProcessMarkerDir()).toBe(join(custom, 'procs'));
      vi.stubEnv('AFK_NATIVE_CACHE_DIR', '');
      expect(getNativeCacheDir()).toBe(join(process.env['AFK_HOME'] ?? '', 'native'));
      vi.stubEnv('AFK_NATIVE_CACHE_DIR', 'relative/dir');
      expect(() => getNativeCacheDir()).toThrow(/absolute/);
    } finally {
      // Restore before this file's afterEach resolves the default marker dir.
      vi.unstubAllEnvs();
    }
  });
});

describe('native binding process markers', () => {
  const START = 1_700_000_000_000;

  it('round-trips a cached-binding claim and removes it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'afk-native-marker-'));
    try {
      expect(usesCachedNativeBinding(4242, START, dir)).toBe(false);
      writeNativeBindingMarker(join(dir, 'better_sqlite3-x.node'), 4242, dir, START);
      expect(usesCachedNativeBinding(4242, START + 1_000, dir)).toBe(true);
      expect(usesCachedNativeBinding(4243, START, dir)).toBe(false);
      removeNativeBindingMarker(4242, dir);
      expect(usesCachedNativeBinding(4242, START, dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not trust a stale marker at a reused PID or with an unknown start time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'afk-native-marker-'));
    try {
      writeNativeBindingMarker('x.node', 4242, dir, START);
      // A different (older-version or fallback) AFK process now owns PID 4242.
      expect(usesCachedNativeBinding(4242, START + MARKER_START_TOLERANCE_MS + 1, dir)).toBe(false);
      expect(usesCachedNativeBinding(4242, START - 60 * 60 * 1000, dir)).toBe(false);
      expect(usesCachedNativeBinding(4242, undefined, dir)).toBe(false);
      // Marker from the pre-fix schema (no start stamp) is never trusted.
      writeFileSync(join(dir, '4243.json'), JSON.stringify({ pid: 4243, binding: 'cached', path: 'x.node' }));
      expect(usesCachedNativeBinding(4243, START, dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes markers for dead PIDs only, and on every marker write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'afk-native-marker-'));
    try {
      for (const pid of [11, 22, 33]) writeFileSync(join(dir, `${pid}.json`), '{}');
      writeFileSync(join(dir, 'notes.txt'), 'keep');
      pruneDeadNativeBindingMarkers(dir, (pid) => pid === 22);
      expect(readdirSync(dir).sort()).toEqual(['22.json', 'notes.txt']);
      // A real write prunes too: PID 2147483646 is not running anywhere.
      writeFileSync(join(dir, '2147483646.json'), '{}');
      writeNativeBindingMarker('x.node', process.pid, dir, START);
      expect(readdirSync(dir)).not.toContain('2147483646.json');
      expect(readdirSync(dir)).toContain(`${process.pid}.json`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('cached binding on real disk (win32 path, host addon)', () => {
  // Invariant: the copy this test loads can never be deleted on Windows while
  // the worker lives (`db.close()` does not unload a native module), so the
  // cache dir is the setup's stable AFK_NATIVE_CACHE_DIR, which no test
  // removes. Only the fake package dir (never loaded) is temp and deleted.
  it('keeps an open DB working after the package copy of the addon is deleted', () => {
    const hostPkg = dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'));
    const hostAddon = findAddonPath(hostPkg, process.platform, process.arch, fs) ?? '';
    expect(hostAddon).not.toBe('');
    const cacheDir = getNativeCacheDir();
    const root = mkdtempSync(join(tmpdir(), 'afk-native-pkg-'));
    try {
      // Stage the host's addon as a fake package's win32 prebuild so the win32
      // branch runs (and the resulting copy is loadable) on any OS.
      const pkg = join(root, 'pkg');
      mkdirSync(join(pkg, 'prebuilds'), { recursive: true });
      const staged = join(pkg, 'prebuilds', 'win32-x64.node');
      copyFileSync(hostAddon, staged);
      const cached = resolveNativeBindingPath({ platform: 'win32', arch: 'x64', packageDir: () => pkg, cacheDir });
      expect(cached).toBeDefined();
      expect(dirname(cached ?? '')).toBe(cacheDir);
      const db = new Database(':memory:', { nativeBinding: cached });
      try {
        unlinkSync(staged);
        rmSync(pkg, { recursive: true, force: true });
        expect(db.prepare('SELECT 2 AS n').get()).toEqual({ n: 2 });
      } finally {
        db.close();
      }
      // Second resolution reuses the same content-named copy.
      copyFileSync(hostAddon, (mkdirSync(join(pkg, 'prebuilds'), { recursive: true }), staged));
      expect(resolveNativeBindingPath({ platform: 'win32', arch: 'x64', packageDir: () => pkg, cacheDir })).toBe(cached);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
