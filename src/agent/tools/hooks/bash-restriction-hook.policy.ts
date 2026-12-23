/**
 * Shared sensitive-root candidate derivation and interactive/headless routing
 * for the bash restriction hook.
 *
 * # Why this module exists (#3847, sensitive-root derivation slice)
 *
 * `deriveRestrictedSubstrings` (interactive, grant-filtered path) and
 * `headlessRestrictedSubstrings` (headless, unfiltered floor) previously
 * assembled the SAME candidate set independently:
 *
 *   deriveRestrictedSubstrings  line 943-950  (bash-restriction-hook.ts)
 *   headlessRestrictedSubstrings line 1034-1042 (bash-restriction-hook.ts)
 *
 * Both produced:
 *   [...new Set([...builtinBashSensitiveRoots(), ...getReadDenylist(),
 *                ...readDenylistExtrasAsSpelled(), ...relocatedAfkSensitiveRoots()])]
 *
 * That duplication was the leftover cited in the #3847 progress doc (§ remaining
 * scope item 1) after slice 3 (PR #5087). Moving the derivation here makes the
 * two functions diverge only in their grant-filter step — which is the
 * deliberate semantic split between interactive and headless surfaces.
 *
 * # selectRestrictedSubstrings (#3847, interactive/headless routing slice)
 *
 * The factory previously inlined the routing decision:
 *
 *   const restrictedSubstrings =
 *     grantManager !== undefined && !headless
 *       ? deriveRestrictedSubstrings(grantManager.getGrants())
 *       : headlessRestrictedSubstrings();
 *
 * This module now owns that routing: `selectRestrictedSubstrings` encodes the
 * two invariants that must never be conflated:
 *   - Interactive (grant-filtered) path: `grantManager !== undefined && !headless`
 *   - Headless (unfiltered floor) path: everything else
 *
 * Extracting it here (a) makes the invariant testable in isolation without
 * constructing a full hook context, (b) keeps `createBashRestrictionHook`
 * free of routing logic, and (c) puts the selection contract next to the
 * candidate derivation it consumes.
 *
 * # What this module does NOT own
 *
 * - Grant filtering internals (`deriveRestrictedSubstrings` in bash-restriction-hook.ts)
 * - The headless floor function (`headlessRestrictedSubstrings`)
 * - Any block-decision logic
 * - The `scrub`/`scanned` precomputation (still in the factory)
 *
 * # Behaviour-preservation invariant
 *
 * The output of `buildSensitiveRootCandidates()` is identical, element-for-
 * element, to the inlined candidate arrays it replaces. All 49 equivalence
 * tests in `bash-restriction-hook.check2-policy.test.ts` and the
 * characterization tests in `bash-restriction-hook.sensitive-roots.test.ts`
 * pin this contract and must pass unchanged before and after any refactor.
 *
 * The routing invariant is pinned by
 * `bash-restriction-hook.interactive-headless.test.ts`.
 *
 * @module agent/tools/hooks/bash-restriction-hook.policy
 */

import { getReadDenylist, parseReadDenylistEntries } from '../handlers/read-denylist.js';
import { env } from '../../../config/env.js';
import { relocatedAfkSensitiveRoots } from './afk-home-refs.js';
import { builtinBashSensitiveRoots } from './bash-restriction-hook.builtin-roots.js';
import type { GrantManager } from '../grant-manager.js';

/**
 * The deduplicated union of all sensitive-root candidates consulted by the bash
 * restriction hook's check-2 substring scan.
 *
 * Sources (in precedence order, deduplicated via `Set`):
 *   1. `builtinBashSensitiveRoots()` — bash-only extras plus the typed-tool
 *      credential floor, with `/etc` ↔ `/private/etc` aliases baked in.
 *   2. `getReadDenylist()` — symlink-resolved forms of BUILTIN_READ_DENYLIST
 *      plus any `AFK_READ_DENYLIST` operator overrides (resolved).
 *   3. `readDenylistExtrasAsSpelled()` — the same operator entries as-spelled
 *      (un-resolved), because bash commands name symlinks, not their targets.
 *   4. `relocatedAfkSensitiveRoots()` — non-empty only when `AFK_HOME` is
 *      set outside the default `~/.afk`; ensures a relocated config tree is
 *      covered even when SENSITIVE_PATH_SIGNAL's hardcoded `.afk/config`
 *      fragment does not match the relocated path.
 *
 * Both `deriveRestrictedSubstrings` (interactive) and
 * `headlessRestrictedSubstrings` (headless) start from this same set; they
 * diverge only in whether a grant-filter step is applied afterward.
 *
 * Invariant: pure derivation — no I/O beyond what the imported helpers already
 * do, no singleton state, deterministic for a fixed env/filesystem.
 */
export function buildSensitiveRootCandidates(): readonly string[] {
  return [
    ...new Set([
      ...builtinBashSensitiveRoots(),
      ...getReadDenylist(),
      ...readDenylistExtrasAsSpelled(),
      ...relocatedAfkSensitiveRoots(),
    ]),
  ];
}

/**
 * Operator `AFK_READ_DENYLIST` entries exactly as spelled, to sit alongside the
 * symlink-RESOLVED forms `getReadDenylist()` returns.
 *
 * Extracted here alongside `buildSensitiveRootCandidates` so both callers
 * (`deriveRestrictedSubstrings` and `headlessRestrictedSubstrings`) use the
 * identical derivation without inlining it twice.
 *
 * Invariant: delegates to `parseReadDenylistEntries` from `read-denylist.ts`,
 * NOT a local copy. The two previously drifted: neither expanded a leading `~`,
 * so the tilde-spelled form the docs recommend resolved to a literal `./~/…`
 * and protected nothing on either surface (PR #734 review, MAJOR 1).
 */
function readDenylistExtrasAsSpelled(): string[] {
  return parseReadDenylistEntries(env.AFK_READ_DENYLIST);
}

/**
 * Select the restricted-substring set for a check-2 scan: interactive
 * (grant-filtered) or headless (unfiltered builtin floor).
 *
 * # Contract
 *
 * This encodes the routing invariant previously inlined in the factory:
 *
 *   const restrictedSubstrings =
 *     grantManager !== undefined && !headless
 *       ? deriveRestrictedSubstrings(grantManager.getGrants())
 *       : headlessRestrictedSubstrings();
 *
 * The two signals must NEVER be conflated:
 *   - `grantManagerWired` (grantManager !== undefined) gates check 1 (interpreter
 *     guard). It must NOT control the headless decision: every production provider
 *     wires a grant manager on headless surfaces too, so keying on its absence
 *     left the headless floor dead before #2302 (PR #2312 review).
 *   - `headless` (nonInteractive === true OR no grant manager) selects the root
 *     set and block message for check 2. Grant-manager PRESENCE alone must NOT be
 *     treated as "interactive" for this purpose.
 *
 * Invariant: when `grantManager` is defined and `headless` is false, the
 * interactive grant-filtered set is returned; in every other case the unfiltered
 * builtin floor is returned. This matches the pre-extraction inline exactly —
 * all 49 equivalence tests in `bash-restriction-hook.check2-policy.test.ts`
 * and the characterization tests in `bash-restriction-hook.interactive-headless.test.ts`
 * pin this contract.
 *
 * @param grantManager - The session's grant manager (undefined on no-GM contexts).
 * @param headless - True when `nonInteractive === true` OR no grant manager is wired.
 * @param deriveInteractive - `deriveRestrictedSubstrings` from bash-restriction-hook.ts.
 *   Injected to avoid a circular module dependency.
 * @param headlessFloor - `headlessRestrictedSubstrings` from bash-restriction-hook.ts.
 *   Injected to avoid a circular module dependency.
 */
export function selectRestrictedSubstrings(
  grantManager: GrantManager | undefined,
  headless: boolean,
  deriveInteractive: (grants: ReturnType<GrantManager['getGrants']>) => string[],
  headlessFloor: () => readonly string[],
): readonly string[] {
  if (grantManager !== undefined && !headless) {
    return deriveInteractive(grantManager.getGrants());
  }
  return headlessFloor();
}
