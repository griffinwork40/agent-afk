/** Native-addon cache paths, extracted to keep the paths barrel below its ceiling. */
import { join } from 'node:path';
import { getAfkHome } from './paths.js';

/**
 * Directory holding content-hashed copies of native addons (better-sqlite3).
 *
 * Windows cannot replace a loaded `.node` file, so on win32 AFK loads the
 * addon from a copy here instead of from `node_modules`, letting `afk update`
 * replace the package while sessions keep running. Lives at `<afkHome>/native`.
 */
export function getNativeCacheDir(): string {
  return join(getAfkHome(), 'native');
}

/** Per-process markers declaring which better-sqlite3 binding a PID loaded. */
export function getNativeProcessMarkerDir(): string {
  return join(getNativeCacheDir(), 'procs');
}
