/**
 * Credential stores floored for BOTH reads and writes.
 *
 * Shared by `BUILTIN_READ_DENYLIST` and `BUILTIN_WRITE_DENYLIST` so a store
 * cannot be added to, or removed from, only one of them by accident. A path
 * that belongs on one list only (`/etc` for writes, `~/.netrc` for reads)
 * stays in that list's own module.
 *
 * @module agent/tools/handlers/credential-roots
 */

import { env } from '../../../config/env.js';

/**
 * Grouped, not one flat list: refusals name the FIRST matching root, so each
 * denylist places every group at its own position (denylist-order.test.ts).
 */
export interface SharedCredentialRoots {
  cloud: readonly string[];
  afkConfig: readonly string[];
  tokens: readonly string[];
  win32User: readonly string[];
  win32AppData: readonly string[];
}

/**
 * @param home Home directory as the caller spells it: the read list passes the
 *   symlink-resolved form, the write list the raw `homedir()`.
 */
export function sharedCredentialRoots(home: string): SharedCredentialRoots {
  // Gated on both process.platform and the env var: on POSIX, USERPROFILE and
  // APPDATA may be set in CI/Docker, but the backslash paths would resolve
  // incorrectly.
  const win32 = process.platform === 'win32';
  return {
    cloud: [`${home}/.aws`, `${home}/.gnupg`, `${home}/.config/gcloud`],
    // AFK's own credential/config tree (afk.env API keys, afk.config.json,
    // which may carry a literal `apiKey`, see cli/config/types.ts). A WHOLE DIR
    // on purpose: it also accumulates operator backups (`afk.env.bak-*`), so a
    // file-level list would be fail-OPEN for every new or renamed sibling.
    // Non-secret members are opted out for reads via `READ_ALLOWLIST_REL`.
    // Invariant: only `.../config`, NEVER `.../state`, which forked sub-agents
    // must be able to read (skill-preflight inputs, todos, transcripts). Adding
    // `.../state` here would re-break #544/#547/#554.
    afkConfig: [`${home}/.afk/config`],
    // npm publish tokens and Docker registry credentials.
    tokens: [`${home}/.npmrc`, `${home}/.docker/config.json`],
    win32User:
      win32 && env.USERPROFILE ? [`${env.USERPROFILE}\\.aws`, `${env.USERPROFILE}\\.gnupg`] : [],
    win32AppData: win32 && env.APPDATA ? [`${env.APPDATA}\\gcloud`, `${env.APPDATA}\\Docker`] : [],
  };
}
