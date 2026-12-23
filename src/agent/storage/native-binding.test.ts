import { createHash } from 'node:crypto';
import { join, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  cachedAddonName,
  NATIVE_BINDING_PREFIX,
  pruneCachedBindings,
  resolveNativeBindingPath,
  STALE_TEMP_MS,
  type NativeFs,
} from './native-binding.js';

const PKG = join('pkg', 'better-sqlite3');
const CACHE = join('home', 'native');
const PREBUILD = join(PKG, 'prebuilds', 'win32-x64.node');
const ADDON = Buffer.from('addon-bytes-v1');
const NOW = 1_000_000_000;

function busy(code = 'EBUSY'): Error {
  return Object.assign(new Error(code), { code });
}

/** In-memory fs; `locked` paths reject unlink/rename like a loaded Windows addon. */
function fakeFs(files: Record<string, Buffer> = { [PREBUILD]: ADDON }, locked = new Set<string>()) {
  const store = new Map(Object.entries(files));
  const mtimes = new Map<string, number>();
  const fs = {
    existsSync: vi.fn((p: string) => store.has(p)),
    readFileSync: vi.fn((p: string) => {
      const v = store.get(p);
      if (v === undefined) throw busy('ENOENT');
      return v;
    }),
    writeFileSync: vi.fn((p: string, d: Buffer) => { store.set(p, Buffer.from(d)); mtimes.set(p, NOW); }),
    renameSync: vi.fn((from: string, to: string) => {
      if (locked.has(to)) throw busy('EPERM');
      const v = store.get(from);
      if (v === undefined) throw busy('ENOENT');
      store.delete(from);
      store.set(to, v);
    }),
    unlinkSync: vi.fn((p: string) => {
      if (locked.has(p)) throw busy();
      store.delete(p);
    }),
    mkdirSync: vi.fn(),
    readdirSync: vi.fn((dir: string) => [...store.keys()].filter((k) => k.startsWith(dir + sep)).map((k) => k.slice(dir.length + 1))),
    statSync: vi.fn((p: string) => ({ mtimeMs: mtimes.get(p) ?? 0 })),
  };
  return { fs: fs as unknown as NativeFs & typeof fs, store, mtimes };
}

const deps = (fs: NativeFs, extra: object = {}) => ({
  platform: 'win32' as const, arch: 'x64', packageDir: () => PKG, cacheDir: CACHE, fs, now: () => NOW, loadAddon: vi.fn(), ...extra,
});

describe('cachedAddonName', () => {
  it('names the copy by a sha256 prefix of its content', () => {
    const hex = createHash('sha256').update(ADDON).digest('hex').slice(0, 16);
    expect(cachedAddonName(ADDON)).toBe(`${NATIVE_BINDING_PREFIX}${hex}.node`);
    expect(cachedAddonName(Buffer.from('other'))).not.toBe(cachedAddonName(ADDON));
  });
});

describe('resolveNativeBindingPath', () => {
  it.each(['darwin', 'linux'] as const)('returns undefined (default binding) on %s without touching fs', (platform) => {
    const { fs } = fakeFs();
    expect(resolveNativeBindingPath({ ...deps(fs), platform })).toBeUndefined();
    expect(fs.existsSync).not.toHaveBeenCalled();
  });

  it('copies the prebuild into the cache via temp file + rename and loads it', () => {
    const { fs, store } = fakeFs();
    const d = deps(fs);
    const result = resolveNativeBindingPath(d);
    const target = join(CACHE, cachedAddonName(ADDON));
    expect(result).toBe(target);
    expect(store.get(target)).toEqual(ADDON);
    const tmp = fs.writeFileSync.mock.calls[0]?.[0] as string;
    expect(tmp).not.toBe(target);
    expect(tmp.endsWith('.tmp')).toBe(true);
    expect(fs.renameSync).toHaveBeenCalledWith(tmp, target);
    expect(store.has(tmp)).toBe(false);
    expect(d.loadAddon).toHaveBeenCalledWith(target);
  });

  it('prefers a node-gyp Release build over the prebuild', () => {
    const release = join(PKG, 'build', 'Release', 'better_sqlite3.node');
    const built = Buffer.from('locally-built');
    const { fs } = fakeFs({ [PREBUILD]: ADDON, [release]: built });
    expect(resolveNativeBindingPath(deps(fs))).toBe(join(CACHE, cachedAddonName(built)));
  });

  it('reuses an existing correctly named copy without rewriting it', () => {
    const target = join(CACHE, cachedAddonName(ADDON));
    const { fs } = fakeFs({ [PREBUILD]: ADDON, [target]: ADDON });
    expect(resolveNativeBindingPath(deps(fs))).toBe(target);
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  it('replaces a corrupt copy that carries the right name', () => {
    const target = join(CACHE, cachedAddonName(ADDON));
    const { fs, store } = fakeFs({ [PREBUILD]: ADDON, [target]: Buffer.from('partial') });
    expect(resolveNativeBindingPath(deps(fs))).toBe(target);
    expect(store.get(target)).toEqual(ADDON);
  });

  it('accepts a target another process renamed into place first (lost race)', () => {
    const target = join(CACHE, cachedAddonName(ADDON));
    const { fs, store } = fakeFs();
    fs.renameSync.mockImplementationOnce(() => { store.set(target, ADDON); throw busy('EPERM'); });
    expect(resolveNativeBindingPath(deps(fs))).toBe(target);
    expect([...store.keys()].some((k) => k.endsWith('.tmp'))).toBe(false);
  });

  it('prunes stale copies and abandoned temp files, skipping in-use ones silently', () => {
    const old = join(CACHE, `${NATIVE_BINDING_PREFIX}aaaaaaaaaaaaaaaa.node`);
    const inUse = join(CACHE, `${NATIVE_BINDING_PREFIX}bbbbbbbbbbbbbbbb.node`);
    const staleTmp = join(CACHE, `${NATIVE_BINDING_PREFIX}cccc.node.1.ab.tmp`);
    const freshTmp = join(CACHE, `${NATIVE_BINDING_PREFIX}dddd.node.2.cd.tmp`);
    const unrelated = join(CACHE, 'README.txt');
    const { fs, store, mtimes } = fakeFs(
      { [PREBUILD]: ADDON, [old]: ADDON, [inUse]: ADDON, [staleTmp]: ADDON, [freshTmp]: ADDON, [unrelated]: ADDON },
      new Set([inUse]),
    );
    mtimes.set(staleTmp, NOW - STALE_TEMP_MS - 1);
    mtimes.set(freshTmp, NOW - 1000);
    const result = resolveNativeBindingPath(deps(fs));
    expect(result).toBe(join(CACHE, cachedAddonName(ADDON)));
    expect(store.has(old)).toBe(false);
    expect(store.has(staleTmp)).toBe(false);
    expect(store.has(inUse)).toBe(true);
    expect(store.has(freshTmp)).toBe(true);
    expect(store.has(unrelated)).toBe(true);
  });

  it('falls back to the default binding when no addon file is found', () => {
    const { fs } = fakeFs({});
    expect(resolveNativeBindingPath(deps(fs))).toBeUndefined();
  });

  it.each([
    ['package resolution throws', { packageDir: () => { throw new Error('MODULE_NOT_FOUND'); } }],
    ['the cached copy cannot be loaded', { loadAddon: () => { throw new Error('bad image'); } }],
  ])('falls back to the default binding when %s', (_label, extra) => {
    const { fs } = fakeFs();
    expect(resolveNativeBindingPath(deps(fs, extra))).toBeUndefined();
  });

  it('falls back when writing the copy fails', () => {
    const { fs } = fakeFs();
    fs.writeFileSync.mockImplementation(() => { throw busy('ENOSPC'); });
    expect(resolveNativeBindingPath(deps(fs))).toBeUndefined();
  });
});

describe('pruneCachedBindings', () => {
  it('tolerates a missing cache dir', () => {
    const { fs } = fakeFs();
    fs.readdirSync.mockImplementation(() => { throw busy('ENOENT'); });
    expect(() => pruneCachedBindings(fs, CACHE, 'keep.node', NOW)).not.toThrow();
  });
});
