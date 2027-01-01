/**
 * Permission/allowlist propagation for forked skill children.
 *
 * Extracted verbatim from `SkillExecutor.buildForkedChildConfig` (#363): the
 * self-contained block shared by the two forked dispatch paths
 * (`executeForkedRegistrySkill` + `executePluginSkill` in
 * `fork-dispatch.ts`). Receives {@link SkillExecutorInternals} in place of
 * `this` — read-only by contract; mirrors the `buildChildConfig` seam in
 * `subagent/child-config.ts`.
 *
 * @module agent/tools/skill-executor/fork-child-config
 */

import { SubagentManager } from '../../subagent.js';
import { coerceCrossProviderChildModel } from '../../subagent/child-model-fallback.js';
import { chainCanUseTool, childGateFor, skillChildOrigin } from '../nesting.can-use-tool.js';
import { resolveChildManagerReadRoots } from '../../subagent-read-scope.js';
import type { AgentConfig } from '../../types/config-types.js';
import {
  RECON_ALLOWED_TOOLS,
  buildReadOnlyReconProvider,
  createStubParentSession,
  buildSkillRestrictedProvider,
} from '../nesting.js';
import { resolveChildMaxDepth } from '../dispatch-preparation.js';
import { SubagentExecutor } from '../subagent-executor.js';
import type { SkillExecutorInternals } from './types.js';
import { narrowToCage } from '../tool-policy.js';
import type { MessageJournal } from '../../journal/types.js';

/**
 * Caller-owned mutable journal view for a skill fork (`buildForkedChildConfig`'s
 * trailing `journalView`). It becomes the child SubagentExecutor's parent stub
 * and the nested skill factory's journal view; the caller backfills
 * `messageJournal` with the fork's OWN journal once the handle exists, so
 * grandchildren journal via `forSubagent(grandchildId)` (never the parent's).
 */
export interface JournalParentHolder {
  messageJournal?: MessageJournal;
  /**
   * The fork's own id, backfilled by the caller alongside `messageJournal`
   * (#2442) so the child's `agent` / `skill` forks carry a real
   * `parentSessionId`. Mirrors the `childParentSession.sessionId = handle.id`
   * backfill on the agent-tool path (subagent-executor.ts).
   */
  sessionId?: string | undefined;
}

/**
 * Build the grandchild {@link SubagentManager} a forked skill child uses for
 * its own `agent` dispatches. Extracted from {@link buildForkedChildConfig}
 * (function-size ceiling); takes every input explicitly.
 *
 * `rootSessionId` (#2442) seeds the manager's `parentRootSessionId` so a
 * grandchild fork is stamped with the depth-0 root id, not the skill child's.
 */
function buildSkillChildManager(
  ctx: SkillExecutorInternals['ctx'],
  signal: AbortSignal,
  currentCwd: string | undefined,
  childInheritedReadRoots: string[] | undefined,
  rootSessionId: string | undefined,
  sessionModel: string | undefined,
): SubagentManager {
  return new SubagentManager({
    parentAbortSignal: signal,
    ...(ctx.baseUrl !== undefined ? { baseUrl: ctx.baseUrl } : {}), // session endpoint, kept on a model-fallback retry
    ...(sessionModel !== undefined ? { sessionModel } : {}), // #652 coercion substitute
    ...(ctx.onSubagentSucceeded !== undefined ? { onSubagentSucceeded: ctx.onSubagentSucceeded } : {}),
    ...(ctx.traceWriter !== undefined ? { traceWriter: ctx.traceWriter } : {}),
    // Trace origin (#469): inherit the owning surface like traceWriter/cwd so
    // grandchild forks made directly off this manager report the real origin.
    // The recursive SubagentExecutor ctx already carries surface; this keeps
    // the manager itself consistent, mirroring subagent/child-config.ts.
    ...(ctx.surface !== undefined ? { surface: ctx.surface } : {}),
    // Worktree isolation: forward cwd so when the skill-forked child
    // dispatches its own `agent` calls (grandchild forks), the manager's
    // forkSubagent injects cwd into the grandchild's config.
    ...(currentCwd !== undefined ? { cwd: currentCwd } : {}),
    // Read-scope inheritance (#547): see childInheritedReadRoots in the caller.
    ...(childInheritedReadRoots !== undefined ? { parentReadRoots: childInheritedReadRoots } : {}),
    // Workspace READ channel for grandchild `agent` forks.
    ...(ctx.workspaceStore !== undefined ? { workspaceStore: ctx.workspaceStore } : {}),
    ...(rootSessionId !== undefined ? { parentRootSessionId: rootSessionId } : {}),
    // Hook registry (#3442): the stub parent carries none, so without it
    // SubagentStart/Stop never fire for this skill child's `agent` forks.
    ...(ctx.hookRegistry !== undefined ? { hookRegistry: ctx.hookRegistry } : {}),
    // #3961: propagate root's billing-stream registry so depth-2+ abandoned
    // streams surface in rootManager.getPendingChildBillingStreams() at shutdown.
    ...(ctx.parentBillingStreams !== undefined ? { parentBillingStreams: ctx.parentBillingStreams } : {}),
  });
}

/**
 * Depth-cap / no-factory fallback provider for a forked skill child. At the
 * cap no executors are possible, so missing subagentExecutor/skillExecutor is
 * harmless — but readOnlyBash and readOnlyMemory still matter: `bash` is a
 * builtin gated by the dispatcher's readOnlyBash classifier, NOT routed
 * through an executor, so dropping that gate here would re-open mutating bash
 * even at the cap. Read-only (with or without a `tools:` list) gets
 * buildReadOnlyReconProvider restricted to the declared RECON subset (issue
 * #499 finding 2); a non-read-only `tools:` list gets buildSkillRestrictedProvider.
 * The surface approval gate (nesting.can-use-tool.ts) is appended as a trailing
 * argument only when configured, so the absent case calls both builders exactly
 * as before; with no prebuilt provider it lands on `config.canUseTool`, which
 * the child's bare provider resolver reads.
 */
function applyCapPathProvider(
  ctx: SkillExecutorInternals['ctx'],
  childConfig: AgentConfig,
  readOnly: boolean,
  effectiveAllowed: string[] | undefined,
  depth: number,
  skillDispatchName: string | undefined,
): void {
  const capGate = childGateFor(ctx.childProviderFactory, skillChildOrigin(depth + 1, skillDispatchName));
  const gateArg = capGate !== undefined ? [capGate] as const : [] as const;
  if (readOnly) {
    // Ground-state scope (#5013 item 4): pass isGroundState only for the
    // ground-state skill. skillDispatchName carries the fork identity and is
    // set to 'ground-state' by executeForkedRegistrySkill for that skill.
    const isGroundStateSkill = skillDispatchName === 'ground-state';
    childConfig.provider = buildReadOnlyReconProvider(childConfig.model, ctx.openaiBaseUrl, effectiveAllowed, ctx.workspaceStore, capGate !== undefined ? capGate : undefined, isGroundStateSkill);
  } else if (effectiveAllowed !== undefined) {
    childConfig.provider = buildSkillRestrictedProvider(effectiveAllowed, childConfig.model, false, ctx.openaiBaseUrl, ctx.workspaceStore, ...gateArg);
  } else if (capGate !== undefined) {
    childConfig.canUseTool = chainCanUseTool(childConfig.canUseTool, capGate);
  }
}

/**
 * Wire a forked skill child for nested dispatch.
 *
 * Mirrors {@link SubagentExecutor.execute} lines that build a grandchild
 * SubagentManager + child executors + child provider. When the parent
 * session passes `childProviderFactory` (and we are under `maxDepth`),
 * the forked skill child receives a provider whose tool schema includes
 * `agent` and `skill`, so SKILL.md-prescribed parallel dispatch
 * ("Phase 2: dispatch 20 sub-agents via the Agent tool") is actually
 * implementable. Without this wiring, the skill child falls back to the
 * bare `AnthropicDirectProvider` singleton, which omits `agent`/`skill`
 * (see anthropic-direct/index.ts:108–110) — and the SKILL.md becomes
 * un-executable as written.
 *
 * Returns the augmented child config plus an optional `childManager`
 * that the caller MUST tear down in its finally block.
 */
export function buildForkedChildConfig(
  internals: SkillExecutorInternals,
  baseConfig: AgentConfig,
  signal: AbortSignal,
  // When true, this is a read-only skill (frontmatter `read-only: true` or a
  // name in DEFAULT_READ_ONLY_SKILLS). The forked child is built with the
  // RECON tool allowlist (no write_file/edit_file) and the mutating-bash
  // gate — on BOTH the factory path and the depth-cap/no-factory fallback.
  readOnly = false,
  // Plugin SKILL.md `tools:` allowlist. When set, restricts the child to this
  // exact tool set (single source of truth — no post-fork provider override).
  // Undefined for the registry path (executeForkedRegistrySkill), which must
  // stay unchanged.
  allowedTools?: string[], journalView: JournalParentHolder = {},
): { childConfig: AgentConfig; childManager: SubagentManager | undefined } {
  const { ctx, currentCwd } = internals;
  const depth = ctx.depth ?? 0;
  const maxDepth = resolveChildMaxDepth(ctx.maxDepth);
  const childConfig: AgentConfig = { ...baseConfig, depth: depth + 1, maxDepth }; // #2266
  if (ctx.isolatedWorktreePath !== undefined) childConfig.isolatedWorktreePath = ctx.isolatedWorktreePath;

  // Invariant (single source of truth for effective allowlist):
  //   readOnly && allowedTools  → intersection(allowedTools, RECON_ALLOWED_TOOLS) ∩ callerCage + readOnlyBash
  //   readOnly && !allowedTools → RECON_ALLOWED_TOOLS ∩ callerCage + readOnlyBash
  //   !readOnly && allowedTools → allowedTools ∩ callerCage, no readOnlyBash
  //   !readOnly && !allowedTools → callerCage (or no override when cage is also absent)
  // The caller cage (ctx.allowedTools) is the effective allowlist of the
  // invoking agent.  Intersecting it here ensures a restricted agent that is
  // permitted to invoke `skill` cannot fork a non-read-only skill whose tool
  // list exceeds the caller's own cage (L4-02, #5546).
  // This keeps subagentExecutor/skillExecutor/readOnlyMemory/readOnlyBash intact
  // through the factory — the previous post-fork buildSkillRestrictedProvider
  // override is gone from executePluginSkill.
  const callerCage: string[] | undefined = ctx.allowedTools;
  const skillAllowed: string[] | undefined =
    readOnly && allowedTools !== undefined
      ? allowedTools.filter((t) => (RECON_ALLOWED_TOOLS as readonly string[]).includes(t))
      : readOnly
        ? [...RECON_ALLOWED_TOOLS]
        : allowedTools;
  const effectiveAllowed: string[] | undefined = narrowToCage(skillAllowed, callerCage);
  const effectiveReadOnlyBash = readOnly;

  if (!ctx.childProviderFactory || depth >= maxDepth) {
    applyCapPathProvider(ctx, childConfig, readOnly, effectiveAllowed, depth, baseConfig.skillDispatchName);
    return { childConfig, childManager: undefined };
  }

  // Read-scope inheritance (#547): THIS skill child's inherited read roots,
  // computed from the parent session scope + the child's cwd — the same value
  // the child's own fork manager (fork-dispatch.ts) carries. Seeded as the
  // grandchild manager's parentReadRoots so a read-open (or `/allow-dir`-
  // widened) scope propagates transitively to grandchild `agent` forks —
  // notably the hypothesis agents `/diagnose` dispatches via the `agent` tool
  // with per-call worktree cwds. Mirrors subagent/child-config.ts:305.
  const childInheritedReadRoots = resolveChildManagerReadRoots(
    ctx.getReadScopeInputs?.(),
    currentCwd,
  );
  // Root (depth-0) session id (#2442): this executor's inherited root, or its
  // own parent's id when it sits at depth 0. Seeds the grandchild manager, the
  // child executor, and the nested skill executor so every descendant credits
  // artifacts to the root record (child-attribution.ts).
  const rootSessionId = ctx.parentRootSessionId ?? ctx.parentSession.sessionId;
  // #652: the model this skill child EFFECTIVELY runs — its fork manager
  // (fork-dispatch.ts, sessionModel = ctx.defaultModel) coerces a Claude child
  // forced onto openai-compatible to the session model. Its own `agent` forks
  // need that as their substitute, mirroring subagent/child-config.helpers.ts.
  const effectiveChildModel = childConfig.model === undefined ? undefined
    : coerceCrossProviderChildModel(String(childConfig.model), ctx.defaultModel).model;
  const childManager = buildSkillChildManager(ctx, signal, currentCwd, childInheritedReadRoots, rootSessionId, effectiveChildModel);
  // `journalView` IS the executor's parent: the caller backfills its
  // `sessionId` + `messageJournal` after the fork returns (fork-dispatch.ts).
  const childExecutor = new SubagentExecutor({
    subagentManager: childManager,
    isolatedWorktreePath: childConfig.isolatedWorktreePath,
    parentSession: Object.assign(journalView, createStubParentSession(signal)),
    ...(rootSessionId !== undefined ? { parentRootSessionId: rootSessionId } : {}),
    defaultConfig: {
      model: childConfig.model,
      apiKey: ctx.apiKey,
      ...(ctx.baseUrl !== undefined ? { baseUrl: ctx.baseUrl } : {}),
      // OpenAI endpoint peer of `baseUrl`. Without it, when this skill-forked
      // grandchild SubagentExecutor dispatches an `agent` at the depth cap,
      // its restricted-provider fallback (subagent-executor.ts
      // buildSkillRestrictedProvider, which reads `defaultConfig.openaiBaseUrl`)
      // gets no baseURL and an OpenAI-routed great-grandchild POSTs to
      // api.openai.com. Mirrors the CLI SubagentExecutor wiring (chat/daemon/bootstrap).
      ...(ctx.openaiBaseUrl !== undefined ? { openaiBaseUrl: ctx.openaiBaseUrl } : {}),
      ...(ctx.xaiBaseUrl !== undefined ? { xaiBaseUrl: ctx.xaiBaseUrl } : {}),
      // Fix B (#skill-recursion): thread skillDispatchName so buildChildConfig
      // propagates it to unnamed agent grandchildren at depth+2.  Source from
      // baseConfig (the CURRENT fork's identity) — ctx.skillDispatchName is the
      // PARENT executor's context, which is undefined for a top-level dispatch.
      ...(baseConfig.skillDispatchName !== undefined
        ? { skillDispatchName: baseConfig.skillDispatchName }
        : {}),
    } as AgentConfig,
    // Inherit origin from the skill executor; `depth + 1` makes grandchild
    // `agent`-dispatch rows carry actor:'subagent'.
    ...(ctx.surface !== undefined ? { surface: ctx.surface } : {}),
    defaultSubagentModel: ctx.defaultSubagentModel,
    childProviderFactory: ctx.childProviderFactory,
    childSkillExecutorFactory: ctx.childSkillExecutorFactory,
    // Propagate resolver so grandchild `agent` dispatches (skill-forked
    // child calling the `agent` tool) also resolve credentials by child
    // model rather than forwarding the skill-child's pre-captured apiKey.
    ...(ctx.resolveApiKeyForModel !== undefined
      ? { resolveApiKeyForModel: ctx.resolveApiKeyForModel }
      : {}),
    depth: depth + 1,
    maxDepth,
    // Forward cwd so the grandchild executor's own childManager (when it
    // recursively constructs one for great-grandchild forks) is also cwd-anchored.
    ...(currentCwd !== undefined ? { cwd: currentCwd } : {}),
    // Witness layer: forward the trace writer so the grandchild executor's
    // own childManager (depth-2+ `agent` forks under this skill child) emits
    // subagent_lifecycle events into the session trace. Mirrors cwd above.
    ...(ctx.traceWriter !== undefined ? { traceWriter: ctx.traceWriter } : {}),
    // Workspace READ channel: forward the store so the grandchild executor's
    // own childManager carries the sibling-findings preamble at depth ≥ 3.
    // Without this the fork-skill path broke the chain one depth earlier than
    // the agent-tool path (child-config.ts), which threads it at :424.
    ...(ctx.workspaceStore !== undefined ? { workspaceStore: ctx.workspaceStore } : {}),
    ...(ctx.delegationBudget !== undefined ? { delegationBudget: ctx.delegationBudget } : {}),
    ...(ctx.hookRegistry !== undefined ? { hookRegistry: ctx.hookRegistry } : {}),
    // Invariant: background dispatch requires the registry to be present
    // in every SubagentExecutor in the chain — root → skill-forked child →
    // skill-forked grandchild. Without forwarding, a plugin skill's
    // subagent calling `agent` with `mode:"background"` (the SKILL.md
    // "Dispatch N sub-agents in parallel" idiom) fast-fails synchronously
    // with the 163-byte "BackgroundAgentRegistry is not wired" error
    // before any model call. Skip forwarding only when the host surface
    // (chat / threads / telegram) intentionally omits the registry.
    ...(ctx.backgroundRegistry !== undefined
      ? { backgroundRegistry: ctx.backgroundRegistry }
      : {}),
    // Propagate effective allowlist into the grandchild SubagentExecutor so
    // depth-2 fan-out (skill → agent → depth-2) inherits the same constraints.
    // Without this, the grandchild's childProviderFactory call omits
    // allowedTools/readOnlyBash and falls back to CHILD_ALLOWED_TOOLS.
    ...(effectiveAllowed !== undefined ? { allowedTools: effectiveAllowed } : {}),
    ...(effectiveReadOnlyBash ? { readOnlyBash: true as const } : {}),
    // Named-agent registry: the skill-forked child is the primary
    // orchestrator shape (review waves, verifiers) — it must be able to
    // dispatch `agent_type`-named sub-agents. The child's model becomes
    // the grandchildren's `inherit` anchor.
    ...(ctx.agentRegistry !== undefined ? { agentRegistry: ctx.agentRegistry } : {}),
    ...(effectiveChildModel !== undefined ? { parentModel: effectiveChildModel } : {}),
  });
  // Read-scope inheritance (#547): hand THIS child's read scope to the
  // grandchild SkillExecutor so its own skill forks inherit ⊇ it.
  const childReadScope = { parentReadRoots: childInheritedReadRoots, parentCwd: currentCwd };
  const childSkillExecutor = ctx.childSkillExecutorFactory
    ? ctx.childSkillExecutorFactory(
        depth + 1, maxDepth, signal, currentCwd,
        childReadScope,
        baseConfig.skillDispatchName, journalView, // Fix A (#skill-recursion); journal view
        rootSessionId, // #2442
        effectiveAllowed, // L4-02 (#5546): thread caller cage into nested SkillExecutor
        childConfig.isolatedWorktreePath,
      )
    : undefined;
  // Pass `model` so the factory routes between AnthropicDirect /
  // OpenAICompatible per `providerForModel(model)`. Without this, every
  // skill-forked child inherits the legacy hardcoded
  // AnthropicDirectProvider — meaning an OpenAI-routed parent silently
  // dispatches every skill subagent to api.anthropic.com.
  //
  // Invariant: effective allowlist and readOnlyBash are passed through the
  // factory — keeping subagentExecutor, skillExecutor, readOnlyMemory, and
  // readOnlyBash intact in the resulting provider. No post-fork provider
  // override; this is the single source of truth for the child's permissions.
  childConfig.provider = ctx.childProviderFactory({
    childExecutor,
    ...(childSkillExecutor !== undefined ? { childSkillExecutor } : {}),
    ...(childConfig.model !== undefined ? { model: childConfig.model } : {}),
    ...(effectiveAllowed !== undefined ? { allowedTools: effectiveAllowed } : {}),
    ...(effectiveReadOnlyBash ? { readOnlyBash: true } : {}),
    // Ground-state scope (#5013 item 4): only the ground-state skill gets the
    // unverified prefix on workspace_publish. skillDispatchName is set by the
    // fork caller and matches the skill registry key for ground-state.
    ...(baseConfig.skillDispatchName === 'ground-state' ? { isGroundState: true } : {}),
    origin: skillChildOrigin(depth + 1, baseConfig.skillDispatchName, currentCwd),
  });

  return { childConfig, childManager };
}
