/**
 * Phase 6: Verify with parallel test, lint, and design-review.
 * Forks three subagents in parallel to test, lint, and review design.
 */

import { mintChildGate } from './child-gate.js';
import { z } from 'zod';
import { SubagentManager } from '../../../agent/subagent.js';
import { describeFailure, isIncompleteStopReason } from '../../../agent/subagent/result.js';
import { resolveCredentialForModel } from '../../../agent/auth/credential-resolver.js';
import { loadSkillPrompts } from '../../_lib/prompt-loader.js';
import { emitCard } from '../../_lib/emit-card.js';
import type { BuildResult } from './build.js';
import type { AgentModelInput } from '../../../agent/types.js';
import type { TraceSink } from '../../../agent/trace/index.js';
import type { WorkspaceStore } from '../../../agent/workspace/index.js';
import type { DelegationBudget } from '../../../agent/tools/delegation-budget.js';
import { mintModelFallback } from './model-fallback.js';

const VerifyModeOutputSchema = z.object({
  status: z.enum(['PASS', 'FAIL']),
  status_reason: z.string().optional(),
  issues: z.array(z.string()).default([]),
  summary: z.string().optional(),
});

export interface VerifyResult {
  testsPassed: boolean;
  lintPassed: boolean;
  designReviewPassed: boolean;
  issues?: string[];
}

async function forkVerifyMode(
  mode: 'test' | 'lint' | 'design-review',
  plan: string,
  buildResults: BuildResult,
  parentSessionId: string,
  verifyPrompt: string,
  parentCwd?: string,
  // Mint skill's ToolCall id — anchors the parallel verify-mode subagent
  // under the mint skill's tool-lane entry. See skills/index.ts SkillExecutionContext.callId.
  skillCallId?: string,
  defaultSubagentModel: AgentModelInput = 'sonnet',
  // Read-scope inheritance (#547): parent session's read roots (resolved once
  // by the mint handler); seeds the fork manager's parentReadRoots so the phase
  // subagent's reads ⊇ the parent session's. Undefined leaves cwd-derivation.
  parentReadRoots?: string[],
  // Witness layer: parent trace writer, forwarded to the fork manager so this
  // verify-mode subagent emits subagent_lifecycle events. Mirrors research.ts.
  traceWriter?: TraceSink,
  // Shared workspace (ctx.workspaceStore), forwarded to the fork manager so
  // this verify-mode subagent receives the sibling-findings preamble
  // (injectWorkspacePreamble) — the workspace READ channel. Load-bearing here
  // in particular: the three verify modes run CONCURRENTLY, so the store is how
  // test/lint/design-review see each other's findings at all. See spec.ts /
  // skills/index.ts SkillExecutionContext.workspaceStore.
  workspaceStore?: WorkspaceStore,
  // Tree-wide delegation budget forwarded to the fork manager so this
  // verify-mode subagent counts against the same budget. See issue #1899.
  delegationBudget?: DelegationBudget,
): Promise<{ passed: boolean; issues?: string[] }> {
  // Propagate parent worktree — verify subagents run tests/lint/grep in
  // the right working tree.
  const manager = new SubagentManager({
    ...(parentCwd !== undefined ? { cwd: parentCwd } : {}),
    ...(parentReadRoots !== undefined ? { parentReadRoots } : {}),
    ...(traceWriter !== undefined ? { traceWriter } : {}),
    ...(workspaceStore !== undefined ? { workspaceStore } : {}),
    ...(delegationBudget !== undefined ? { delegationBudget } : {}),
  });
  const verifyHandle = await manager.forkSubagent({
    parent: { sessionId: parentSessionId },
    config: {
      model: defaultSubagentModel,
      systemPrompt: verifyPrompt,
      apiKey: resolveCredentialForModel(defaultSubagentModel),
      ...mintChildGate(parentSessionId, `mint-verify-${mode}`), // surface approval gate
    },
    idPrefix: `mint-verify-${mode}`,
    agentType: `mint-verify-${mode}`,
    ...mintModelFallback(parentSessionId),
    outputSchema: VerifyModeOutputSchema,
    ...(skillCallId ? { parentId: skillCallId } : {}),
  });

  const verifyInput =
    `Plan:\n${plan}\n\n` +
    `Build results:\n${JSON.stringify(buildResults, null, 2)}\n\n` +
    `Mode: ${mode}\n\n` +
    `Run ${mode} verification on the implementation.`;

  let verifyResult;
  try {
    verifyResult = await verifyHandle.runToResult(verifyInput);
  } finally {
    // Dispatch SubagentStop regardless of run outcome.
    await verifyHandle.teardown().catch(() => undefined);
  }

  // Soft-fail per mode: any runtime error or schema-parse failure surfaces as
  // FAIL with the failure cause in `issues`. Verify failures are first-class
  // signal that drives the heal loop, not exceptions.
  if (verifyResult.status !== 'succeeded' || !verifyResult.output) {
    return {
      passed: false,
      issues: [`${mode} verification failed: ${describeFailure(verifyResult)}`],
    };
  }
  // A succeeded result with schema output can still be an incomplete partial
  // when the child hit its tool-use cap or soft deadline before finishing.
  // Its schema-valid JSON is a wind-down synthesis, not a final verdict.
  // Treat it as inconclusive rather than a PASS/FAIL — mirrors the guard in
  // _fork-phase.ts and heal.ts for text-output phases. (#5542)
  if (isIncompleteStopReason(verifyResult.stopReason)) {
    return {
      passed: false,
      issues: [
        `${mode} verification inconclusive: child ran out of budget before finishing ` +
          `(stopReason=${verifyResult.stopReason})`,
      ],
    };
  }

  const output = verifyResult.output;
  const passed = output.status === 'PASS';
  return {
    passed,
    issues: passed ? undefined : output.issues,
  };
}

export async function runVerifyPhase(
  plan: string,
  buildResults: BuildResult,
  parentSessionId: string,
  parentCwd?: string,
  // Mint skill's ToolCall id — anchors every parallel verify-mode subagent
  // under the mint skill's tool-lane entry. See skills/index.ts SkillExecutionContext.callId.
  skillCallId?: string,
  defaultSubagentModel: AgentModelInput = 'sonnet',
  // Read-scope inheritance (#547): forwarded to each parallel forkVerifyMode so
  // every verify subagent's reads ⊇ the parent session's. Undefined leaves
  // cwd-derivation intact.
  parentReadRoots?: string[],
  // Witness layer: forwarded to each parallel forkVerifyMode so every verify
  // subagent's fork emits subagent_lifecycle events. Mirrors research.ts.
  traceWriter?: TraceSink,
  // Shared workspace: forwarded to each parallel forkVerifyMode so all three
  // concurrent verify subagents read/publish against the SAME store and see one
  // another's findings. See forkVerifyMode's parameter for the full rationale.
  workspaceStore?: WorkspaceStore,
  // Tree-wide delegation budget forwarded to each parallel forkVerifyMode.
  // See issue #1899.
  delegationBudget?: DelegationBudget,
): Promise<VerifyResult> {
  const prompts = loadSkillPrompts('mint');
  const verifyPrompt = prompts['verify.md'];

  if (!verifyPrompt) {
    throw new Error('mint skill missing verify.md prompt');
  }

  // Run test, lint, and design-review in parallel
  const [testResult, lintResult, designResult] = await Promise.all([
    forkVerifyMode('test', plan, buildResults, parentSessionId, verifyPrompt, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore, delegationBudget),
    forkVerifyMode('lint', plan, buildResults, parentSessionId, verifyPrompt, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore, delegationBudget),
    forkVerifyMode('design-review', plan, buildResults, parentSessionId, verifyPrompt, parentCwd, skillCallId, defaultSubagentModel, parentReadRoots, traceWriter, workspaceStore, delegationBudget),
  ]);

  const allIssues: string[] = [];
  if (testResult.issues) allIssues.push(...testResult.issues);
  if (lintResult.issues) allIssues.push(...lintResult.issues);
  if (designResult.issues) allIssues.push(...designResult.issues);

  const result: VerifyResult = {
    testsPassed: testResult.passed,
    lintPassed: lintResult.passed,
    designReviewPassed: designResult.passed,
    ...(allIssues.length > 0 ? { issues: allIssues } : {}),
  };

  const allPassed =
    result.testsPassed && result.lintPassed && result.designReviewPassed;
  const flag = (ok: boolean): string => (ok ? 'passed' : 'failed');

  emitCard({
    kind: allPassed ? 'checkpoint' : 'diagnosis',
    title: 'verify',
    body: [
      `Tests: ${flag(result.testsPassed)} · Lint: ${flag(result.lintPassed)}`,
      `Design review: ${flag(result.designReviewPassed)}`,
      ...(allPassed
        ? ['Next: ship']
        : [`Issues: ${allIssues.length} (heal loop will retry)`]),
    ],
  });

  return result;
}
