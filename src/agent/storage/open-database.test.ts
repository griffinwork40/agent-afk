import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findAddonPath, resolveNativeBindingPath } from './native-binding.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeNativeBindingMarker, usesCachedNativeBinding, writeNativeBindingMarker } from './native-binding.marker.js';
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
    expect(usesCachedNativeBinding(process.pid)).toBe(false);
  });
});

describe('native binding process markers', () => {
  it('round-trips a cached-binding claim and removes it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'afk-native-marker-'));
    try {
      expect(usesCachedNativeBinding(4242, dir)).toBe(false);
      writeNativeBindingMarker(join(dir, 'better_sqlite3-x.node'), 4242, dir);
      expect(usesCachedNativeBinding(4242, dir)).toBe(true);
      expect(usesCachedNativeBinding(4243, dir)).toBe(false);
      removeNativeBindingMarker(4242, dir);
      expect(usesCachedNativeBinding(4242, dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('cached binding on real disk (win32 path, host addon)', () => {
  it('keeps an open DB working after the package copy of the addon is deleted', () => {
    const hostPkg = dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'));
    const hostAddon = findAddonPath(hostPkg, process.platform, process.arch, fs) ?? '';
    expect(hostAddon).not.toBe('');
    const root = mkdtempSync(join(tmpdir(), 'afk-native-cache-'));
    try {
      // Stage the host's addon as a fake package's win32 prebuild so the win32
      // branch runs (and the resulting copy is loadable) on any OS.
      const pkg = join(root, 'pkg');
      mkdirSync(join(pkg, 'prebuilds'), { recursive: true });
      const staged = join(pkg, 'prebuilds', 'win32-x64.node');
      copyFileSync(hostAddon, staged);
      const cacheDir = join(root, 'native');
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
