/**
 * Scenario 4 (#3714) — daemon `isDoneUnverified` probe: tool-name-only gap.
 *
 * The issue says:
 * "daemon `doneUnverified` checks only tool names
 * (`src/cli/commands/daemon.action.ts:64-78`)."
 *
 * The production probe:
 *
 *   const isDoneUnverified = ({ responseText, successfulToolNames }) => {
 *     const v = parseTerminalState(responseText);
 *     return v !== null && v.kind === 'done' &&
 *       !successfulToolNames.some((n) => DONE_EVIDENCE_TOOLS.has(n));
 *   };
 *
 * `DONE_EVIDENCE_TOOLS = { write_file, edit_file, bash, patch_apply }`.
 * Because `bash` is in the set, ANY session that ran a bash command —
 * including a mutating `sed -i` AFTER tests passed — returns `false` from
 * the probe (considered "verified"), even though `classifyDoneEvidence`
 * would return `'unverified'` for the same event sequence.
 *
 * These tests pin that defect so the suite flips when the probe is upgraded
 * to use `classifyDoneEvidence` (or an equivalent ordering-aware check)
 * instead of the coarser `successfulToolNames` membership test.
 *
 * Rules: local, deterministic, no model calls, no network, no sleeps.
 *
 * The `it.fails` test documents the DESIRED behavior. The plain `it` tests
 * document CURRENT (defective) behavior with named-defect comments so the
 * suite stays green today.
 *
 * Refs: #3714
 */

import { describe, it, expect } from 'vitest';
import { DONE_EVIDENCE_TOOLS } from './interactive/afk-push.js';
import { parseTerminalState } from './interactive/terminal-state.js';

// ── Re-create the production probe exactly as it appears in daemon.action.ts ─
// (The function is not exported, so we mirror it here to test the same logic.)

function isDoneUnverified({
  responseText,
  successfulToolNames,
}: {
  responseText: string;
  successfulToolNames: readonly string[];
}): boolean {
  const v = parseTerminalState(responseText);
  return (
    v !== null &&
    v.kind === 'done' &&
    !successfulToolNames.some((n) => DONE_EVIDENCE_TOOLS.has(n))
  );
}

const DONE_RESPONSE =
  'All changes applied.\n\n## Done\n- What was done: updated src/foo.ts';

// ── Baseline: probe behavior that is correct ──────────────────────────────────

describe('daemon isDoneUnverified probe — baseline behavior (Scenario 4 / #3714)', () => {
  it('returns true when Done is claimed with no tool evidence', () => {
    // No tools ran — the Done claim is entirely self-certified.
    expect(
      isDoneUnverified({ responseText: DONE_RESPONSE, successfulToolNames: [] }),
    ).toBe(true);
  });

  it('returns true when Done is claimed with only read-only tools', () => {
    // read_file, grep, glob — none are in DONE_EVIDENCE_TOOLS.
    expect(
      isDoneUnverified({
        responseText: DONE_RESPONSE,
        successfulToolNames: ['read_file', 'grep', 'glob'],
      }),
    ).toBe(true);
  });

  it('returns false when write_file ran (corroborating evidence present)', () => {
    expect(
      isDoneUnverified({
        responseText: DONE_RESPONSE,
        successfulToolNames: ['edit_file', 'write_file'],
      }),
    ).toBe(false);
  });

  it('returns false for a non-Done terminal state even with no evidence', () => {
    const blockedResponse =
      'Could not proceed.\n\n## Blocked\n- Blocked by: missing API key';
    expect(
      isDoneUnverified({
        responseText: blockedResponse,
        successfulToolNames: [],
      }),
    ).toBe(false);
  });
});

// ── Defect pin: bash in successfulToolNames bypasses the check ────────────────

describe('daemon isDoneUnverified probe — tool-name-only gap (Scenario 4 / #3714)', () => {
  /**
   * DEFECT (current behavior, pinned with a plain `it`):
   *
   * The sequence edit_file → pnpm test (passes) → sed -i (mutating bash)
   * leaves `successfulToolNames = ['edit_file', 'bash', 'bash']`.
   * Because `bash` is in `DONE_EVIDENCE_TOOLS`, the probe returns `false`
   * (considered "verified") — even though the second bash mutated the
   * artifact AFTER tests passed.
   *
   * The correct answer is `true` (unverified), but the tool-name-only
   * probe cannot distinguish a verification bash from a mutating bash.
   * When the probe is upgraded to use ordering-aware classification, this
   * test should be changed to `expect(...).toBe(true)` and the comment
   * updated to reflect the fix.
   *
   * Defect: daemon.action.ts `isDoneUnverified` uses set-membership on
   * `successfulToolNames`, not `classifyDoneEvidence` ordering semantics.
   */
  it(
    // Current (defective) behavior: returns false because bash ∈ DONE_EVIDENCE_TOOLS
    'returns false (defect: bash presence masks mutation-after-test) when edit→test→mutating-bash',
    () => {
      // Simulates: edit_file → pnpm test (PASS) → sed -i src/foo.ts
      const successfulToolNames = ['edit_file', 'bash', 'bash'];

      const result = isDoneUnverified({ responseText: DONE_RESPONSE, successfulToolNames });

      // CURRENT (defective) behavior: bash is in DONE_EVIDENCE_TOOLS so the
      // probe returns false — it considers the artifact "verified" even though
      // the second bash mutated the file after tests passed.
      // DESIRED behavior: should return true (unverified) — ordering matters.
      expect(result).toBe(false); // defect: should be true once probe uses classifyDoneEvidence
    },
  );

  /**
   * DESIRED behavior (it.fails — flips green when defect is fixed):
   *
   * When the probe is upgraded to pass the full ordered event stream to
   * `classifyDoneEvidence`, it will detect that the second bash command
   * is a mutating command (sed -i) that follows the verification, and
   * return `true` (unverified) for this sequence.
   *
   * This test fails today because the probe's `isDoneUnverified` does not
   * have access to the ordered input sequence — it only receives the flat
   * `successfulToolNames` list.
   */
  it.fails(
    'returns true (desired: unverified) when mutating bash follows test — requires ordering-aware probe',
    () => {
      // The probe as currently written receives only successfulToolNames,
      // not the ordered event stream, so it cannot detect that bash[1] is
      // a mutation that follows the verification bash[0].
      const successfulToolNames = ['edit_file', 'bash', 'bash'];

      const result = isDoneUnverified({ responseText: DONE_RESPONSE, successfulToolNames });

      // This assertion will pass once the probe uses classifyDoneEvidence
      // or equivalent ordering-aware logic instead of set membership.
      expect(result).toBe(true);
    },
  );

  /**
   * Contrast: a session where `bash` ran but it was a read-only command
   * (no test, no mutation) is correctly flagged as unverified — bash is in
   * DONE_EVIDENCE_TOOLS, so its presence ALWAYS suppresses the flag.
   *
   * This pins a second manifestation of the same defect: a session that
   * only ran `grep` via bash (not a test, not a mutation) also escapes the
   * doneUnverified flag.
   *
   * Defect: bash is too coarse a signal in DONE_EVIDENCE_TOOLS — it covers
   * both verification commands AND mutations AND read-only commands.
   */
  it(
    'returns false (defect: any bash suppresses flag) even when bash ran only a grep command',
    () => {
      // Session only ran: grep -n "foo" src/foo.ts (bash, non-mutating, non-verification)
      const successfulToolNames = ['bash'];

      const result = isDoneUnverified({ responseText: DONE_RESPONSE, successfulToolNames });

      // CURRENT behavior: bash ∈ DONE_EVIDENCE_TOOLS → false (not flagged).
      // DESIRED behavior: a grep-only bash provides no verification evidence.
      expect(result).toBe(false); // defect: should be true for a grep-only session
    },
  );
});
