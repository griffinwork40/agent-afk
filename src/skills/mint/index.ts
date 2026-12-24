/**
 * /mint skill — 8-phase state machine for end-to-end feature delivery.
 *
 * Phases:
 * 1. spec — draft specification from idea
 * 2. research — gather context
 * 3. plan — create implementation plan
 * 4. parallelize — if ≥3 files, dispatch /parallelize skill
 * 5. build — execute implementation (single-lane or wave-based)
 * 6. verify — parallel test + lint + design-review
 * 7. heal — loop /diagnose + fix up to HEAL_ITERATION_CAP iterations
 * 8. ship — summary and optional commit/PR
 *
 * Hard-pause after Phase 1 for user approval unless autoApprove=true.
 *
 * @module skills/mint
 */

import { registerSkill, type SkillExecutionContext, type SkillMetadata } from '../index.js';
import { resolveChildModel, defaultTierModelFallback } from '../../agent/subagent/resolve-child-model.js';
import { setMintModelFallback } from './_phases/model-fallback.js';
import { setMintChildGate } from './_phases/child-gate.js';
import type { IAgentSession } from '../../agent/types.js';
import { runSpecPhase } from './_phases/spec.js';
import { clearMintState, loadMintState, saveMintState } from './state-store.js';
import {
  runPhasesAfterSpec,
  appendHistory,
  assertMintResultShape,
} from './index.pipeline.js';
import type { BuildResult } from './_phases/build.js';
import type { VerifyResult } from './_phases/verify.js';

type MintPhase =
  | 'spec'
  | 'research'
  | 'plan'
  | 'parallelize'
  | 'build'
  | 'verify'
  | 'heal'
  | 'ship';

interface HistoryEntry {
  phase: MintPhase;
  output: string;
  timestamp: number;
}

export interface MintState {
  currentPhase: MintPhase;
  idea: string;
  spec?: string;
  research?: string;
  plan?: string;
  waveOrchestrationPlan?: unknown;
  buildResults?: BuildResult;
  verifyResults?: VerifyResult;
  healIterations: number;
  history: HistoryEntry[];
}

export type MintResult =
  | { paused: true; phase: 'spec'; spec: string; state: MintState; nextStep: string }
  | { paused: true; phase: 'heal-failed'; reason: string; state: MintState; nextStep: string }
  | { completed: true; artifact: string; state: MintState };

export interface MintInput {
  /** New feature idea. Omit when resuming via userApproved. */
  idea?: string;
  autoApprove?: boolean;
  repoPath?: string;
  /** Caller-supplied state. Optional — when absent and userApproved is true, the handler loads the last paused state for this session from disk. */
  resumeFrom?: MintState;
  userApproved?: boolean;
}

/** Matches approval signals: `--continue [approved]` or bare informal approvals (`approve`, `yes`, `lgtm`, `sure`, etc.). */
const CONTINUE_RE = /^\s*(?:--continue(?:\s+(?:approved|yes|y))?|approved?|yes|y|lgtm|sure)\s*$/i;

const RESUME_HINT =
  'To approve and run the rest of the pipeline, say "approve", "yes", "sure", or "lgtm" — or invoke /mint --continue approved. The handler will reload the spec state from disk.';

function parseMintInput(input: unknown): MintInput {
  if (typeof input === 'string') {
    if (CONTINUE_RE.test(input)) {
      return { userApproved: true };
    }
    // Some callers (notably the `skill` tool boundary) serialize an intended
    // structured input — e.g. `{userApproved: true}` — to a JSON string before
    // dispatch. Without this guard, that string falls through to the
    // idea-treatment branch below, the resume gate is skipped, the disk state
    // is wiped by `clearMintState`, and the spec subagent is handed an opaque
    // control-signal token to interpret as a feature idea. Recurse into the
    // object branch when the string parses as a JSON object.
    if (input.length > 1 && input.trimStart().startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(input);
        if (typeof parsed === 'object' && parsed !== null) {
          return parseMintInput(parsed);
        }
      } catch {
        // Not valid JSON — fall through to idea treatment.
      }
    }
    return { idea: input };
  }
  if (typeof input === 'object' && input !== null) {
    const obj = input as Record<string, unknown>;
    const ideaField = typeof obj['idea'] === 'string' ? (obj['idea'] as string) : undefined;
    // `idea` field carrying the continue shorthand is treated as a resume signal — the model
    // may pass the slash arguments verbatim under `idea` instead of as the raw string input.
    if (ideaField !== undefined && CONTINUE_RE.test(ideaField)) {
      return { userApproved: true };
    }
    if ('idea' in obj || 'resumeFrom' in obj || obj['userApproved'] === true) {
      return obj as MintInput;
    }
  }
  throw new Error(
    'mint handler requires input.idea (string), input as string, or {userApproved: true} to resume',
  );
}

/**
 * Forward a `runPhasesAfterSpec` outcome through state-store cleanup and return it.
 * Completed or heal-failed are both terminal for the on-disk state.
 */
function finalizeAfterSpec(sessionId: string, result: MintResult): MintResult {
  assertMintResultShape(result);
  if ('completed' in result || result.phase === 'heal-failed') {
    clearMintState(sessionId);
    // Remove the module-scoped fallbackBySession entry so long-lived daemon
    // processes do not accumulate one entry per completed mint invocation.
    setMintModelFallback(sessionId, undefined);
    setMintChildGate(sessionId, undefined);
  }
  return result;
}

async function handler(
  input: unknown,
  parentSession?: IAgentSession,
  ctx?: SkillExecutionContext,
): Promise<MintResult> {
  const mintInput = parseMintInput(input);

  if (!parentSession?.sessionId) {
    throw new Error('mint handler requires a parent session to fork subagents');
  }
  const parentSessionId = parentSession.sessionId;
  // Tool-use ID of the `skill` ToolCall that invoked this handler. Threaded
  // into every phase so forked subagents nest under the mint skill's
  // tool-lane entry in both the live overlay and the committed scrollback
  // block. See skills/index.ts SkillExecutionContext.callId.
  const skillCallId = ctx?.callId;
  const resolvedPhaseModel = resolveChildModel({
    defaultSubagentModel: ctx?.defaultSubagentModel,
    defaultModel: ctx?.defaultModel,
  }, { withSource: true });
  const defaultSubagentModel = resolvedPhaseModel.model;
  // Every mint phase fork reads this back (see _phases/model-fallback.ts).
  setMintModelFallback(parentSessionId, defaultTierModelFallback(resolvedPhaseModel, ctx?.defaultModel));
  setMintChildGate(parentSessionId, ctx?.childGate); // surface approval gate (_phases/child-gate.ts)

  // Resume path — caller-supplied resumeFrom wins; otherwise reload the last
  // paused state for this session from disk.
  if (mintInput.userApproved) {
    const resumeState = mintInput.resumeFrom ?? loadMintState(parentSessionId);
    if (!resumeState) {
      throw new Error(
        'mint: no paused spec found for this session to continue. Run /mint <idea> first, then /mint --continue approved.',
      );
    }
    try {
      const result = await runPhasesAfterSpec(resumeState, parentSession, skillCallId, defaultSubagentModel, ctx?.dispatchSkill, ctx?.getReadScopeInputs?.(), ctx?.traceWriter, ctx?.workspaceStore, ctx?.delegationBudget);
      return finalizeAfterSpec(parentSessionId, result);
    } finally {
      // Guard: clean up fallbackBySession on throw so daemon processes do not
      // accumulate stale entries. finalizeAfterSpec handles the success path;
      // calling setMintModelFallback(…, undefined) twice is a no-op. (#4203)
      setMintModelFallback(parentSessionId, undefined);
      setMintChildGate(parentSessionId, undefined);
    }
  }

  if (!mintInput.idea) {
    throw new Error(
      'mint: no idea provided. Run /mint <idea> to start, or /mint --continue approved to resume a paused spec.',
    );
  }

  // Fresh idea — drop any stale paused state from a prior run on this session.
  clearMintState(parentSessionId);

  const state: MintState = {
    currentPhase: 'spec',
    idea: mintInput.idea,
    healIterations: 0,
    history: [],
  };

  try {
    state.spec = await runSpecPhase(mintInput.idea, parentSessionId, parentSession.cwd, skillCallId, defaultSubagentModel, undefined, ctx?.traceWriter, ctx?.workspaceStore);
    appendHistory(state, 'spec', state.spec);
  } catch (err) {
    throw new Error(`mint failed at spec: ${err}`);
  }

  if (!mintInput.autoApprove) {
    saveMintState(parentSessionId, state);
    const pausedResult: MintResult = {
      paused: true,
      phase: 'spec',
      spec: state.spec,
      state,
      nextStep: RESUME_HINT,
    };
    assertMintResultShape(pausedResult);
    return pausedResult;
  }

  try {
    const result = await runPhasesAfterSpec(state, parentSession, skillCallId, defaultSubagentModel, ctx?.dispatchSkill, ctx?.getReadScopeInputs?.(), ctx?.traceWriter, ctx?.workspaceStore, ctx?.delegationBudget);
    return finalizeAfterSpec(parentSessionId, result);
  } finally {
    // Guard: clean up fallbackBySession on throw. (#4203)
    setMintModelFallback(parentSessionId, undefined);
    setMintChildGate(parentSessionId, undefined);
  }
}

const mintSkill: SkillMetadata = {
  name: 'mint',
  description:
    'Takes a feature idea or refactor scope and delivers a ship-ready, verified implementation end-to-end',
  handler,
  argumentHint: '<idea> | --continue [approved]',
  whenToUse:
    'When the user wants a feature or refactor delivered end-to-end (spec → research → build → verify) in one ship-ready pass. After the spec phase pauses for approval, resume by invoking mint again with the literal string `"approved"` (or `"yes"`, `"lgtm"`, `"--continue approved"`) as the arguments. Equivalent JSON forms `{"userApproved": true}` and `{"idea": "approved"}` are also accepted. The handler reloads the spec state from disk and runs phases 2–8.',
  flags: ['--continue'],
  category: 'Build & ship',
};

registerSkill(mintSkill);

export { mintSkill };
