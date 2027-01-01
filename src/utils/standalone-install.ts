/**
 * Recognise an afk installed by `scripts/install.sh` (the curl installer).
 *
 * That installer keeps a private Node.js and the npm package under one fixed
 * directory in the user's home, with a launcher beside them. The layout here
 * must match the one in `scripts/install.sh`.
 *
 * @module utils/standalone-install
 */

import { existsSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { join, sep } from 'path';

export interface StandaloneInstall {
  /** Private Node.js directory; also npm's global prefix for this install. */
  readonly npmPrefix: string;
  /** Absolute path of the `afk` launcher script. */
  readonly launcher: string;
}

export interface StandaloneInstallDeps {
  readonly home?: string;
  readonly execPath?: string;
  readonly entrypoint?: string;
}

/**
 * Describe the standalone install this process is running from, if any.
 *
 * Both the Node binary and the CLI entrypoint must live inside the install.
 * Checking Node alone would misreport a source checkout run with the private
 * Node, which the launcher leaves reachable at the end of PATH.
 */
export function resolveStandaloneInstall(deps: StandaloneInstallDeps = {}): StandaloneInstall | undefined {
  const entrypoint = deps.entrypoint ?? process.argv[1];
  if (!entrypoint) return undefined;
  try {
    const root = realpathSync(join(deps.home ?? homedir(), '.local', 'share', 'agent-afk'));
    const npmPrefix = join(root, 'node');
    const inside = (p: string): boolean => realpathSync(p).startsWith(npmPrefix + sep);
    if (!inside(deps.execPath ?? process.execPath) || !inside(entrypoint)) return undefined;
    const launcher = join(root, 'bin', 'afk');
    return existsSync(launcher) ? { npmPrefix, launcher } : undefined;
  } catch {
    return undefined; // No such directory: not a standalone install.
  }
}

/**
 * npm flags that keep a self-update inside the standalone install. Without
 * them a custom `prefix` in `~/.npmrc` sends the new version somewhere else.
 */
export function standaloneNpmPrefixArgs(deps?: StandaloneInstallDeps): string[] {
  const install = resolveStandaloneInstall(deps);
  return install === undefined ? [] : ['--prefix', install.npmPrefix];
}
