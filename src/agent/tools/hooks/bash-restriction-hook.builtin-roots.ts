/**
 * Leaf module: `builtinBashSensitiveRoots` and its direct dependencies.
 *
 * Extracted from `bash-restriction-hook.ts` to break the circular import:
 *   bash-restriction-hook.policy.ts → bash-restriction-hook.ts → bash-restriction-hook.policy.ts
 *
 * This module has NO dependency on either `bash-restriction-hook.ts` or
 * `bash-restriction-hook.policy.ts`, so it can be imported by both without
 * forming a cycle.
 *
 * @module agent/tools/hooks/bash-restriction-hook.builtin-roots
 */

import { homedir } from 'os';
import path from 'path';

import { BUILTIN_READ_DENYLIST } from '../handlers/read-denylist.js';

/**
 * The static sensitive-root set this hook scans for, before grant filtering.
 *
 * Invariant: the credential half of this list is the TYPED-TOOL read denylist
 * (`BUILTIN_READ_DENYLIST`) by reference, never a hand-copied parallel list.
 * The two lists drifted apart once already — `~/.afk/config` (holding `afk.env`
 * API keys), `~/.config/gcloud`, `~/.npmrc`, `~/.docker/config.json`,
 * `~/.git-credentials`, `~/.kube/config` and `/private/etc/master.passwd` were
 * blocked for `read_file`/`grep`/`glob` while `cat` reached them freely — so
 * importing the list is what keeps a future denylist entry from covering only
 * one surface.
 *
 * The extras below stay local because each is deliberately WIDER than what the
 * shared floor can afford to be. A built-in read-denylist entry is permanent —
 * no operator, mode, or fork can lift it — while every root here is
 * grant-filtered, so `/allow-dir <path>` reopens it for a session. That
 * asymmetry is what lets these be blunt:
 *   - `~/Library/Application Support` — whole dir. The shared floor covers only
 *     the per-browser secret trees inside it (`Google/Chrome`, `Firefox`, …),
 *     because flooring the whole vendor directory permanently would blind
 *     `read_file` to every macOS app config living beside them.
 *   - `~/.password-store` — also in the shared floor now; kept here so the
 *     bash root survives independently of that list's scope.
 *   - `~/.config/gh` — whole dir, wider than the denylist's `hosts.yml` file
 *     floor, since a shell can `cat` every sibling token file the CLI writes.
 *
 * Every entry is then passed through {@link withEtcAliases} so an `/etc` root
 * and its `/private/etc` twin are always both present — the lexical scan cannot
 * realpath its way between them the way the typed tools do.
 */
export function builtinBashSensitiveRoots(): readonly string[] {
  const home = homedir();
  return withEtcAliases([
    path.join(home, 'Library', 'Application Support'),
    path.join(home, '.password-store'),
    path.join(home, '.config', 'gh'),
    path.join(home, 'Library', 'LaunchAgents'),
    path.join(home, 'Library', 'LaunchDaemons'),
    '/Library/LaunchAgents',
    '/Library/LaunchDaemons',
    path.join(home, '.config', 'systemd'),
    path.join(home, '.config', 'systemd', 'user'),
    ...BUILTIN_READ_DENYLIST,
  ]);
}

/**
 * Add the `/etc` ↔ `/private/etc` twin of every candidate that has one.
 *
 * Invariant: this scan is LEXICAL, so a root is only enforced in the spellings
 * present in the candidate list — while the typed tools realpath first and so
 * catch both for free. `/private/etc/master.passwd` was floored for `read_file`
 * yet `cat /etc/master.passwd` (the same file, macOS symlinks `/etc`) sailed
 * through, because the denylist happened to name only the `/private` form
 * (PR #734 review, MAJOR 2). Deriving the twin mechanically closes the class:
 * a future `/etc/...` or `/private/etc/...` entry cannot cover one spelling
 * only. This is also why the hand-written `/private/etc/sudoers` bash-only
 * extra is gone — it is now derived from the denylist's `/etc/sudoers`.
 */
function withEtcAliases(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    out.push(root);
    if (root.startsWith('/etc/')) out.push(`/private${root}`);
    else if (root.startsWith('/private/etc/')) out.push(root.slice('/private'.length));
  }
  return out;
}
