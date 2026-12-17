/** Native-addon cache paths, extracted to keep the paths barrel below its ceiling. */
import { isAbsolute, join } from 'node:path';
import { env } from './config/env.js';
import { getAfkHome } from './paths.js';

/**
 * Directory holding content-hashed copies of native addons (better-sqlite3).
 *
 * Windows cannot replace a loaded `.node` file, so on win32 AFK loads the
 * addon from a copy here instead of from `node_modules`, letting `afk update`
 * replace the package while sessions keep running. Lives at `<afkHome>/native`
 * unless `AFK_NATIVE_CACHE_DIR` overrides it (the test setup points it at one
 * stable per-checkout dir, because a loaded addon can never be deleted on
 * Windows and per-test AFK_HOME dirs are).
 */
export function getNativeCacheDir(): string {
  const override = env.AFK_NATIVE_CACHE_DIR;
  if (override !== undefined && override !== '') {
    // External constraint: same rule as AFK_HOME — absolute and never '/'.
    if (!isAbsolute(override) || override === '/') {
      throw new Error(`AFK_NATIVE_CACHE_DIR must be an absolute path that is not /, got: ${override}`);
    }
    return override;
  }
  return join(getAfkHome(), 'native');
}

/** Per-process markers declaring which better-sqlite3 binding a PID loaded. */
export function getNativeProcessMarkerDir(): string {
  return join(getNativeCacheDir(), 'procs');
}
