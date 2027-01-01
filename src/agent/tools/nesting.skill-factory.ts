/**
 * Depth-aware, recursive factory for the SkillExecutor of a nested session.
 *
 * Import it through `./nesting.js`, which re-exports it.
 *
 * @module agent/tools/nesting.skill-factory
 */

import type { ModelProvider } from '../provider.js';
import type { AgentModelInput } from '../types.js';
import type { Surface } from '../awareness/types.js';
import type { ReadScopeInputs } from '../subagent-read-scope.js';
import type { JournalParent } from '../subagent/fork-types.js';
import type { WorkspaceStore } from '../workspace/workspace-store.js';
import type { TraceSink } from '../trace/index.js';
import type { BackgroundAgentRegistry } from '../background-registry.js';
import type { AgentRegistry } from '../agents/types.js';
import type { SdkPluginConfig } from '../types/sdk-types.js';
import type { HookRegistry } from '../hooks.js';
import type { ChildProviderFactoryArgs } from './nesting.js';
import { createStubParentSession } from './nesting.stub-session.js';
import { SkillExecutor } from './skill-executor.js';

/**
 * Build a depth-aware factory that produces a {@link SkillExecutor} for a
 * grandchild session at the given `depth`. Closes over `childProviderFactory`
 * so the grandchild itself can fan out further. The factory references itself
 * recursively so any depth in the chain — skill→skill→skill — gets the same
 * nesting wiring. Without propagation, skill grandchildren silently fall back
 * to the bare provider (no `agent`/`skill` tools).
 *
 * `defaultSubagentModel` threads the resolved policy through every depth so
 * nested SkillExecutors inherit it rather than falling back independently.
 *
 * Invariant: this parameter closes the "subagent model falls back to
 * Anthropic sonnet under an OpenAI-routed parent" leak. The canonical
 * resolution chain lives in `resolveChildModel()`
 * (src/agent/subagent/resolve-child-model.ts); `defaultSubagentModel` is
 * now a REQUIRED field on every executor context interface, so TypeScript
 * catches a missing wire at compile time. Threading the resolved value
 * here keeps every depth on the parent's provider. Explicit
 * `agent.model` / SKILL.md `model:` still win — this only governs the
 * no-model-specified default.
 */
export function createChildSkillExecutorFactory(
  defaultModel: AgentModelInput,
  apiKey: string | undefined,
  childProviderFactory: (args: ChildProviderFactoryArgs) => ModelProvider,
  baseUrl?: string,
  traceWriter?: TraceSink,
  backgroundRegistry?: BackgroundAgentRegistry,
  cwd?: string,
  resolveApiKeyForModel?: (model: string) => string | undefined,
  surface?: Surface,
  defaultSubagentModel?: AgentModelInput,
  agentRegistry?: AgentRegistry,
  // OpenAI-compatible endpoint, propagated to every depth so a nested skill
  // child's restricted/depth-cap provider builders point at the configured
  // endpoint. Trailing optional — legacy positional callers stay valid.
  openaiBaseUrl?: string,
  // xAI endpoint propagated to skill-forked agent descendants.
  xaiBaseUrl?: string,
  // Shared workspace store, propagated to every depth so a nested SkillExecutor's
  // own fork managers (fork-dispatch.ts / fork-child-config.ts) carry it too.
  // Without it the workspace READ channel stopped at depth 1: a skill dispatched
  // BY a skill got a store-less executor, so its forks lost the sibling-findings
  // preamble even though the depth-0 wiring was correct — the same shape as the
  // cwd / traceWriter / defaultSubagentModel propagation leaks documented above.
  // Trailing optional so legacy positional callers stay valid.
  workspaceStore?: WorkspaceStore,
  // Tree-wide delegation budget threaded from root. Trailing optional.
  delegationBudget?: import('./delegation-budget.js').DelegationBudget,
  // Executor-tree scope (#3442), threaded to every depth via the recursive
  // `factory` (and to agent-tool children, which inherit this factory):
  // pluginConfigs defined => sole plugin source ([] => none); skillAllowlist =>
  // exact-name skill gate; hookRegistry => reaches the nested executors' fork
  // managers, whose stub parents carry none. Trailing optional; undefined =>
  // byte-identical to before.
  pluginConfigs?: SdkPluginConfig[],
  skillAllowlist?: readonly string[],
  hookRegistry?: HookRegistry,
  onSubagentSucceeded?: import('../subagent/fork-types.js').SubagentManagerOptions['onSubagentSucceeded'],
  // #3961: shared billing-stream registry owned by the root manager. Trailing optional
  // so all existing positional callers remain valid.
  parentBillingStreams?: Set<Promise<void>>,
  // #5597: mutable ref so /subagent-model updates propagate to nested skill
  // children at depth ≥ 2 without rebuilding the factory. When present, wins
  // over the plain `defaultSubagentModel` param captured at bootstrap time.
  // Trailing optional — all existing positional callers remain valid.
  defaultSubagentModelRef?: { current: AgentModelInput | undefined },
): (
  depth: number,
  maxDepth: number,
  signal: AbortSignal,
  inheritedCwd?: string,
  inheritedReadScope?: ReadScopeInputs,
  skillDispatchName?: string,
  journalParent?: JournalParent,
  rootSessionId?: string,
  callerAllowedTools?: string[],
  isolatedWorktreePath?: string,
) => SkillExecutor {
  const factory: (
    depth: number,
    maxDepth: number,
    signal: AbortSignal,
    inheritedCwd?: string,
    inheritedReadScope?: ReadScopeInputs,
    skillDispatchName?: string,
    journalParent?: JournalParent,
    rootSessionId?: string,
    // L4-02 (#5546): caller's effective allowlist — threaded into the nested
    // SkillExecutor so `ctx.allowedTools` is populated and
    // `buildForkedChildConfig` intersects skill tool lists with it.
    callerAllowedTools?: string[],
    isolatedWorktreePath?: string,
  ) => SkillExecutor = (depth, maxDepth, signal, inheritedCwd, inheritedReadScope, skillDispatchName, journalParent, rootSessionId, callerAllowedTools, isolatedWorktreePath) => {
    // Invariant: the closure-captured `cwd` is frozen at bootstrap. For
    // born-named `afk -w` worktrees it is `undefined` (the worktree is
    // created on turn 1 via worktree-autoname, after bootstrap). A later
    // `setCwd` re-anchors the live SkillExecutor / SubagentExecutor but
    // NOT this closure. The `inheritedCwd` parameter (passed by the
    // depth-1 caller) carries the live value so grandchild SkillExecutors
    // anchor to the worktree, not the host's process.cwd().
    const effectiveCwd = inheritedCwd ?? cwd;
    // Journal view AND session id are read LAZILY: the forking child's journal
    // and id are backfilled only after its fork returns (subagent-executor /
    // fork-dispatch). The live id gives nested skill forks a real
    // `parentSessionId`, without which child-attribution drops them (#2442).
    const stub = createStubParentSession(signal);
    return new SkillExecutor({
      parentSession: journalParent === undefined
        ? stub
        : {
            ...stub,
            get sessionId() { return journalParent.sessionId; },
            get messageJournal() { return journalParent.messageJournal; },
          },
      // Root (depth-0) session id (#2442): the nested executor's skill forks
      // and their `agent` grandchildren credit artifacts to the root record.
      ...(rootSessionId !== undefined ? { parentRootSessionId: rootSessionId } : {}),
      defaultModel,
      ...(onSubagentSucceeded !== undefined ? { onSubagentSucceeded } : {}),
      // Resolved default-subagent policy threaded through every depth so a
      // nested skill child (and the SubagentExecutor it builds) defaults to the
      // parent's provider rather than the Anthropic `sonnet` literal. Falls
      // back to 'sonnet' when the caller omits the arg (legacy/test callers).
      defaultSubagentModel: defaultSubagentModelRef?.current ?? defaultSubagentModel ?? 'sonnet',
      apiKey,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      // Endpoint threads through every depth (factory closes over openaiBaseUrl,
      // so the recursive childSkillExecutorFactory below carries it too).
      ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}),
      ...(xaiBaseUrl !== undefined ? { xaiBaseUrl } : {}),
      depth,
      maxDepth,
      childProviderFactory,
      childSkillExecutorFactory: factory,
      // Trace writer propagates through every depth so grandchild skill forks
      // remain visible. Optional so non-traced call sites (tests, telegram,
      // threads) keep working.
      ...(traceWriter !== undefined ? { traceWriter } : {}),
      // Invariant: background-mode dispatch requires the registry on every
      // SkillExecutor in the nesting chain too, not just the root. A
      // grandchild plugin-skill subagent calling `agent` with
      // `mode:"background"` reaches the registry through SkillExecutor →
      // buildForkedChildConfig → SubagentExecutor.ctx.backgroundRegistry.
      // Optional: chat/threads/telegram surfaces deliberately omit it.
      ...(backgroundRegistry !== undefined ? { backgroundRegistry } : {}),
      // Worktree isolation: forward cwd through every depth so a
      // grandchild SkillExecutor's per-call SubagentManager (and its
      // recursive SubagentExecutor's childManager) all anchor to the
      // worktree. Mirrors traceWriter / backgroundRegistry propagation.
      // Without this, a depth ≥ 2 skill dispatch silently loses worktree
      // isolation even though the depth-0 wiring was correct.
      //
      // Invariant: prefer `inheritedCwd` (passed by the depth-1 caller's
      // live `this.currentCwd`) over the closure-captured `cwd`. The
      // closure value is frozen at bootstrap; for born-named `afk -w`
      // worktrees it is `undefined` and a later `setCwd` re-anchors the
      // live executors but NOT this closure. The `inheritedCwd` parameter
      // (threaded from skill-executor.ts:652 / subagent-executor.ts:850)
      // carries the live value so grandchild SkillExecutors anchor to the
      // worktree, not the host's process.cwd().
      ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      // Per-model credential resolver: propagates so every depth in the
      // skill chain resolves credentials by child model rather than the
      // pre-captured parent apiKey. Optional — backward compat fallback to
      // apiKey when absent.
      ...(resolveApiKeyForModel !== undefined ? { resolveApiKeyForModel } : {}),
      // Surface propagates through every depth so grandchild SkillExecutor
      // routing-decision rows carry the correct origin/actor. Mirrors how
      // SubagentExecutor threads surface into its recursive child executor
      // (subagent-executor.ts:626).
      ...(surface !== undefined ? { surface } : {}),
      // Named-agent registry propagates so nested skill children can
      // dispatch `agent_type`-named sub-agents at any depth.
      ...(agentRegistry !== undefined ? { agentRegistry } : {}),
      // Read-scope inheritance (#547): the depth-1 caller
      // (fork-child-config.ts / child-config.ts) passes THIS skill child's
      // inherited read scope so its own skill forks (great-grandchildren)
      // inherit ⊇ it, not the frozen bootstrap session scope. Unlike the
      // top-level SkillExecutors (wired directly to the root manager's
      // getReadScopeInputs), grandchild executors have no manager reference —
      // the scope is threaded through this factory param instead. Frozen at
      // call time via a closure, mirroring how `inheritedCwd` overrides the
      // stale closure `cwd`.
      ...(inheritedReadScope !== undefined
        ? { getReadScopeInputs: () => inheritedReadScope }
        : {}),
      // Workspace READ channel: propagates through every depth so this nested
      // executor's own fork managers seed the sibling-findings preamble. Mirrors
      // the traceWriter / cwd propagation above; see this factory's parameter.
      ...(workspaceStore !== undefined ? { workspaceStore } : {}),
      ...(delegationBudget !== undefined ? { delegationBudget } : {}),
      ...(pluginConfigs !== undefined ? { pluginConfigs } : {}),
      ...(skillAllowlist !== undefined ? { skillAllowlist } : {}),
      ...(hookRegistry !== undefined ? { hookRegistry } : {}),
      // Fix A (#skill-recursion): execution guard fires when grandchild calls same skill.
      ...(skillDispatchName !== undefined ? { skillDispatchName } : {}),
      // #3961: propagate root's billing-stream registry so depth-2+ abandoned streams
      // from skill-fork managers surface in rootManager.getPendingChildBillingStreams().
      ...(parentBillingStreams !== undefined ? { parentBillingStreams } : {}),
      // L4-02 (#5546): caller's effective allowlist. Without this, ctx.allowedTools
      // is always undefined in nested SkillExecutors and the three-branch intersection
      // in buildForkedChildConfig falls through — a restricted agent can fork a skill
      // whose tool list exceeds its own cage.
      ...(callerAllowedTools !== undefined ? { allowedTools: callerAllowedTools } : {}),
      ...(isolatedWorktreePath !== undefined ? { isolatedWorktreePath } : {}),
    });
  };
  return factory;
}
