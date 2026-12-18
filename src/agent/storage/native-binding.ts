/**
 * Cached native binding for better-sqlite3 on Windows (#5241).
 *
 * Contract: Windows refuses to overwrite, delete, or `rm -rf` a `.node` file
 * that any process has loaded, so a running AFK session holding
 * `node_modules/better-sqlite3/.../better_sqlite3.node` blocks `afk update`.
 * Renaming still works, and a copy outside `node_modules` is unaffected by the
 * package being replaced. On win32 we therefore copy the resolved addon to
 * `<afkHome>/native/better_sqlite3-<sha256 prefix>.node` and open every DB with
 * `nativeBinding` pointing at that copy. The copy is written via temp file +
 * rename so concurrent startups never observe a partial file. Any failure
 * returns `undefined`, meaning "use the default binding" — the pre-fix
 * behaviour — so opening a DB never fails because of this cache.
 *
 * Other platforms can replace loaded files, so they keep the default binding.
 *
 * @module agent/storage/native-binding
 */

import { createHash, randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getNativeCacheDir } from '../../paths.native.js';
import { debugLog } from '../../utils/debug.js';

/** Filename prefix of cached addon copies. */
export const NATIVE_BINDING_PREFIX = 'better_sqlite3-';
/** Hex chars of the sha256 digest kept in the cached filename. */
export const NATIVE_HASH_CHARS = 16;
/** Temp files younger than this may belong to a concurrent startup; never pruned. */
export const STALE_TEMP_MS = 60 * 60 * 1000;

/** The fs subset used here — injectable so the win32 path is testable anywhere. */
export type NativeFs = Pick<
  typeof nodeFs,
  'existsSync' | 'readFileSync' | 'writeFileSync' | 'renameSync' | 'unlinkSync' | 'mkdirSync' | 'readdirSync' | 'statSync'
>;

export interface NativeBindingDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  /** Directory of the installed better-sqlite3 package. */
  packageDir?: () => string;
  /** Override the cache directory (default `<afkHome>/native`). */
  cacheDir?: string;
  fs?: NativeFs;
  now?: () => number;
  /**
   * Load the cached addon once up front so a copy Windows cannot load (AV
   * quarantine, bad bytes) falls back to the default binding here instead of
   * failing the first DB open. better-sqlite3 later requires the same path and
   * gets Node's cached module.
   */
  loadAddon?: (path: string) => unknown;
}

function defaultPackageDir(): string {
  const req = createRequire(import.meta.url);
  return dirname(req.resolve('better-sqlite3/package.json'));
}

/**
 * Mirror of better-sqlite3's own lookup (lib/binding.js): a node-gyp build
 * wins over the bundled prebuild. Returns the first candidate that exists.
 */
export function findAddonPath(pkgDir: string, platform: string, arch: string, fs: NativeFs): string | undefined {
  const candidates = [
    join(pkgDir, 'build', 'Debug', 'better_sqlite3.node'),
    join(pkgDir, 'build', 'Release', 'better_sqlite3.node'),
    join(pkgDir, 'prebuilds', `${platform}-${arch}.node`),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/** Content-addressed filename for an addon buffer. */
export function cachedAddonName(content: Buffer): string {
  const digest = createHash('sha256').update(content).digest('hex');
  return `${NATIVE_BINDING_PREFIX}${digest.slice(0, NATIVE_HASH_CHARS)}.node`;
}

function sameContent(fs: NativeFs, path: string, expectedName: string): boolean {
  try {
    return cachedAddonName(fs.readFileSync(path)) === expectedName;
  } catch {
    return false;
  }
}

/**
 * Ensure `<cacheDir>/<name>` holds `content`. Reuses a correct existing copy;
 * otherwise writes a unique temp file and renames it into place. If the rename
 * loses a race (another process renamed first, or Windows refuses because the
 * target is loaded), the target is accepted when its content is correct.
 */
function ensureCachedCopy(fs: NativeFs, cacheDir: string, name: string, content: Buffer): string | undefined {
  const target = join(cacheDir, name);
  if (fs.existsSync(target) && sameContent(fs, target, name)) return target;
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmp = join(cacheDir, `${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best-effort */ }
    if (!sameContent(fs, target, name)) throw err;
  }
  return sameContent(fs, target, name) ? target : undefined;
}

/**
 * Best-effort removal of cached copies other than `keepName`, and of temp
 * files abandoned by crashed startups. Windows reports a copy another process
 * still has loaded as EBUSY/EPERM; those (and any other error) are skipped.
 */
export function pruneCachedBindings(fs: NativeFs, cacheDir: string, keepName: string, now: number): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(cacheDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(NATIVE_BINDING_PREFIX) || entry === keepName) continue;
    const path = join(cacheDir, entry);
    try {
      if (entry.endsWith('.tmp') && now - fs.statSync(path).mtimeMs < STALE_TEMP_MS) continue;
      if (!entry.endsWith('.node') && !entry.endsWith('.tmp')) continue;
      fs.unlinkSync(path);
    } catch {
      // In use by another process (EBUSY/EPERM) or already gone — skip silently.
    }
  }
}

/**
 * Resolve the `nativeBinding` path to pass to better-sqlite3, or `undefined`
 * to use the default binding. Never throws.
 */
export function resolveNativeBindingPath(deps: NativeBindingDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return undefined;
  const fs = deps.fs ?? nodeFs;
  try {
    const source = findAddonPath((deps.packageDir ?? defaultPackageDir)(), platform, deps.arch ?? process.arch, fs);
    if (source === undefined) return undefined;
    const content = fs.readFileSync(source);
    const name = cachedAddonName(content);
    const cacheDir = deps.cacheDir ?? getNativeCacheDir();
    const cached = ensureCachedCopy(fs, cacheDir, name, content);
    if (cached === undefined) return undefined;
    (deps.loadAddon ?? createRequire(import.meta.url))(cached);
    pruneCachedBindings(fs, cacheDir, name, (deps.now ?? Date.now)());
    return cached;
  } catch (err) {
    debugLog('native-binding: falling back to default better-sqlite3 binding:', String(err));
    return undefined;
  }
}
