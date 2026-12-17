/**
 * Unit tests for {@link createScopedNegativeDetectHook}.
 *
 * Coverage targets:
 *   - Hook fires on negative-existence text with no evidence tool calls.
 *   - Hook does NOT fire when evidence tool calls are present.
 *   - Hook does NOT fire when AFK_SCOPED_NEGATIVE_GATE is off (default).
 *   - Hook fires only once (does not fire on the continuation round).
 *   - Pure detection helpers: hasNegativeExistencePhrase, hasEvidenceToolCall.
 *
 * @module agent/scoped-negative-detect.test
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  createScopedNegativeDetectHook,
  hasNegativeExistencePhrase,
  hasEvidenceToolCall,
  EVIDENCE_TOOL_NAMES,
} from './scoped-negative-detect.js';
import type { HookDecision, StopContext } from './hooks.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeStopCtx(overrides: Partial<StopContext> = {}): StopContext {
  return {
    event: 'Stop',
    sessionId: 'test-session',
    continuation: 0,
    ...overrides,
  };
}

const NEGATIVE_TEXT =
  'I checked the RESULTS-QWEN4-FLOOR.md file. The 14 hard tasks were never run ' +
  'for Qwen4. There is no prior record of these tasks being executed. ' +
  'The qwen4-hard runs were not done.';

const CLEAN_TEXT =
  'I fixed the off-by-one in src/scheduler.ts. All tests pass. Done.';

// ─── hasNegativeExistencePhrase ───────────────────────────────────────────────

describe('hasNegativeExistencePhrase', () => {
  it('matches "never run"', () => {
    expect(hasNegativeExistencePhrase('the tasks were never run')).toBe(true);
  });

  it('matches "never ran"', () => {
    expect(hasNegativeExistencePhrase('those tests never ran')).toBe(true);
  });

  it('matches "never been run"', () => {
    expect(hasNegativeExistencePhrase('this has never been run before')).toBe(true);
  });

  it('matches "was not done"', () => {
    expect(hasNegativeExistencePhrase('the work was not done')).toBe(true);
  });

  it('matches "were not done"', () => {
    expect(hasNegativeExistencePhrase('the evaluations were not done')).toBe(true);
  });

  it('matches "has not been done"', () => {
    expect(hasNegativeExistencePhrase('this has not been done yet')).toBe(true);
  });

  it('matches "doesn\'t exist"', () => {
    expect(hasNegativeExistencePhrase("the directory doesn't exist")).toBe(true);
  });

  it('matches "does not exist"', () => {
    expect(hasNegativeExistencePhrase('the file does not exist')).toBe(true);
  });

  it('matches "do not exist" (plural — previously undetected)', () => {
    expect(hasNegativeExistencePhrase('these files do not exist')).toBe(true);
  });

  it('matches "did not exist"', () => {
    expect(hasNegativeExistencePhrase('the branch did not exist')).toBe(true);
  });

  it('matches "no prior runs"', () => {
    expect(hasNegativeExistencePhrase('there are no prior runs')).toBe(true);
  });

  it('matches "no prior sessions"', () => {
    expect(hasNegativeExistencePhrase('no prior sessions found')).toBe(true);
  });

  it('matches "no prior record"', () => {
    expect(hasNegativeExistencePhrase('there is no prior record of this')).toBe(true);
  });

  it('matches "were not run"', () => {
    expect(hasNegativeExistencePhrase('the tasks were not run')).toBe(true);
  });

  it('matches "was not run"', () => {
    expect(hasNegativeExistencePhrase('the job was not run')).toBe(true);
  });

  it('matches "no record of"', () => {
    expect(hasNegativeExistencePhrase('there is no record of this being done')).toBe(true);
  });

  it('matches "has never"', () => {
    expect(hasNegativeExistencePhrase('this feature has never been tested')).toBe(true);
  });

  it('matches "have never"', () => {
    expect(hasNegativeExistencePhrase('these tests have never passed')).toBe(true);
  });

  it('matches compound: "no hard tasks were run"', () => {
    expect(hasNegativeExistencePhrase('no hard tasks were run for Qwen4')).toBe(true);
  });

  it('does not match clean text with no negative-existence phrases', () => {
    expect(hasNegativeExistencePhrase(CLEAN_TEXT)).toBe(false);
  });

  it('does not match empty string', () => {
    expect(hasNegativeExistencePhrase('')).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(hasNegativeExistencePhrase('THE TASKS WERE NEVER RUN')).toBe(true);
    expect(hasNegativeExistencePhrase('NO PRIOR RECORD')).toBe(true);
  });

  it('does not match "run" in unrelated context', () => {
    // "I will run the tests" — future tense, not a negative claim
    expect(hasNegativeExistencePhrase('I will run the tests now.')).toBe(false);
  });

  it('does not match "doe not exist" (spurious partial-word match regression)', () => {
    // "doe" fails because "e" is neither "es" nor whitespace — the alternation (?:es)? requires
    // exactly that suffix, so "doe" never matches the \bdo(?:es)? prefix.
    expect(hasNegativeExistencePhrase('doe not exist')).toBe(false);
  });

  it('does not match "undoes not exist" (leading word-boundary regression)', () => {
    // \b before "do" prevents matching mid-word; "undoes" must not trigger the pattern.
    expect(hasNegativeExistencePhrase('undoes not exist')).toBe(false);
  });
});

// ─── hasEvidenceToolCall ──────────────────────────────────────────────────────

describe('hasEvidenceToolCall', () => {
  it('returns true when "memory_search" is in the list', () => {
    expect(hasEvidenceToolCall(['memory_search'])).toBe(true);
  });

  it('returns true when "search_witness" is in the list', () => {
    expect(hasEvidenceToolCall(['search_witness'])).toBe(true);
  });

  it('returns true when "glob" is in the list', () => {
    expect(hasEvidenceToolCall(['glob'])).toBe(true);
  });

  it('returns true when "list_directory" is in the list', () => {
    expect(hasEvidenceToolCall(['list_directory'])).toBe(true);
  });

  it('returns true when "bash" is in the list', () => {
    expect(hasEvidenceToolCall(['bash'])).toBe(true);
  });

  it('returns true for every known evidence tool', () => {
    for (const name of EVIDENCE_TOOL_NAMES) {
      expect(hasEvidenceToolCall([name])).toBe(true);
    }
  });

  it('returns false for non-evidence tools only', () => {
    expect(hasEvidenceToolCall(['edit_file', 'write_file', 'agent'])).toBe(false);
  });

  it('returns false for empty list', () => {
    expect(hasEvidenceToolCall([])).toBe(false);
  });
});

// ─── createScopedNegativeDetectHook ──────────────────────────────────────────

describe('createScopedNegativeDetectHook', () => {
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env['AFK_SCOPED_NEGATIVE_GATE'];
  });

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env['AFK_SCOPED_NEGATIVE_GATE'];
    } else {
      process.env['AFK_SCOPED_NEGATIVE_GATE'] = savedEnv;
    }
  });

  // ── Flag off (default) ──────────────────────────────────────────────────

  it('does not fire when the flag is off (default)', () => {
    delete process.env['AFK_SCOPED_NEGATIVE_GATE'];
    const hook = createScopedNegativeDetectHook();
    const ctx = makeStopCtx({ assistantText: NEGATIVE_TEXT, successfulToolNames: [] });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('does not fire when the flag is 0', () => {
    process.env['AFK_SCOPED_NEGATIVE_GATE'] = '0';
    const hook = createScopedNegativeDetectHook();
    const ctx = makeStopCtx({ assistantText: NEGATIVE_TEXT, successfulToolNames: [] });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  // ── Flag on ───────────────────────────────────────────────────────────────

  it('fires with injectContext when negative-existence text and no evidence tools', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({ assistantText: NEGATIVE_TEXT, successfulToolNames: [] });
    const result = hook(ctx) as HookDecision;
    expect(result).toHaveProperty('injectContext');
    expect(typeof result.injectContext).toBe('string');
    expect(result.injectContext).toMatch(/scoped-negative-gate/i);
  });

  it('correction message mentions memory_search', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({ assistantText: NEGATIVE_TEXT, successfulToolNames: [] });
    const result = hook(ctx) as HookDecision;
    expect(result.injectContext).toMatch(/memory_search/i);
  });

  it('correction message mentions search_witness', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({ assistantText: NEGATIVE_TEXT, successfulToolNames: [] });
    const result = hook(ctx) as HookDecision;
    expect(result.injectContext).toMatch(/search_witness/i);
  });

  it('does not fire when memory_search was called', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({
      assistantText: NEGATIVE_TEXT,
      successfulToolNames: ['memory_search'],
    });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('does not fire when glob was called', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({
      assistantText: NEGATIVE_TEXT,
      successfulToolNames: ['glob'],
    });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('does not fire when list_directory was called', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({
      assistantText: NEGATIVE_TEXT,
      successfulToolNames: ['list_directory'],
    });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('does not fire when search_witness was called', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({
      assistantText: NEGATIVE_TEXT,
      successfulToolNames: ['search_witness'],
    });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('does not fire when clean text (no negative-existence phrases)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({ assistantText: CLEAN_TEXT, successfulToolNames: [] });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('does not fire when the event is not Stop', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = { event: 'SessionEnd' as const, sessionId: 'test' };
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  // ── Fires only once (continuation guard) ──────────────────────────────────

  it('does not fire on the continuation round (stopHookActive=true)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({
      assistantText: NEGATIVE_TEXT,
      successfulToolNames: [],
      stopHookActive: true,
      continuation: 1,
    });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('fires on the first dispatch (continuation=0, stopHookActive absent)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({
      assistantText: NEGATIVE_TEXT,
      successfulToolNames: [],
      continuation: 0,
    });
    const result = hook(ctx);
    expect(result).toHaveProperty('injectContext');
  });

  // ── Subagent guard ────────────────────────────────────────────────────────

  it('does not fire for subagent turns (parentSessionId set)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({
      assistantText: NEGATIVE_TEXT,
      successfulToolNames: [],
      parentSessionId: 'parent-123',
    });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  // ── Missing assistantText (graceful fallback) ─────────────────────────────

  it('returns {} when assistantText is absent (no false trigger)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const ctx = makeStopCtx({ successfulToolNames: [] });
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  // ── Issue reproduction: the motivating incident ───────────────────────────

  it('reproduces the motivating case (Qwen4 hard tasks)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const motivatingText =
      'I read RESULTS-QWEN4-FLOOR.md. The 14 hard tasks were never run for ' +
      "Qwen4. There is no prior record of these tasks being executed. Done.";
    const ctx = makeStopCtx({
      assistantText: motivatingText,
      successfulToolNames: ['read_file'], // only read the results file, no scope check
    });
    // read_file IS in EVIDENCE_TOOL_NAMES, so the hook does not fire —
    // the agent at least read a file. This is intentional: the gate fires only
    // when NO evidence tool at all was run. If read_file was used, the agent
    // has some basis even if incomplete.
    const result = hook(ctx);
    expect(result).toEqual({});
  });

  it('fires when the agent made no tool calls at all (pure hallucination risk)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const motivatingText =
      'The 14 hard tasks were never run for Qwen4. ' +
      'There is no prior record of these tasks being executed.';
    const ctx = makeStopCtx({
      assistantText: motivatingText,
      successfulToolNames: [], // zero tool calls this turn
    });
    const result = hook(ctx) as HookDecision;
    expect(result).toHaveProperty('injectContext');
    expect(result.injectContext).toMatch(/qualify the negative claim/i);
  });

  it('does NOT fire when memory_search was run (scope established)', () => {
    const hook = createScopedNegativeDetectHook({ isEnabled: () => true });
    const motivatingText =
      "I searched memory and found no prior record of the Qwen4 hard tasks " +
      "being run. The tasks were not done based on the memory search.";
    const ctx = makeStopCtx({
      assistantText: motivatingText,
      successfulToolNames: ['memory_search', 'read_file'],
    });
    const result = hook(ctx);
    expect(result).toEqual({});
  });
});
