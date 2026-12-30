/**
 * Builtin-deny gate for read-denylist carve-outs: both the static
 * `READ_ALLOWLIST_REL` entries (read-denylist.ts) and the `AFK_HOME`-relocated
 * derivative of the `.afk/`-prefixed ones (#779).
 *
 * Invariant: this gate CANNOT be expressed by calling `isReadDenied`. That
 * function consults the very allow list this gate is building — and consults it
 * BEFORE the builtin deny loop — so asking it would both re-enter and always
 * answer "not denied" for the entry under test. The gate therefore matches the
 * derived entries against the builtin deny prefixes directly. (The bash surface
 * does ask `isReadDenied`, which is exactly why its apparently-correct gate at
 * `bash-restriction-hook.ts` never actually fires.)
 *
 * Contract: the discriminator between "the root this carve-out is meant to
 * pierce" and "a different root that must still win" is EQUALITY, never prefix.
 * The carve-out exists to reach `<afkHome>/config/mcp.json` through the denied
 * `<afkHome>/config` root, so that root is excluded from the gate by exact
 * match. A root that merely CONTAINS the relocated home — `~/.aws` when
 * `AFK_HOME=~/.aws/afk` — is a prefix, not an equal, so it stays in the gate and
 * still denies. Using prefix matching for the exclusion would re-open the hole;
 * using equality for the gate itself would miss it.
 *
 * Callers remove the specifically carved deny entry by provenance before
 * invoking this function. They must not remove every root with the same
 * canonical path: an independent builtin can resolve to that path through a
 * symlink and must continue to enforce the floor.
 *
 * @module agent/tools/handlers/read-denylist-carveout
 */

/**
 * Platform-aware prefix-or-equal containment. `relative` avoids hard-coding
 * `/`, which would silently disable nested-root checks on Windows.
 */
import { isAbsolute, relative, sep } from 'node:path';

function isUnderRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Drop any carve-out that falls under a builtin denied root other than
 * the one it is carving out of. The caller supplies only roots that must gate
 * the entries, preserving the source identity of duplicate canonical paths.
 *
 * @param entries     Carve-out entries (absolute, symlink-resolved).
 * @param gateRoots   Builtin roots that are not the designated carved source.
 * @returns The subset safe to union into the allow list: an entry under any
 *          of `gateRoots` is dropped, never kept. Not reachable today, but
 *          note the edge case for a future caller: an EMPTY `gateRoots`
 *          excludes nothing, so every entry passes through kept — the
 *          fail-closed guarantee depends on the caller populating `gateRoots`
 *          with every root that is not the legitimately pierced one.
 */
export function gateCarveOuts(
  entries: readonly string[],
  gateRoots: readonly string[],
): string[] {
  return entries.filter((entry) => !gateRoots.some((root) => isUnderRoot(entry, root)));
}
