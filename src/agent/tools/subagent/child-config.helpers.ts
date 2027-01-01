/**
 * Named helpers extracted from `buildChildConfig` (function-size ceiling).
 * Each takes only the inputs it needs as explicit parameters — no closures
 * over the enclosing locals of `buildChildConfig`.
 *
 * @module agent/tools/subagent/child-config.helpers
 */

import type { ModelProvider } from '../../provider.js';
import { CHILD_ALLOWED_TOOLS, buildSkillRestrictedProvider, createStubParentSession } from '../nesting.js';
import { resolveAgentToolAccess } from '../../agents/index.js';
import { composeUnnamedWorkerPrompt } from '../system-prompt.js';
import { isChildReplaySafe } from './retry-safety.js';
import { isChildWriteCapable } from './write-capability.js';
import { narrowToCage, scopedDelegateCage } from '../tool-policy.js';
import { SubagentManager } from '../../subagent.js';
import { coerceCrossProviderChildModel } from '../../subagent/child-model-fallback.js';
import { agentChildOrigin, chainCanUseTool, childGateFor } from '../nesting.can-use-tool.js';
import { applyRootOverrides, resolveNamedAgentToolPolicy } from '../dispatch-preparation.js';
import type { CanUseTool } from '../../types.js';
import type { RegisteredAgent, AgentRegistry } from '../../agents/index.js';
import type { AgentDefinition } from '../../types/sdk-types.js';
import type { IAgentSession } from '../../types.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { EffortLevel } from '../../types/sdk-types.js';
import type { ReadScopeInputs } from '../../subagent-read-scope.js';
import type { SubagentExecutor, SubagentExecutorContext } from '../subagent-executor.js';
import type { AgentInput } from './input-parse.js';
import type { BuildChildConfigArgs, ChildParentSession } from './child-config.js';

// ─── Tool access ─────────────────────────────────────────────────────────────

export interface ResolvedChildToolAccess {
  resolvedAccess: ReturnType<typeof resolveAgentToolAccess> | undefined;
  effectiveAllowedTools: string[] | undefined;
  effectiveReadOnlyBash: boolean;
  childWriteCapable: boolean;
  childSideEffectFree: boolean;
}

/**
 * Resolve the child's tool allowlist, bash-read-only gate, write-capability
 * flag, and side-effect-free flag. Composition is fail-closed:
 *   allowlist = def ∩ cage  (when both exist; either alone otherwise)
 *   bash gate = def ∨ cage
 * Also emits a stderr warning for any fail-closed token drops.
 */
export function resolveChildToolAccess(
  namedAgent: RegisteredAgent | undefined,
  cageAllowedTools: string[] | undefined,
  cageReadOnlyBash: boolean | undefined,
  agentRegistry: AgentRegistry | undefined,
): ResolvedChildToolAccess {
  // Fifth shared pre-fork stage (#4042 Stage 3): use the shared base so the
  // bashReadOnly flag and the resolvedAccess object derive from one predicate on
  // both the agent-tool and compose paths.
  const base = namedAgent !== undefined ? resolveNamedAgentToolPolicy(namedAgent) : undefined;
  const resolvedAccess = base?.resolvedAccess;

  const effectiveAllowedTools = narrowToCage(resolvedAccess?.allowedTools, cageAllowedTools);
  const effectiveReadOnlyBash =
    cageReadOnlyBash === true || base?.bashReadOnly === true;

  const childWriteCapable = isChildWriteCapable(effectiveAllowedTools, effectiveReadOnlyBash);

  const childSideEffectFree = isChildReplaySafe({
    effectiveAllowedTools,
    nestedAgentTypes: resolvedAccess?.nestedAgentTypes,
    ...(agentRegistry !== undefined
      ? {
          resolveNestedAgent: (name: string) => {
            const leaf = agentRegistry.get(name);
            if (leaf === undefined) return undefined;
            const leafAccess = resolveAgentToolAccess(leaf, CHILD_ALLOWED_TOOLS);
            return {
              allowedTools: leafAccess.allowedTools,
              bashReadOnly: leafAccess.bashReadOnly,
              nestedAgentTypes: leafAccess.nestedAgentTypes,
            };
          },
        }
      : {}),
  });

  if (resolvedAccess !== undefined && resolvedAccess.droppedTokens.length > 0) {
    process.stderr.write(
      `[afk] agents: agent_type ${JSON.stringify(namedAgent?.name)}: ` +
        `unknown tool token(s) dropped fail-closed: ${resolvedAccess.droppedTokens.join(', ')}\n`,
    );
  }

  return { resolvedAccess, effectiveAllowedTools, effectiveReadOnlyBash, childWriteCapable, childSideEffectFree };
}

/**
 * Per-dispatch cage override for a scoped delegate (#5638 regression).
 * When the dispatching executor's owner named `agentType` in a scoped
 * `Agent(X)` grant and the executor was wired with a ceiling, the target
 * keeps the tools its own definition declares (bounded by the ceiling; see
 * `scopedDelegateCage`) and its executor inherits that same ceiling.
 * Returns `{}` (no override) in every other case, including inherit-all
 * targets, so the #5546 narrowing stays in force.
 */
export function scopedDispatchArgs(
  ctx: Pick<SubagentExecutorContext, 'allowedTools' | 'nestedAgentAllowlist' | 'delegationCeiling'>,
  agentType: string | undefined,
  namedAgent: RegisteredAgent | undefined,
): Pick<BuildChildConfigArgs, 'allowedTools' | 'delegationCeiling'> {
  const scope = ctx.nestedAgentAllowlist;
  if (scope === undefined || agentType === undefined || !scope.includes(agentType)) return {};
  if (namedAgent === undefined || ctx.delegationCeiling === undefined) return {};
  const targetTools = resolveAgentToolAccess(namedAgent, CHILD_ALLOWED_TOOLS).allowedTools;
  if (targetTools === undefined) return {};
  const cage = scopedDelegateCage(ctx.allowedTools, targetTools, ctx.delegationCeiling);
  return { ...(cage !== undefined ? { allowedTools: cage } : {}), delegationCeiling: ctx.delegationCeiling };
}

// ─── Budgets ─────────────────────────────────────────────────────────────────

export interface ResolvedChildBudgets {
  effectiveMaxTurns: number;
  effectiveMaxToolUseIterations: number;
}

/**
 * Minimal structural type covering the two fields `resolveChildBudgets` reads
 * from a named-agent definition. Wider callers that pass a full `RegisteredAgent`
 * are structurally compatible because `RegisteredAgent.definition` satisfies
 * `Pick<AgentDefinition, 'maxTurns' | 'maxToolUseIterations'>`.
 */
export type BudgetHint = { definition: Pick<AgentDefinition, 'maxTurns' | 'maxToolUseIterations'> };

/**
 * Resolve turn and tool-use-round budgets.
 * Precedence: explicit call-site > named-agent frontmatter > parse default (0 = unlimited).
 */
export function resolveChildBudgets(
  parsed: Pick<AgentInput, 'max_turns' | 'max_turns_explicit' | 'max_tool_use_iterations' | 'max_tool_use_iterations_explicit'>,
  namedAgent: BudgetHint | undefined,
): ResolvedChildBudgets {
  const effectiveMaxTurns: number =
    !parsed.max_turns_explicit && namedAgent?.definition.maxTurns !== undefined
      ? Math.max(1, Math.floor(namedAgent.definition.maxTurns))
      : (parsed.max_turns ?? 0);

  const effectiveMaxToolUseIterations: number =
    !parsed.max_tool_use_iterations_explicit &&
    namedAgent?.definition.maxToolUseIterations !== undefined
      ? Math.max(1, Math.floor(namedAgent.definition.maxToolUseIterations))
      : (parsed.max_tool_use_iterations ?? 0);

  return { effectiveMaxTurns, effectiveMaxToolUseIterations };
}

// ─── Base config object ───────────────────────────────────────────────────────

/**
 * Construct the base `AgentConfig` object from resolved fields. Provider
 * wiring happens separately in `wireChildNesting`.
 */
/**
 * Whether an effective tool allowlist has no write or shell tools, making the
 * agent read-only for the purposes of tool-convention prompt selection (#5312).
 *
 * "Write/shell" is defined as any of: edit_file, write_file, patch_apply,
 * bash, Bash (Claude-Code alias), Edit (Claude-Code alias), Write
 * (Claude-Code alias). An undefined allowlist (inherit-all) is treated as
 * NOT read-only — the agent may have write access.
 */
function isReadOnlyToolSurface(allowedTools: string[] | undefined): boolean {
  if (allowedTools === undefined) return false;
  const WRITE_OR_SHELL = new Set(['edit_file', 'write_file', 'patch_apply', 'bash', 'Bash', 'Edit', 'Write']);
  return !allowedTools.some((t) => WRITE_OR_SHELL.has(t));
}

export function buildBaseChildConfig(
  parsed: Pick<AgentInput, 'cwd' | 'writeRoots' | 'readRoots' | 'effort'>,
  namedAgent: RegisteredAgent | undefined,
  defaultConfig: SubagentExecutorContext['defaultConfig'],
  childModel: string,
  childIsOpenAI: boolean,
  resolvedChildApiKey: string | undefined,
  effectiveMaxTurns: number,
  effectiveMaxToolUseIterations: number,
  depth: number,
  maxDepth: number,
  effectiveAllowedTools?: string[] | undefined,
): AgentConfig {
  const systemPromptParts =
    namedAgent !== undefined
      ? {
          systemPrompt: namedAgent.definition.prompt,
          isNamedAgent: true as const,
          ...(isReadOnlyToolSurface(effectiveAllowedTools) ? { isReadOnlyAgent: true as const } : {}),
          // Capture effective tool list so assemblers can derive memory-prompt
          // tier from the actual grant (memory_update absent → search-only) #5310.
          ...(effectiveAllowedTools !== undefined ? { namedAgentGrantedTools: effectiveAllowedTools } : {}),
        }
      : { systemPrompt: composeUnnamedWorkerPrompt(defaultConfig.operatorOverlay), isUnnamedWorker: true as const };

  // Effort precedence: per-call > named-agent frontmatter > model default (undefined).
  // The parent's own effort is intentionally NOT inherited.
  const effectiveEffort: EffortLevel | undefined =
    parsed.effort ??
    (namedAgent?.definition.effort !== undefined &&
     typeof namedAgent.definition.effort === 'string'
      ? namedAgent.definition.effort as EffortLevel
      : undefined);

  return {
    model: childModel,
    apiKey: childIsOpenAI ? undefined : resolvedChildApiKey,
    ...systemPromptParts,
    baseUrl: childIsOpenAI ? undefined : defaultConfig.baseUrl,
    ...(defaultConfig.xaiBaseUrl !== undefined ? { xaiBaseUrl: defaultConfig.xaiBaseUrl } : {}),
    maxTurns: effectiveMaxTurns,
    maxToolUseIterations: effectiveMaxToolUseIterations,
    depth: depth + 1,
    maxDepth,
    ...applyRootOverrides(parsed),
    ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
    ...(namedAgent === undefined && defaultConfig.skillDispatchName !== undefined
      ? { skillDispatchName: defaultConfig.skillDispatchName }
      : {}),
  } as AgentConfig;
}

// ─── Nesting wiring ───────────────────────────────────────────────────────────

export interface WireChildNestingResult {
  childParentSession: ChildParentSession | undefined;
  childManager: SubagentManager | undefined;
  /** Rebuild the same provider for a different model (default-tier model fallback). */
  rebuildProvider?: (model: string) => ModelProvider;
}

interface WireChildNestingArgs {
  args: BuildChildConfigArgs;
  childConfig: AgentConfig;
  effectiveAllowedTools: string[] | undefined;
  effectiveReadOnlyBash: boolean;
  resolvedAccess: ReturnType<typeof resolveAgentToolAccess> | undefined;
  depth: number;
  maxDepth: number;
  signal: AbortSignal;
  currentCwd: string | undefined;
  createChildExecutor: (ctx: SubagentExecutorContext) => SubagentExecutor;
}

/**
 * Wire depth-2+ nesting: build the child `SubagentManager`, `SubagentExecutor`,
 * skill executor, and provider. When at the depth cap (or no factory), falls
 * back to a minimal restricted provider.
 *
 * **Side effect:** mutates `w.childConfig.provider` across a module boundary.
 * Callers must not assume `childConfig.provider` is stable after this call.
 */
export function wireChildNesting(w: WireChildNestingArgs): WireChildNestingResult {
  const { args, childConfig, effectiveAllowedTools, effectiveReadOnlyBash, resolvedAccess, depth, maxDepth, signal, currentCwd, createChildExecutor } = w;

  if (args.childProviderFactory && depth < maxDepth) {
    // #652: the model this child EFFECTIVELY runs — forkSubagent coerces a
    // Claude child forced onto openai-compatible to the dispatching session's
    // model (args.parentModel). Its own forks need that as their substitute.
    const effectiveChildModel = coerceCrossProviderChildModel(childConfig.model, args.parentModel).model ?? childConfig.model;
    const childManager = buildNestedChildManager(args, signal, currentCwd, effectiveChildModel);
    const childParentSession = createStubParentSession(signal) as ChildParentSession;

    const childExecutor = createChildExecutor({
      subagentManager: childManager,
      isolatedWorktreePath: childConfig.isolatedWorktreePath,
      parentSession: childParentSession as Pick<IAgentSession, 'sessionId' | 'getInputStreamRef' | 'abortSignal'>,
      defaultConfig: args.defaultConfig,
      ...(args.surface !== undefined ? { surface: args.surface } : {}),
      defaultSubagentModel: args.defaultSubagentModel,
      childProviderFactory: args.childProviderFactory,
      childSkillExecutorFactory: args.childSkillExecutorFactory,
      ...(args.resolveApiKeyForModel !== undefined ? { resolveApiKeyForModel: args.resolveApiKeyForModel } : {}),
      depth: depth + 1,
      maxDepth,
      ...(currentCwd !== undefined ? { cwd: currentCwd } : {}),
      ...nestedExecutorInherits(args),
      ...(args.delegationBudget !== undefined ? { delegationBudget: args.delegationBudget } : {}),
      ...(args.continuationRegistry !== undefined ? { continuationRegistry: args.continuationRegistry } : {}),
      // L4-01 (#5546): pass the intersected effectiveAllowedTools (def ∩ cage)
      // rather than the raw args.allowedTools (cage only). Without this, a
      // restricted named agent that is permitted to dispatch can spawn a
      // grandchild whose tool surface is wider than the named agent's own
      // effective allowlist.
      ...(effectiveAllowedTools !== undefined ? { allowedTools: effectiveAllowedTools } : {}),
      ...(effectiveReadOnlyBash ? { readOnlyBash: true } : {}),
      ...(args.agentRegistry !== undefined ? { agentRegistry: args.agentRegistry } : {}),
      // Scoped delegation ceiling: the bound this child's named delegates may
      // widen up to. A widened dispatch carries its parent's ceiling forward;
      // otherwise the cage this child was dispatched under is the ceiling.
      ...(resolvedAccess?.nestedAgentTypes !== undefined
        ? {
            nestedAgentAllowlist: resolvedAccess.nestedAgentTypes,
            delegationCeiling: args.delegationCeiling ?? { tools: args.allowedTools },
          }
        : {}),
      parentModel: effectiveChildModel,
      ...(args.parentRootSessionId !== undefined ? { parentRootSessionId: args.parentRootSessionId } : {}),
    });

    const childReadScope: ReadScopeInputs = { parentReadRoots: args.childInheritedReadRoots, parentCwd: currentCwd };
    const childSkillExecutor = args.childSkillExecutorFactory
      ? args.childSkillExecutorFactory(
          depth + 1, maxDepth, signal, currentCwd, childReadScope,
          args.namedAgent === undefined ? args.defaultConfig.skillDispatchName : undefined,
          childParentSession,
          args.parentRootSessionId,
          effectiveAllowedTools, // L4-02 (#5546): thread caller cage into nested SkillExecutor
          childConfig.isolatedWorktreePath,
        )
      : undefined;

    const factory = args.childProviderFactory;
    const rebuildProvider = (model: string): ModelProvider => factory({
      childExecutor,
      ...(childSkillExecutor !== undefined ? { childSkillExecutor } : {}),
      model,
      ...(effectiveAllowedTools !== undefined ? { allowedTools: effectiveAllowedTools } : {}),
      ...(effectiveReadOnlyBash ? { readOnlyBash: true } : {}),
      ...(childConfig.customTools !== undefined && childConfig.customTools.length > 0
        ? { customTools: childConfig.customTools }
        : {}),
      origin: agentChildOrigin(depth + 1, args.namedAgent?.name, args.parsed.id_prefix, currentCwd), // surface gate label + child cwd
    });
    childConfig.provider = rebuildProvider(childConfig.model);

    return { childParentSession, childManager, rebuildProvider };
  }

  // Depth-cap / no-factory child: surface gate looked up from the factory
  // (absent => undefined). Fresh callback per construction, as on the factory path.
  const capGate = (): CanUseTool | undefined =>
    childGateFor(args.childProviderFactory, agentChildOrigin(depth + 1, args.namedAgent?.name, args.parsed.id_prefix, currentCwd));
  const gateArg = (g: CanUseTool | undefined): [CanUseTool] | [] => (g !== undefined ? [g] : []);
  if (effectiveAllowedTools !== undefined || effectiveReadOnlyBash) {
    const rebuildProvider = (model: string): ModelProvider => buildSkillRestrictedProvider(
      effectiveAllowedTools ?? [...CHILD_ALLOWED_TOOLS],
      model,
      effectiveReadOnlyBash,
      args.defaultConfig.openaiBaseUrl,
      args.workspaceStore,
      ...gateArg(capGate()), // trailing arg only when a surface gate is configured
    );
    childConfig.provider = rebuildProvider(childConfig.model);
    return { childParentSession: undefined, childManager: undefined, rebuildProvider };
  }

  const gate = capGate();
  // No prebuilt provider: the session's bare resolver reads config.canUseTool.
  if (gate !== undefined) childConfig.canUseTool = chainCanUseTool(childConfig.canUseTool, gate);
  return { childParentSession: undefined, childManager: undefined };
}

// ─── Shared private helpers (also used by child-config.ts top-level helpers) ─

/**
 * Build the depth-2+ {@link SubagentManager} a nested child uses for its own
 * `agent` forks. Every input is an explicit parameter.
 *
 * @internal Exported for `child-config.ts` only; not part of the public API.
 */
export function buildNestedChildManager(
  args: Pick<BuildChildConfigArgs,
    'defaultConfig' | 'childInheritedReadRoots' | 'traceWriter' | 'surface' | 'workspaceStore' |
    'parentRootSessionId' | 'hookRegistry' | 'onSubagentSucceeded' | 'parentBillingStreams'>,
  signal: AbortSignal,
  currentCwd: string | undefined,
  sessionModel?: string,
): SubagentManager {
  return new SubagentManager({
    parentAbortSignal: signal,
    // The session's endpoint, not the child's: a model-fallback retry leaves the child's tier.
    ...(args.defaultConfig.baseUrl !== undefined ? { baseUrl: args.defaultConfig.baseUrl } : {}),
    ...(sessionModel !== undefined ? { sessionModel } : {}),
    ...(args.onSubagentSucceeded !== undefined ? { onSubagentSucceeded: args.onSubagentSucceeded } : {}),
    ...(currentCwd !== undefined ? { cwd: currentCwd } : {}),
    ...(args.childInheritedReadRoots !== undefined ? { parentReadRoots: args.childInheritedReadRoots } : {}),
    ...(args.traceWriter !== undefined ? { traceWriter: args.traceWriter } : {}),
    ...(args.surface !== undefined ? { surface: args.surface } : {}),
    ...(args.workspaceStore !== undefined ? { workspaceStore: args.workspaceStore } : {}),
    ...(args.parentRootSessionId !== undefined ? { parentRootSessionId: args.parentRootSessionId } : {}),
    ...(args.hookRegistry !== undefined ? { hookRegistry: args.hookRegistry } : {}),
    // #3961: propagate the root's billing-stream registry so depth-2+ abandoned
    // streams surface in rootManager.getPendingChildBillingStreams() at shutdown.
    ...(args.parentBillingStreams !== undefined ? { parentBillingStreams: args.parentBillingStreams } : {}),
  });
}

/**
 * Tree-wide fields the recursive child executor inherits unchanged.
 *
 * @internal Exported for `child-config.ts` only; not part of the public API.
 */
export function nestedExecutorInherits(
  args: Pick<BuildChildConfigArgs, 'traceWriter' | 'workspaceStore' | 'hookRegistry'>,
): Pick<SubagentExecutorContext, 'traceWriter' | 'workspaceStore' | 'hookRegistry'> {
  return {
    ...(args.traceWriter !== undefined ? { traceWriter: args.traceWriter } : {}),
    ...(args.workspaceStore !== undefined ? { workspaceStore: args.workspaceStore } : {}),
    ...(args.hookRegistry !== undefined ? { hookRegistry: args.hookRegistry } : {}),
  };
}
