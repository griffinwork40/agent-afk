/**
 * Post-spec pipeline for the /mint skill (phases 2–8).
 *
 * Extracted from index.ts to stay under the 350-code-line ceiling.
 * index.ts owns the public surface (types, handler, skill registration);
 * this file owns the pipeline execution and its named helper steps.
 *
 * Phases executed here:
 * 2. research — gather context
 * 3. plan — create implementation plan
 * 4. parallelize — if ≥3 files, dispatch /parallelize skill
 * 5. build — execute implementation (single-lane or wave-based)
 * 6. verify — parallel test + lint + design-review
 * 7. heal — loop /diagnose + fix up to HEAL_ITERATION_CAP iterations
 * 8. ship — summary and optional commit/PR
 *
 * @module skills/mint/index.pipeline
 */

import type { AgentModelInput, IAgentSession } from '../../agent/types.js';
import type { TraceSink } from '../../agent/trace/index.js';
import type { WorkspaceStore } from '../../agent/workspace/index.js';
import type { DelegationBudget } from '../../agent/tools/delegation-budget.js';
import {
  resolveChildManagerReadRoots,
  type ReadScopeInputs,
} from '../../agent/subagent-read-scope.js';
import { runResearchPhase } from './_phases/research.js';
import { runPlanPhase } from './_phases/plan.js';
import {
  runParallelizeDispatch,
  type ParallelizeDispatchResult,
} from './_phases/parallelize-dispatch.js';
import { appendRoutingDecision } from '../../agent/routing-telemetry.js';
import { runBuildPhase } from './_phases/build.js';
import { runVerifyPhase } from './_phases/verify.js';
import { runHealPhase } from './_phases/heal.js';
import { runShipPhase } from './_phases/ship.js';
import type { MintState, MintResult } from './index.js';

/** Maximum heal iterations before surfacing `heal-failed`. */
const HEAL_ITERATION_CAP = 2;

/**
 * Truncate a free-form error string before it crosses into persisted state
 * or the routing-decisions telemetry stream. The 240-char cap matches the
 * pattern used in `subagent-executor.ts` for the same field; the privacy
 * contract is documented in `routing-telemetry.ts` §G.4.
 */
const MAX_ERROR_MESSAGE_CHARS = 240;
function truncateErrorMessage(s: string): string {
  return s.length <= MAX_ERROR_MESSAGE_CHARS
    ? s
    : s.slice(0, MAX_ERROR_MESSAGE_CHARS) + '…';
}

export function appendHistory(state: MintState, phase: MintState['currentPhase'], output: string): void {
  state.history.push({ phase, output, timestamp: Date.now() });
}

/**
 * Defense-in-depth: assert that a MintResult does not simultaneously carry
 * both `completed` and `paused` keys, which would indicate a broken return site.
 * The MintResult union type prevents this at compile time, but a runtime check
 * catches any future type-cast or `as` escape.
 */
export function assertMintResultShape(result: MintResult): void {
  if ('completed' in result && 'paused' in result) {
    throw new Error(
      'mint: invariant violation — MintResult carries both completed and paused keys simultaneously',
    );
  }
}

/** Shared context threaded from the handler into every pipeline step. */
interface PipelineCtx {
  state: MintState;
  parentSession: IAgentSession;
  parentSessionId: string;
  parentCwd: string | undefined;
  parentReadRoots: string[] | undefined;
  skillCallId: string | undefined;
  defaultSubagentModel: AgentModelInput;
  dispatchSkill: ((name: string, args?: string) => Promise<string>) | undefined;
  traceWriter: TraceSink | undefined;
  workspaceStore: WorkspaceStore | undefined;
  delegationBudget: DelegationBudget | undefined;
}

/**
 * Run the research and plan phases (phases 2–3), mutating state in place.
 */
async function runResearchAndPlanSteps(ctx: PipelineCtx): Promise<void> {
  const { state, parentSessionId, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore } = ctx;

  state.currentPhase = 'research';
  state.research = await runResearchPhase(state.spec!, parentSessionId, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore);
  appendHistory(state, 'research', state.research);

  state.currentPhase = 'plan';
  state.plan = await runPlanPhase(state.spec!, state.research, parentSessionId, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore);
  appendHistory(state, 'plan', state.plan);
}

/**
 * Run the parallelize dispatch step (phase 4), mutating state in place.
 *
 * On 'plan': stores waveOrchestrationPlan.
 * On 'skipped': clears waveOrchestrationPlan, records reason.
 * On 'failed': clears waveOrchestrationPlan, records truncated error,
 *   emits routing-decisions telemetry, and console.warn for interactive
 *   visibility. Build proceeds single-lane (non-fatal degradation).
 *   See docs/audits/orchestration-pressure-audit.md §D / §G.
 */
async function runParallelizeStep(ctx: PipelineCtx): Promise<void> {
  const { state, parentSession, parentSessionId, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore, delegationBudget } = ctx;

  state.currentPhase = 'parallelize';
  const parallelizeResult: ParallelizeDispatchResult = await runParallelizeDispatch(
    state.plan!,
    parentSession,
    skillCallId,
    defaultSubagentModel,
    parentReadRoots,
    traceWriter,
    workspaceStore,
    delegationBudget,
  );
  if (parallelizeResult.kind === 'plan') {
    state.waveOrchestrationPlan = parallelizeResult.plan;
    appendHistory(state, 'parallelize', JSON.stringify(parallelizeResult.plan));
  } else if (parallelizeResult.kind === 'skipped') {
    state.waveOrchestrationPlan = undefined;
    appendHistory(state, 'parallelize', `skipped: ${parallelizeResult.reason}`);
  } else if (parallelizeResult.kind === 'failed') {
    // failed — surface the degradation. The build phase will still proceed
    // single-lane (preserving prior non-fatal behavior), but the failure is
    // now visible in (1) the persisted history entry the user can inspect,
    // (2) the existing routing-decisions telemetry stream, and (3) a
    // console.warn so an interactive operator sees the degradation inline.
    // See docs/audits/orchestration-pressure-audit.md §D / §G.
    state.waveOrchestrationPlan = undefined;
    // Truncate the error string before persistence/telemetry to honor the
    // routing-telemetry privacy contract (§G.4: "Short error message — no
    // stack traces, no user content"). The underlying `err.message` may
    // interpolate plan content from a user-installed handler.
    const truncatedError = truncateErrorMessage(parallelizeResult.error);
    appendHistory(state, 'parallelize', `failed: ${truncatedError}`);
    void appendRoutingDecision({
      event: 'fallback.inline',
      parent_session_id: parentSessionId,
      reason: 'parallelize-dispatch-failed',
      error_message: truncatedError,
    });
    // Interactive-visibility surface — silent telemetry alone leaves an
    // operator with no signal that parallelism was attempted and failed.
    console.warn(
      `[mint] parallelize dispatch failed (single-lane fallback): ${truncatedError}`,
    );
  } else {
    // Exhaustiveness guard — adding a new arm to ParallelizeDispatchResult
    // without updating this branch is a compile-time error.
    const _exhaustive: never = parallelizeResult;
    void _exhaustive;
  }
}

/**
 * Run the build and verify phases (phases 5–6), mutating state in place.
 */
async function runBuildAndVerifySteps(ctx: PipelineCtx): Promise<void> {
  const { state, parentSessionId, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore, delegationBudget } = ctx;

  state.currentPhase = 'build';
  state.buildResults = await runBuildPhase(
    state.plan!,
    state.waveOrchestrationPlan,
    parentSessionId,
    parentCwd,
    skillCallId,
    defaultSubagentModel,
    parentReadRoots,
    traceWriter,
    workspaceStore,
    delegationBudget,
  );
  appendHistory(state, 'build', JSON.stringify(state.buildResults));

  state.currentPhase = 'verify';
  state.verifyResults = await runVerifyPhase(
    state.plan!,
    state.buildResults,
    parentSessionId,
    parentCwd,
    skillCallId,
    defaultSubagentModel,
    parentReadRoots,
    traceWriter,
    workspaceStore,
    delegationBudget,
  );
  appendHistory(state, 'verify', JSON.stringify(state.verifyResults));
}

/**
 * Run the heal loop (phase 7). Returns the final `healed` boolean and
 * mutates `state.healIterations` and `state.verifyResults` in place.
 * Returns a `heal-failed` MintResult when the cap is reached without success,
 * or `null` when healing succeeded (caller proceeds to ship).
 */
async function runHealLoop(ctx: PipelineCtx): Promise<MintResult | null> {
  const { state, parentSession, skillCallId, defaultSubagentModel, dispatchSkill, parentReadRoots, traceWriter, workspaceStore, delegationBudget } = ctx;

  // Heal loop — retry up to HEAL_ITERATION_CAP times while verify is red.
  state.currentPhase = 'heal';
  let healed =
    state.verifyResults!.testsPassed &&
    state.verifyResults!.lintPassed &&
    state.verifyResults!.designReviewPassed;

  while (!healed && state.healIterations < HEAL_ITERATION_CAP) {
    const healResult = await runHealPhase(
      state.plan!,
      state.buildResults!,
      state.verifyResults!,
      state.healIterations,
      parentSession,
      skillCallId,
      defaultSubagentModel,
      dispatchSkill,
      parentReadRoots,
      traceWriter,
      workspaceStore,
      delegationBudget,
    );
    state.healIterations = healResult.newHealIterations;
    state.verifyResults = healResult.newVerifyResults;
    healed = healResult.healed;
    appendHistory(
      state,
      'heal',
      `Iterations: ${state.healIterations}, Success: ${healed}`,
    );
  }

  if (!healed) {
    return {
      paused: true,
      phase: 'heal-failed',
      reason: `Heal capped at ${state.healIterations} iterations; still have failures`,
      state,
      nextStep:
        'Heal loop exhausted. Inspect verifyResults, fix manually, then re-invoke /mint with a fresh idea — resume is not supported from heal-failed.',
    };
  }
  return null;
}

/**
 * Run phases 2–8 on an initialized state that already has a spec.
 * Shared by the initial autoApprove path and the resumeFrom path.
 */
export async function runPhasesAfterSpec(
  state: MintState,
  parentSession: IAgentSession,
  // Tool-use ID of the `skill` ToolCall that invoked the mint handler. When
  // present, each phase forwards it as `parentId` to its `forkSubagent` so
  // every forked subagent's synthesized `Agent(<label>)` row nests under the
  // mint skill's tool-lane entry in the live overlay AND in the committed
  // scrollback block. Without it, regular subagents orphan to root the
  // moment their Done block commits (raw session UUID can't be resolved to
  // a lane entry by the renderer's parentId resolver — see
  // stream-renderer.ts:262-280, and skills/index.ts SkillExecutionContext.callId).
  skillCallId?: string,
  defaultSubagentModel: AgentModelInput = 'sonnet',
  // Forwarded to the heal phase, which dispatches the agent-driven `/diagnose`
  // skill (bundled-plugin SKILL.md, context: fork). Threaded from the mint
  // handler's SkillExecutionContext (`ctx.dispatchSkill`). Optional so the
  // resume/autoApprove paths and tests without a dispatch context degrade
  // gracefully — heal then self-diagnoses from the verification issues.
  dispatchSkill?: (name: string, args?: string) => Promise<string>,
  // Read-scope inheritance (#547): the parent session's read scope, from
  // ctx.getReadScopeInputs() at the handler. Resolved once here (with the mint
  // worktree as the child cwd) and threaded to every phase so their forked
  // subagents inherit reads ⊇ the parent session's — the same child ⊇ parent
  // invariant the `agent` tool enforces (#544). Optional so resume/test paths
  // without a ctx degrade to cwd-derivation, unchanged.
  parentReadScope?: ReadScopeInputs,
  // Witness layer: the parent session's trace writer (from ctx.traceWriter),
  // threaded to every phase so their forked subagents emit subagent_lifecycle
  // events. Without it, mint phase forks were invisible in the witness trace
  // (their fork managers had no writer). Optional so resume/test paths degrade.
  traceWriter?: TraceSink,
  // Shared workspace store (from ctx.workspaceStore), threaded to every phase so
  // their forked subagents get the workspace READ channel — the sibling-findings
  // preamble that injectWorkspacePreamble builds off the store the phase fork
  // manager carries. Mint is the densest consumer in the system: 8 phases and 3
  // concurrent verify modes all publishing into one root session, so without
  // this each phase re-derived what the previous one had already found.
  // Optional so resume/test paths degrade to no preamble, as before.
  workspaceStore?: WorkspaceStore,
  // Tree-wide delegation budget (ctx.delegationBudget). Threaded to every
  // phase so all inline forks count against the same budget. See issue #1899.
  delegationBudget?: DelegationBudget,
): Promise<MintResult> {
  if (!parentSession.sessionId) {
    throw new Error('runPhasesAfterSpec requires parentSession.sessionId');
  }
  const parentSessionId: string = parentSession.sessionId;
  // Threaded into every phase so forked subagents inherit the parent's
  // worktree (e.g. `afk interactive -w`). Without this, child bash/grep
  // falls back to the Node host's process.cwd() — which is shared across
  // concurrent sessions and defeats worktree isolation.
  const parentCwd = parentSession.cwd;
  // Read-scope inheritance (#547): resolve the phase forks' parentReadRoots
  // once (child cwd = the mint worktree = parentCwd). Undefined in the common
  // case (session read scope == [parentCwd, mainRoot]); non-undefined only when
  // the parent session is read-open or `/allow-dir`-widened beyond its cwd.
  const parentReadRoots = resolveChildManagerReadRoots(parentReadScope, parentCwd);

  const pipelineCtx: PipelineCtx = {
    state,
    parentSession,
    parentSessionId,
    parentCwd,
    parentReadRoots,
    skillCallId,
    defaultSubagentModel,
    dispatchSkill,
    traceWriter,
    workspaceStore,
    delegationBudget,
  };

  try {
    await runResearchAndPlanSteps(pipelineCtx);
    await runParallelizeStep(pipelineCtx);
    await runBuildAndVerifySteps(pipelineCtx);

    const healResult = await runHealLoop(pipelineCtx);
    if (healResult !== null) {
      return healResult;
    }

    state.currentPhase = 'ship';
    const artifact = await runShipPhase(state, parentSessionId, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore);
    appendHistory(state, 'ship', artifact);

    return { completed: true, artifact, state };
  } catch (err) {
    throw new Error(`mint failed at ${state.currentPhase}: ${err}`);
  }
}
