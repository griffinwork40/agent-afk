/**
 * AFK_HOME spelling concern for the bash-restriction hook.
 *
 * Extracted from `bash-restriction-hook.ts` (#782) — a pure move, zero logic
 * change. The bash hook's lexical scan must match AFK_HOME in whatever spelling
 * a command uses (raw env value, `$AFK_HOME`, `~`-normal form), so this module
 * owns the one place AFK_HOME is resolved to a canonical absolute form
 * ({@link configuredAfkHome}) and the relocated sensitive root derived from
 * it. Keeping AFK_HOME resolution here means every
 * downstream consumer shares one spelling and the needle/`includes()` mismatch
 * documented in the host module cannot recur.
 *
 * @module agent/tools/hooks/afk-home-refs
 */

import path from 'path';
import { getAfkHome } from '../../../paths.js';
import { warnAfkHomeRejectedOnce } from '../afk-home-warn.js';

/**
 * Return AFK_HOME's configured absolute spelling, or nothing when malformed.
 *
 * Invariant: `path.resolve` here — NOT the raw `getAfkHome()` string — is what
 * keeps this spelling and the `path.join`-built needles
 * ({@link relocatedAfkSensitiveRoots}) in the
 * same normal form. `getAfkHome()` only rejects non-absolute paths and `/`
 * (`src/paths.ts`); it does NOT collapse a trailing separator. With
 * `AFK_HOME=/opt/my-afk/`, substituting the raw string into the command text
 * produced `/opt/my-afk//config/afk.env` (interior `//`), while
 * `path.join(afkHome, 'config')` collapses to `/opt/my-afk/config` — a literal
 * `includes()` between the two then misses, and the command that opens the
 * very file the guard exists to block sails through. Resolving once, here at
 * the source, means every downstream consumer of this function's return value
 * shares one spelling and the mismatch cannot recur.
 */
export function configuredAfkHome(): string | undefined {
  try {
    return path.resolve(getAfkHome());
  } catch (err) {
    warnAfkHomeRejectedOnce(err);
    return undefined;
  }
}

/**
 * The relocated `AFK_HOME` config dir (`<AFK_HOME>/config`), or `[]` when
 * AFK_HOME is unset or malformed. Fail-safe, unlike `getAfkConfigDir()`, which
 * throws on a malformed value.
 */
export function relocatedAfkSensitiveRoots(): string[] {
  const afkHome = configuredAfkHome();
  return afkHome === undefined ? [] : [path.join(afkHome, 'config')];
}