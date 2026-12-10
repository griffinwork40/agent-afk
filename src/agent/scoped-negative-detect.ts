/**
 * Scoped-negative Stop hook (issue #5524).
 *
 * Prevents a turn from closing with an unqualified negative-existence claim
 * ("never run", "was not done", "doesn't exist", "no prior", "were not run")
 * when no scope-establishing evidence tool was called this turn.
 * Opt-in via `AFK_SCOPED_NEGATIVE_GATE=1`.
 *
 * ## Trigger condition
 *
 * Fires when ALL of the following hold:
 *   1. `AFK_SCOPED_NEGATIVE_GATE=1`.
 *   2. The turn is not a continuation (stopHookActive is falsy) — fires at
 *      most once per turn.
 *   3. The turn is not a subagent (parentSessionId is absent).
 *   4. The assistant text contains at least one negative-existence phrase.
 *   5. The turn's successful tool calls contain none of the evidence tools
 *      that establish the scope of the search.
 *
 * ## Rationale
 *
 * Prompt-level guidance ("finding no record does not show that something never
 * happened") already existed and was ignored in the motivating incident (issue
 * #5524). A mechanical check at turn-close provides a second enforcement layer
 * that does not depend on model compliance.
 *
 * ## Known limitations (issue #5524)
 *
 * - Regex detection is brittle: paraphrases ("the code only handles floor
 *   tasks") and implicit negatives are missed; quoted text or hedged language
 *   may produce false positives.
 * - Adds one correction round-trip on turns that were otherwise complete.
 * - Cannot detect all forms of negative claims.
 *
 * ## Design choices
 *
 * - Pure regex + tool-name list: deterministic, no network call, no LLM call.
 *   Jev is a possible future upgrade (noted in issue body).
 * - `injectContext` (not `block`): the agent gets one continuation round to
 *   run the verification step; if it already did, it explains and closes cleanly.
 * - Never hard-fails: all errors are swallowed; the hook is always a no-op
 *   on error (fail-open).
 *
 * @module agent/scoped-negative-detect
 */

import type { HookContext, HookDecision, HookHandler } from './hooks.js';
import { env } from '../config/env.js';
import { debugLog } from '../utils/debug.js';

// ─── Negative-existence phrase patterns ──────────────────────────────────────

/**
 * Phrases indicating an unqualified negative-existence claim.
 * Each regex uses the `i` flag for case-insensitivity and does NOT use `g`
 * (we only need a boolean hit, not all matches).
 *
 * Invariant: keep these conservative — false silence is cheap; false alarms
 * train users to ignore the hook. Add patterns only when a new phrase class
 * is confirmed to be a problem (postmortems / session telemetry).
 */
const NEGATIVE_EXISTENCE_PATTERNS: readonly RegExp[] = [
  // "never run" / "never ran" / "never been run"
  /\bnever\s+(?:been\s+)?r(?:un|an)\b/i,
  // "was not done" / "were not done" / "has not been done" / "have not been done"
  /\b(?:was|were|has|have)\s+not\s+(?:been\s+)?done\b/i,
  // "do not exist" / "does not exist" / "did not exist"
  /\bdo(?:es)?\s+not\s+exist\b/i,
  /\bdoesn'?t\s+exist\b/i,
  /\bdid\s+not\s+exist\b/i,
  /\bdidn'?t\s+exist\b/i,
  // "no prior <runs|sessions|work|record|evidence|history>"
  /\bno\s+prior\s+(?:run|session|work|record|evidence|history|attempt|result)s?\b/i,
  // "were not run" / "was not run" / "has not been run" / "have not been run"
  /\b(?:was|were|has|have)\s+not\s+(?:been\s+)?run\b/i,
  // "no record of" (matches "no record of X being done")
  /\bno\s+record\s+of\b/i,
  // "has never" / "have never" / "had never"
  /\b(?:has|have|had)\s+never\b/i,
  // "nothing was run" / "nothing has been run"
  /\bnothing\s+(?:was|has\s+been)\s+run\b/i,
  // "no <X> tasks were run" / "no <X> tests were run"
  /\bno\s+\w+\s+(?:tasks?|tests?|runs?|jobs?|sessions?)\s+(?:were|was|have\s+been|has\s+been)\s+run\b/i,
];

/**
 * True when the assistant text contains at least one negative-existence phrase.
 * Pure function — no I/O.
 */
export function hasNegativeExistencePhrase(text: string): boolean {
  return NEGATIVE_EXISTENCE_PATTERNS.some((re) => re.test(text));
}

// ─── Evidence tool names ──────────────────────────────────────────────────────

/**
 * Tool names whose successful execution establishes the scope of a search,
 * i.e. evidence that the agent actually checked before making the claim.
 * A successful call to any of these suppresses the hook.
 *
 * Invariant: extend rather than replace. A missing entry means the hook fires
 * when it shouldn't; an extra entry means it stays silent on a genuinely
 * unscoped negative claim.
 */
export const EVIDENCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Cross-session memory search
  'memory_search',
  // Witness / session search
  'search_witness',
  // Filesystem existence checks
  'glob',
  'list_directory',
  // Git history check
  'bash',
  // General file reading establishes content exists / doesn't
  'read_file',
  'grep',
]);

/**
 * True when `successfulToolNames` contains at least one evidence tool.
 * Pure function — no I/O.
 */
export function hasEvidenceToolCall(successfulToolNames: readonly string[]): boolean {
  return successfulToolNames.some((name) => EVIDENCE_TOOL_NAMES.has(name));
}

// ─── Correction message ───────────────────────────────────────────────────────

const CORRECTION =
  '[scoped-negative-gate] This turn asserted a negative-existence claim ' +
  '("never run", "was not done", "doesn\'t exist", "no prior", or similar) ' +
  'without first running a scope-establishing check. Before closing, verify ' +
  'the claim by checking at least one of:\n\n' +
  '  1. **memory_search** — search cross-session memory for prior runs, ' +
  'sessions, or records related to the claim.\n' +
  '  2. **search_witness** — search witness traces across recent sessions ' +
  'for tool calls or events matching the claimed absence.\n' +
  '  3. **glob / list_directory** — check whether the referenced files, ' +
  'directories, or result artifacts actually exist on disk.\n' +
  '  4. **bash (git log)** — inspect git history for commits, branches, or ' +
  'tags that would contradict the claim.\n\n' +
  'Qualify the negative claim with the scope actually checked — e.g. ' +
  '"I found no record in the last 20 sessions" rather than ' +
  '"this was never done." If the check is infeasible (no access, already ' +
  'verified, or cost exceeds value), state that explicitly with the scope ' +
  'limitation rather than leaving the claim unqualified.';

// ─── Stop hook ────────────────────────────────────────────────────────────────

/**
 * Build a `Stop` hook handler that detects unqualified negative-existence
 * claims and injects a scope-verification correction into the next turn.
 *
 * Opt-in: reads `AFK_SCOPED_NEGATIVE_GATE` on every invocation (lazy env
 * read, consistent with env.ts design; tests can mutate `process.env` freely).
 *
 * Fires at most once per turn: the hook returns `{}` when `stopHookActive`
 * is truthy (the continuation round is already running). Never blocks; never
 * throws. Fails open on any error.
 *
 * @param deps - Optional overrides for unit tests (env getter).
 */
export function createScopedNegativeDetectHook(deps?: {
  isEnabled?: () => boolean;
}): HookHandler {
  const isEnabled = deps?.isEnabled ?? (() => env.AFK_SCOPED_NEGATIVE_GATE === '1');

  return (context: HookContext): HookDecision => {
    try {
      if (context.event !== 'Stop') return {};
      if (!isEnabled()) return {};
      // Skip subagent turns — only top-level sessions get the gate.
      if (context.parentSessionId) return {};
      // Fire at most once per turn — continuation rounds are already running
      // the verification step; let them proceed.
      if (context.stopHookActive) return {};

      const text = context.assistantText ?? '';
      if (!hasNegativeExistencePhrase(text)) return {};

      const toolNames = context.successfulToolNames ?? [];
      if (hasEvidenceToolCall(toolNames)) return {};

      debugLog('[scoped-negative-gate] negative-existence phrase found, no evidence tool call', {
        sessionId: context.sessionId,
        continuation: context.continuation,
      });

      return { injectContext: CORRECTION };
    } catch {
      // Fail open: a bug in the hook must never disrupt a turn.
      return {};
    }
  };
}
