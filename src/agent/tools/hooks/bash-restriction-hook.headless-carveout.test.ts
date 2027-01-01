/**
 * Characterization (golden / equivalence) tests for the headless carve-out
 * precomputation (`scrub`/`scanned`) extracted into `computeScanned` (#3847).
 *
 * Purpose:
 *   These tests pin the **current allow/deny outcomes** produced by the
 *   `scrub`/`scanned` precomputation BEFORE it is moved from the factory in
 *   `createBashRestrictionHook` into `computeScanned` in
 *   `bash-restriction-hook.policy.ts`. They must pass identically before and
 *   after the migration; any divergence indicates a behaviour change that must
 *   be investigated before merging.
 *
 * Invariants (load-bearing — do not weaken):
 *   1. On interactive surfaces (`headless=false`) with a provably read-only
 *      command, exact-file carve-outs (`~/.afk/config/mcp.json`, etc.) are
 *      scrubbed from the scanned string so a legitimate `cat mcp.json` does
 *      not trip the enclosing `~/.afk/config` root.
 *   2. On interactive surfaces with a command that is NOT provably read-only,
 *      the carve-outs are left in the scanned string (unscrubbed) — a write
 *      naming a carve-out must still be blocked by the enclosing root.
 *   3. On headless surfaces (`headless=true`) the carve-outs are NEVER
 *      scrubbed, regardless of what the command does. Bash cannot distinguish
 *      read from write, and writing `mcp.json` / `schedules.json` plants an
 *      MCP server or daemon task.
 *   4. `~` and `$HOME` are normalized to the real home dir in every case.
 *   5. The gate reads the RAW command for `isProvablyReadOnly`; normalisation
 *      cannot hide a redirect from the gate.
 *
 * Scope: `computeScanned` only — the resulting string's effect on the
 * allow/deny outcome is covered by `bash-restriction-hook.readonly-gate.test.ts`
 * and `bash-restriction-hook.check2-policy.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { homedir } from 'os';
import { resolve } from 'path';

import { createBashRestrictionHook } from './bash-restriction-hook.js';
import { _resetReadDenylistCacheForTests } from '../handlers/read-denylist.js';
import { resetAfkHomeWarnLatchForTests } from '../afk-home-warn.js';
import type { GrantManager } from '../grant-manager.js';
import type { PreToolUseContext } from '../../hooks.js';

const HOME = homedir();
const MCP_JSON = `${HOME}/.afk/config/mcp.json`;
const SCHEDULES_JSON = `${HOME}/.afk/config/schedules.json`;
const AFK_CONFIG = `${HOME}/.afk/config`;

afterEach(() => {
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

/** Interactive context — grant manager wired, nonInteractive absent. */
function iCtx(command: string): PreToolUseContext {
  return { event: 'PreToolUse', toolName: 'bash', input: { command }, grantManager: narrowGM() };
}

/** Headless context — nonInteractive=true with a wired grant manager (production shape). */
function hCtx(command: string): PreToolUseContext {
  return {
    event: 'PreToolUse',
    toolName: 'bash',
    input: { command },
    grantManager: narrowGM(),
    nonInteractive: true,
  };
}

const hook = createBashRestrictionHook();
const decide = (ctx: PreToolUseContext) => hook(ctx).decision;

// ---------------------------------------------------------------------------
// 1. Interactive + read-only command: carve-out scrubbed → allowed
//    Invariant: a provably read-only command naming an exact-file carve-out
//    must NOT be blocked by the enclosing root on interactive surfaces.
// ---------------------------------------------------------------------------

describe('interactive + provably read-only: carve-out scrubbed, enclosing root bypassed', () => {
  it('cat mcp.json (tilde) → allowed', () => {
    expect(decide(iCtx(`cat ~/.afk/config/mcp.json`))).toBeUndefined();
  });

  it('cat mcp.json (absolute) → allowed', () => {
    expect(decide(iCtx(`cat ${MCP_JSON}`))).toBeUndefined();
  });

  it('cat schedules.json (tilde) → allowed', () => {
    expect(decide(iCtx(`cat ~/.afk/config/schedules.json`))).toBeUndefined();
  });

  it('cat schedules.json (absolute) → allowed', () => {
    expect(decide(iCtx(`cat ${SCHEDULES_JSON}`))).toBeUndefined();
  });

  it('cat with $HOME form → allowed', () => {
    expect(decide(iCtx(`cat $HOME/.afk/config/mcp.json`))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. Interactive + NOT read-only command: carve-out unscrubbed → blocked
//    Invariant: writes (tee, cp, echo >, sed -i) naming a carve-out must still
//    be blocked by the enclosing ~/.afk/config root. The scrub is bypassed
//    because isProvablyReadOnly returns false.
// ---------------------------------------------------------------------------

describe('interactive + NOT read-only: carve-out unscrubbed, enclosing root blocks', () => {
  it('tee mcp.json → blocked', () => {
    expect(decide(iCtx(`tee ~/.afk/config/mcp.json < /tmp/x`))).toBe('block');
  });

  it('cp /tmp/x mcp.json → blocked', () => {
    expect(decide(iCtx(`cp /tmp/x ~/.afk/config/mcp.json`))).toBe('block');
  });

  it('echo x > mcp.json → blocked', () => {
    expect(decide(iCtx(`echo x > ~/.afk/config/mcp.json`))).toBe('block');
  });

  it('sed -i mcp.json → blocked', () => {
    expect(decide(iCtx(`sed -i '' 's/a/b/' ~/.afk/config/mcp.json`))).toBe('block');
  });

  it('echo x > schedules.json → blocked', () => {
    expect(decide(iCtx(`echo x > ~/.afk/config/schedules.json`))).toBe('block');
  });

  it('cp /tmp/x schedules.json (absolute) → blocked', () => {
    expect(decide(iCtx(`cp /tmp/x ${SCHEDULES_JSON}`))).toBe('block');
  });

  // Verify the ruleId is stable (denial markers must not change).
  it('blocked command carries stable ruleId', () => {
    const result = hook(iCtx(`tee ${MCP_JSON} < /tmp/x`));
    expect(result.ruleId).toBe('bash-restriction.restricted-path');
  });
});

// ---------------------------------------------------------------------------
// 3. Headless surface: carve-outs NEVER scrubbed regardless of read-only-ness
//    Invariant: `scrub` is `!headless && isProvablyReadOnly(command)`. On
//    headless surfaces `scrub` is always false, so even a provably read-only
//    command naming a carve-out is blocked by the enclosing root.
// ---------------------------------------------------------------------------

describe('headless: carve-outs never scrubbed, all commands blocked', () => {
  it('cat mcp.json on headless → blocked (enclosing root not bypassed)', () => {
    expect(decide(hCtx(`cat ~/.afk/config/mcp.json`))).toBe('block');
  });

  it('cat mcp.json (absolute) on headless → blocked', () => {
    expect(decide(hCtx(`cat ${MCP_JSON}`))).toBe('block');
  });

  it('cat schedules.json on headless → blocked', () => {
    expect(decide(hCtx(`cat ~/.afk/config/schedules.json`))).toBe('block');
  });

  it('tee mcp.json on headless → blocked', () => {
    expect(decide(hCtx(`tee ${MCP_JSON} < /tmp/x`))).toBe('block');
  });

  // Headless block message must not offer interactive escape hatch.
  it('headless block reason does not mention /allow-dir', () => {
    const result = hook(hCtx(`cat ${MCP_JSON}`));
    expect(result.reason).not.toContain('/allow-dir');
  });

  // Stable ruleId on headless too.
  it('headless blocked command carries stable ruleId', () => {
    const result = hook(hCtx(`cat ${MCP_JSON}`));
    expect(result.ruleId).toBe('bash-restriction.restricted-path');
  });
});

// ---------------------------------------------------------------------------
// 4. Enclosing root still blocked on interactive (non-carve-out paths)
//    Invariant: the scrub only applies to exact-file carve-outs. Any command
//    referencing the enclosing ~/.afk/config dir (not an exact carve-out file)
//    is still blocked on interactive surfaces.
// ---------------------------------------------------------------------------

describe('interactive: enclosing root still blocked when no exact-file carve-out matches', () => {
  it('cat ~/.afk/config (directory itself) → blocked', () => {
    expect(decide(iCtx(`cat ${AFK_CONFIG}`))).toBe('block');
  });

  it('ls ~/.afk/config → blocked', () => {
    expect(decide(iCtx(`ls ${AFK_CONFIG}`))).toBe('block');
  });

  it('cat ~/.afk/config/afk.env → blocked', () => {
    // afk.env is NOT a carve-out; the enclosing root blocks it.
    expect(decide(iCtx(`cat ${HOME}/.afk/config/afk.env`))).toBe('block');
  });
});

// ---------------------------------------------------------------------------
// 5. Home normalization: ~ and $HOME are resolved before carve-out scrub
//    Invariant: normalizeHomeRefs runs BEFORE computeScanned's scrub decision,
//    so `~`-spelled and `$HOME`-spelled paths are treated identically.
// ---------------------------------------------------------------------------

describe('home normalization feeds into the scrub decision', () => {
  it('tilde-spelled mcp.json read-only → allowed (interactive)', () => {
    expect(decide(iCtx(`cat ~/.afk/config/mcp.json`))).toBeUndefined();
  });

  it('$HOME-spelled mcp.json read-only → allowed (interactive)', () => {
    expect(decide(iCtx(`cat $HOME/.afk/config/mcp.json`))).toBeUndefined();
  });

  it('absolute mcp.json read-only → allowed (interactive)', () => {
    expect(decide(iCtx(`cat ${MCP_JSON}`))).toBeUndefined();
  });
});
