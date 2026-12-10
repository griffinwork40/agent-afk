/**
 * Phase 5: Build implementation.
 * Forks a subagent to execute the implementation plan.
 */

import { mintChildGate } from './child-gate.js';
import { z } from 'zod';
import { SubagentManager } from '../../../agent/subagent.js';
import { describeFailure, isIncompleteStopReason } from '../../../agent/subagent/result.js';
import { resolveCredentialForModel } from '../../../agent/auth/credential-resolver.js';
import { loadSkillPrompts } from '../../_lib/prompt-loader.js';
import type { AgentModelInput } from '../../../agent/types.js';
import type { TraceSink } from '../../../agent/trace/index.js';
import type { WorkspaceStore } from '../../../agent/workspace/index.js';
import type { DelegationBudget } from '../../../agent/tools/delegation-budget.js';
import { emitCard } from '../../_lib/emit-card.js';
import { mintModelFallback } from './model-fallback.js';

const BuildOutputSchema = z.object({
  status: z.enum(['PASS', 'FAIL']),
  status_reason: z.string().optional(),
  files_changed: z.array(z.string()),
  tests_passed: z.boolean(),
  build_passed: z.boolean().optional(),
  verification_passed: z.boolean().optional(),
  notes: z.string(),
});

export interface BuildResult {
  filesChanged: string[];
  testsPassed: boolean;
  notes: string;
}

export async function runBuildPhase(
  plan: string,
  orchestrationPlan: unknown,
  parentSessionId: string,
  parentCwd?: string,
  // Mint skill's ToolCall id — anchors the forked subagent under the mint
  // skill's tool-lane entry. See skills/index.ts SkillExecutionContext.callId.
  skillCallId?: string,
  defaultSubagentModel: AgentModelInput = 'sonnet',
  // Read-scope inheritance (#547): parent session's read roots (resolved once
  // by the mint handler); seeds the fork manager's parentReadRoots so the phase
  // subagent's reads ⊇ the parent session's. Undefined leaves cwd-derivation.
  parentReadRoots?: string[],
  // Witness layer: parent trace writer (ctx.traceWriter) so this phase's fork
  // emits subagent_lifecycle events. Mirrors research.ts.
  traceWriter?: TraceSink,
  // Shared workspace (ctx.workspaceStore). Seeds the fork manager so this
  // phase's subagent receives the sibling-findings preamble
  // (injectWorkspacePreamble) — the workspace READ channel. Publishing already
  // works without it; reading does not. See spec.ts / skills/index.ts
  // SkillExecutionContext.workspaceStore.
  workspaceStore?: WorkspaceStore,
  // Tree-wide delegation budget (ctx.delegationBudget). Forwarded to the
  // fork manager so this phase's subagent counts against the same budget as
  // the agent-tool / compose / DAG paths. See issue #1899.
  delegationBudget?: DelegationBudget,
): Promise<BuildResult> {
  const prompts = loadSkillPrompts('mint');
  const buildPrompt = prompts['build.md'];

  if (!buildPrompt) {
    throw new Error('mint skill missing build.md prompt');
  }

  // Propagate parent worktree to the build subagent so its bash/grep
  // run in the right working tree — critical here because build is the
  // phase that actually mutates files and runs git commands.
  const manager = new SubagentManager({
    ...(parentCwd !== undefined ? { cwd: parentCwd } : {}),
    ...(parentReadRoots !== undefined ? { parentReadRoots } : {}),
    ...(traceWriter !== undefined ? { traceWriter } : {}),
    ...(workspaceStore !== undefined ? { workspaceStore } : {}),
    ...(delegationBudget !== undefined ? { delegationBudget } : {}),
  });
  const buildHandle = await manager.forkSubagent({
    parent: { sessionId: parentSessionId },
    config: {
      model: defaultSubagentModel,
      systemPrompt: buildPrompt,
      apiKey: resolveCredentialForModel(defaultSubagentModel),
      ...mintChildGate(parentSessionId, 'mint-build'), // surface approval gate
    },
    idPrefix: 'mint-build',
    agentType: 'mint-build',
    ...mintModelFallback(parentSessionId),
    outputSchema: BuildOutputSchema,
    ...(skillCallId ? { parentId: skillCallId } : {}),
  });

  const buildInput =
    `Implementation plan:\n${plan}\n\n` +
    (orchestrationPlan
      ? `Wave orchestration plan:\n${JSON.stringify(orchestrationPlan, null, 2)}\n\n`
      : '') +
    `Execute the implementation plan following TDD (test-first) principles.`;

  const buildResult = await buildHandle.runToResult(buildInput);

  if (buildResult.status !== 'succeeded' || !buildResult.output) {
    throw new Error(`build phase failed: ${describeFailure(buildResult)}`);
  }
  // A succeeded result with schema output can still be an incomplete partial
  // when the child hit its tool-use cap or soft deadline before finishing.
  // Hard-fail rather than forward a wind-down synthesis as a build report —
  // mirrors the guard in _fork-phase.ts for text-output phases. (#5542)
  if (isIncompleteStopReason(buildResult.stopReason)) {
    throw new Error(
      `build phase returned an incomplete result (stopReason=${buildResult.stopReason})`,
    );
  }

  const output = buildResult.output;
  const result: BuildResult = {
    filesChanged: output.files_changed,
    testsPassed: output.tests_passed,
    notes: output.notes,
  };

  emitCard({
    kind: 'checkpoint',
    title: 'build',
    body: [
      `Files changed: ${result.filesChanged.length}`,
      `Tests: ${result.testsPassed ? 'passed' : 'failed'}`,
      `Next: verify`,
    ],
  });

  return result;
}
