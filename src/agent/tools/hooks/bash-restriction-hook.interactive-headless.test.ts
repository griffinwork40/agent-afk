/**
 * Equivalence (golden / characterization) tests for the interactive/headless
 * routing extracted into `selectRestrictedSubstrings` (#3847).
 *
 * Purpose:
 *   These tests pin the **current routing behavior** of `selectRestrictedSubstrings`
 *   before and after the extraction from the factory inline. They must pass
 *   identically before and after the migration; any divergence indicates a
 *   behaviour change that must be investigated before merging.
 *
 * Invariant (load-bearing — do not weaken):
 *   - When `grantManager` is defined and `headless` is false, the interactive
 *     grant-filtered set is returned (may be smaller than the full floor when
 *     grants cover some roots).
 *   - In every other case (headless=true, or no grant manager), the unfiltered
 *     builtin floor is returned.
 *   - The two signals (`grantManagerWired` vs `headless`) are never conflated:
 *     a wired grant manager on a headless surface must still return the full floor.
 *
 * Scope: routing only. The grant-filter internals are covered by
 * `bash-restriction-hook.sensitive-roots.test.ts`; the end-to-end allow/deny
 * outcomes are covered by `bash-restriction-hook.check2-policy.test.ts`.
 */

import { describe, expect, it, afterEach, vi } from 'vitest';
import { homedir } from 'os';
import { resolve } from 'path';

import { selectRestrictedSubstrings } from './bash-restriction-hook.policy.js';
import { createBashRestrictionHook, deriveRestrictedSubstrings } from './bash-restriction-hook.js';
import { buildSensitiveRootCandidates } from './bash-restriction-hook.policy.js';
import { _resetReadDenylistCacheForTests } from '../handlers/read-denylist.js';
import { resetAfkHomeWarnLatchForTests } from '../afk-home-warn.js';
import type { GrantManager } from '../grant-manager.js';
import type { PreToolUseContext } from '../../hooks.js';

const HOME = homedir();

afterEach(() => {
  vi.unstubAllEnvs();
  _resetReadDenylistCacheForTests();
  resetAfkHomeWarnLatchForTests();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Narrow grant manager rooted at /tmp/repo — does NOT cover any credential root. */
function narrowGM(): GrantManager {
  const base = resolve('/tmp/repo');
  return {
    addReadRoot: () => {},
    addWriteRoot: () => {},
    revokeRoot: () => {},
    getGrants() {
      return { resolveBase: base, readRoots: [base], writeRoots: [base] };
    },
  };
}

/** Home-anchored grant manager — covers all home-dir credential roots. */
function homeAnchoredGM(): GrantManager {
  return {
    addReadRoot: () => {},
    addWriteRoot: () => {},
    revokeRoot: () => {},
    getGrants() {
      return { resolveBase: HOME, readRoots: [HOME], writeRoots: [HOME] };
    },
  };
}

/** The unfiltered floor — what headlessRestrictedSubstrings() returns. */
function headlessFloor(): readonly string[] {
  return buildSensitiveRootCandidates();
}

// ---------------------------------------------------------------------------
// 1. Interactive path: grantManager defined + headless=false
//    → grant-filtered set via deriveRestrictedSubstrings
// ---------------------------------------------------------------------------

describe('selectRestrictedSubstrings: interactive path (GM defined, headless=false)', () => {
  it('returns the grant-filtered set (narrow grants → all candidates retained)', () => {
    const gm = narrowGM();
    const result = selectRestrictedSubstrings(gm, false, deriveRestrictedSubstrings, headlessFloor);
    const expected = deriveRestrictedSubstrings(gm.getGrants());
    expect(result).toEqual(expected);
  });

  it('returns fewer entries when grants cover home-dir roots (home-anchored grants)', () => {
    const gm = homeAnchoredGM();
    const result = selectRestrictedSubstrings(gm, false, deriveRestrictedSubstrings, headlessFloor);
    const floor = buildSensitiveRootCandidates();
    // Home-anchored grants drop home-relative roots; result must be a strict subset.
    expect(result.length).toBeLessThan(floor.length);
  });

  it('contains ~/.gnupg when narrow grants do not cover it', () => {
    const gm = narrowGM();
    const result = selectRestrictedSubstrings(gm, false, deriveRestrictedSubstrings, headlessFloor);
    const gpgRoot = resolve(HOME, '.gnupg');
    expect(result.some((r) => r === gpgRoot || r.startsWith(gpgRoot))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Headless path: headless=true (regardless of grant-manager presence)
//    → unfiltered builtin floor
// ---------------------------------------------------------------------------

describe('selectRestrictedSubstrings: headless path (headless=true)', () => {
  it('returns the full floor even when a grant manager is wired (headless=true)', () => {
    // Contract: a wired GM on a headless surface must NOT grant-filter. This is the
    // invariant broken before #2302 — do not regress it.
    const gm = homeAnchoredGM();
    const result = selectRestrictedSubstrings(gm, true, deriveRestrictedSubstrings, headlessFloor);
    const floor = buildSensitiveRootCandidates();
    expect(result).toEqual(floor);
  });

  it('returns the full floor when headless=true with narrow grants', () => {
    const gm = narrowGM();
    const result = selectRestrictedSubstrings(gm, true, deriveRestrictedSubstrings, headlessFloor);
    const floor = buildSensitiveRootCandidates();
    expect(result).toEqual(floor);
  });

  it('contains ~/.afk/config (blocked even on headless with home-wide GM)', () => {
    const gm = homeAnchoredGM();
    const result = selectRestrictedSubstrings(gm, true, deriveRestrictedSubstrings, headlessFloor);
    expect(result.some((r) => r.includes('.afk') && r.includes('config'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. No-grant-manager path: grantManager=undefined → headless floor
// ---------------------------------------------------------------------------

describe('selectRestrictedSubstrings: no grant manager (undefined)', () => {
  it('returns the full floor when no grant manager is wired (headless=false)', () => {
    // Contract: absence of a grant manager → headless floor, regardless of
    // the headless flag value. The `headless` computation in the factory already
    // sets headless=true when GM is undefined, so this is a belt-and-suspenders
    // test for the routing invariant.
    const result = selectRestrictedSubstrings(undefined, false, deriveRestrictedSubstrings, headlessFloor);
    const floor = buildSensitiveRootCandidates();
    expect(result).toEqual(floor);
  });

  it('returns the full floor when no grant manager and headless=true', () => {
    const result = selectRestrictedSubstrings(undefined, true, deriveRestrictedSubstrings, headlessFloor);
    const floor = buildSensitiveRootCandidates();
    expect(result).toEqual(floor);
  });
});

// ---------------------------------------------------------------------------
// 4. Factory callback wiring: createBashRestrictionHook passes
//    deriveRestrictedSubstrings and headlessRestrictedSubstrings in the correct
//    order to selectRestrictedSubstrings.
// ---------------------------------------------------------------------------

describe('createBashRestrictionHook: callback wiring (deriveRestrictedSubstrings vs headlessRestrictedSubstrings)', () => {
  /**
   * With home-anchored grants on an interactive surface, deriveRestrictedSubstrings
   * drops all home-relative credential roots (e.g. ~/.gnupg). If the factory
   * accidentally passes headlessRestrictedSubstrings as the deriveInteractive
   * callback, the full unfiltered floor is used instead — ~/.gnupg is in the set —
   * and the command is blocked. This test therefore fails when the two callbacks
   * are swapped in the factory.
   */
  it('allows a home-dir command on interactive surface with home-anchored grants (deriveRestrictedSubstrings grant-filters)', () => {
    const hook = createBashRestrictionHook();
    const gm = homeAnchoredGM();
    const gpgRoot = resolve(HOME, '.gnupg');

    // Pre-condition: ~/.gnupg must be in the unfiltered floor so the test is meaningful.
    const floor = buildSensitiveRootCandidates();
    expect(floor.some((r) => r === gpgRoot || gpgRoot.startsWith(r))).toBe(true);

    // Pre-condition: home-anchored grants must drop ~/.gnupg from the interactive set.
    const interactive = deriveRestrictedSubstrings(gm.getGrants());
    expect(interactive.some((r) => r === gpgRoot || gpgRoot.startsWith(r))).toBe(false);

    // Factory contract: interactive surface (grantManager set, nonInteractive not set)
    // with home-anchored grants → grant-filtered set → ~/.gnupg dropped → not blocked.
    const hookCtx: PreToolUseContext = {
      event: 'PreToolUse',
      toolName: 'bash',
      input: { command: `ls ${gpgRoot}` },
      grantManager: gm,
    };
    const result = hook(hookCtx);
    // If deriveRestrictedSubstrings and headlessRestrictedSubstrings were swapped,
    // the headless floor (which includes ~/.gnupg) would be used here and the decision
    // would be 'block', failing this assertion.
    expect(result.decision).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. Routing invariant: output matches the pre-extraction inline exactly
// ---------------------------------------------------------------------------

describe('selectRestrictedSubstrings: matches pre-extraction inline (routing equivalence)', () => {
  it.each([
    ['interactive, narrow GM', narrowGM(), false],
    ['interactive, home-anchored GM', homeAnchoredGM(), false],
    ['headless, narrow GM', narrowGM(), true],
    ['headless, home-anchored GM', homeAnchoredGM(), true],
  ] as [string, GrantManager, boolean][])(
    '%s: result equals inline expression',
    (_label, gm, headless) => {
      // Pre-extraction inline:
      //   grantManager !== undefined && !headless
      //     ? deriveRestrictedSubstrings(grantManager.getGrants())
      //     : headlessRestrictedSubstrings()
      const expected =
        gm !== undefined && !headless
          ? deriveRestrictedSubstrings(gm.getGrants())
          : buildSensitiveRootCandidates();
      const result = selectRestrictedSubstrings(gm, headless, deriveRestrictedSubstrings, headlessFloor);
      expect(result).toEqual(expected);
    },
  );

  it('no-GM case matches inline expression', () => {
    // headless is irrelevant when GM is undefined — the inline falls to the headless branch.
    const expected = buildSensitiveRootCandidates();
    expect(selectRestrictedSubstrings(undefined, false, deriveRestrictedSubstrings, headlessFloor)).toEqual(expected);
    expect(selectRestrictedSubstrings(undefined, true, deriveRestrictedSubstrings, headlessFloor)).toEqual(expected);
  });
});
