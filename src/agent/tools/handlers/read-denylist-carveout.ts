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
 * Callers drop the pierced root before invoking this function, and the two
 * callers in `resolveLists()` do it differently on purpose:
 *   - Derived gate (relocated `AFK_HOME`): drops only the carved entry itself.
 *     Another builtin that resolves to the same path through a symlink stays
 *     and still denies.
 *   - Static gate (default home): for an entry DECLARED inside
 *     `~/.afk/config`, drops every root that RESOLVES to that directory. A
 *     dotfiles alias (`~/.aws` symlinked to `~/.afk/config`) lists one
 *     directory twice, and the second root would otherwise deny `mcp.json`.
 *     An entry declared anywhere else is gated by every root (#6152).
 *
 * @module agent/tools/handlers/read-denylist-carveout
 */

import path from 'node:path';

type PathApi = typeof path.posix;

/**
 * Platform-aware prefix-or-equal containment. `relative` avoids hard-coding
 * `/`, which would silently disable nested-root checks on Windows.
 */
function isUnderRoot(candidate: string, root: string, api: PathApi = path): boolean {
  const rel = api.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel));
}

/**
 * Drop any carve-out that falls under a builtin denied root other than
 * the one it is carving out of. The caller supplies only roots that must gate
 * the entries; see the module contract for how each caller picks them.
 *
 * @param entries     Carve-out entries (absolute, symlink-resolved).
 * @param gateRoots   Builtin roots to gate against. The caller omits the
 *                    designated carved source(s) from this set; every root
 *                    that remains here will deny any entry under it.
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

/**
 * Gate the static (default-home) carve-outs and return the resolved survivors.
 *
 * Invariant: `declared` and `configDir` are compared UNRESOLVED. After symlink
 * resolution, an entry declared elsewhere whose parent is an alias of the config
 * directory looks the same as a config entry and would skip the gate (#6152).
 * They are compared with `path.relative`, not a string prefix: on Windows the
 * entries use `\\` while `configDir` is spelled with `/`.
 *
 * @param opts.declared      Carve-outs as declared (absolute, not resolved).
 * @param opts.configDir     The AFK config directory as declared.
 * @param opts.builtinRoots  Every builtin denied root, resolved.
 * @param opts.resolveEntry  Resolves an entry the way `isReadDenied` compares it.
 * @param opts.resolveRoot   Resolves a root the way `builtinRoots` were resolved.
 * @param opts.pathApi       Path flavour; tests pass `path.win32`.
 */
export function gateStaticCarveOuts(opts: {
  declared: readonly string[];
  configDir: string;
  builtinRoots: readonly string[];
  resolveEntry: (entry: string) => string;
  resolveRoot: (root: string) => string;
  pathApi?: PathApi;
}): string[] {
  const { declared, configDir, builtinRoots, resolveEntry, resolveRoot, pathApi = path } = opts;
  const configRoot = resolveRoot(pathApi.resolve(configDir));
  const nonConfigRoots = builtinRoots.filter((root) => root !== configRoot);
  return declared.flatMap((entry) => {
    const gateRoots = isUnderRoot(entry, configDir, pathApi) ? nonConfigRoots : builtinRoots;
    const resolved = resolveEntry(entry);
    return gateRoots.some((root) => isUnderRoot(resolved, root, pathApi)) ? [] : [resolved];
  });
}
