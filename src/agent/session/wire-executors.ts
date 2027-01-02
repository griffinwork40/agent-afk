/**
 * Invariant: shared executor wiring for every top-level surface (REPL,
 * `afk chat`, Telegram, daemon). The construction ORDER below is load-bearing —
 * each step closes over the ones above it:
 *   1. SubagentManager          — the single root manager for all forked children
 *   2. childProviderFactory     — routes child model → AnthropicDirect / OpenAICompatible
 *   3. agentRegistry            — named-agent scan (builtin + user + project)
 *   4. childSkillExecutorFactory— depth-aware factory for nested skill children
 *   5. SubagentExecutor         — wires the `agent` tool
 *   6. SkillExecutor            — wires the `skill` tool
 *   7. ComposeExecutor          — wires the `compose` tool
 *
 * Exactly ONE {@link SubagentManager} is constructed per call and shared by
 * every executor. Callers must reuse the returned `rootManager` rather than
 * building a second one: read-scope inheritance (#547), the abort graph, and
 * the subagent-success rollup are all keyed to that single instance.
 *
 * Per-surface differences are expressed as explicit parameters on
 * {@link WireExecutorsOptions} — never as `if (surface === …)` branching in
 * here. Three pairs of fields exist purely to preserve pre-existing per-surface
 * wiring asymmetries (`model`/`managerParentModel`, `cwd`/`nestedCwd`,
 * `traceWriter`/`skillTraceWriter`); each is documented at its declaration.
 */
import { endpointKeysOpt } from '../auth/endpoint-keys.js';
import { SubagentManager } from '../subagent.js';
import { SubagentExecutor } from '../tools/subagent-executor.js';
import { SkillExecutor } from '../tools/skill-executor.js';
import { ComposeExecutor } from '../tools/compose-executor.js';
import {
  createChildProviderFactory,
  createChildSkillExecutorFactory,
  resolveMaxNestingDepth,
} from '../tools/nesting.js';
import { loadAgentRegistry } from '../agents/index.js';
import { discoverPluginAgents } from '../tools/skill-bridge.js';
import { resolveDelegationBudgetConfig, DelegationBudget } from '../tools/delegation-budget.js';
import { ContinuationRegistry, type ContinuationLimits } from '../subagent/continuation-registry.js';
import { releaseChainWorktree, repoRootFromWorktreePath } from '../tools/subagent/continuation-worktree.js';
import type { SubagentExecutorContext } from '../tools/subagent-executor.js';
import type { BackgroundAgentRegistry } from '../background-registry.js';
import type { TraceSink } from '../trace/writer.js';
import type { Surface } from '../awareness/types.js';
import type { AgentModelInput } from '../types.js';
import type { WorkspaceStore } from '../workspace/index.js';
import { inboundAttachmentRegistry } from '../content/attachment-registry.js';
import type { SdkPluginConfig } from '../types/sdk-types.js';
import type { HookRegistry } from '../hooks.js';
import type { SubagentManagerOptions } from '../subagent/fork-types.js';
import { hookRegistryOpt, skillScopeOpts } from './wire-executors.scope.js';
import type { ChildGateOptions } from '../tools/nesting.can-use-tool.js';

/** Options for {@link wireExecutors}. */
export interface WireExecutorsOptions extends ChildGateOptions {
  /**
   * User-facing surface that owns these executors. Threaded into the root
   * manager (so forked `agent`-tool children inherit `origin` instead of
   * `'unknown'`) and onto every executor for routing-decision telemetry.
   */
  surface: Surface;
  /**
   * The parent-session view the executors fork from. Surfaces that construct
   * their session AFTER the executors pass a deferred proxy whose getters read
   * through a mutable ref, so a mid-session swap stays transparent; the daemon
   * passes a stub bound to its own abort signal.
   */
  parentSession: SubagentExecutorContext['parentSession'];
  /** Parent credential. May be undefined when only per-model resolution applies. */
  apiKey: string | undefined;
  /**
   * The dispatching session's model. Used as `defaultModel` (skill/compose)
   * and as the `inherit` anchor for named-agent model resolution.
   */
  model: AgentModelInput;
  /**
   * The model that {@link WireExecutorsOptions.apiKey} was resolved FROM.
   * Distinct from `model` on purpose: the root manager derives its fork-time
   * credential-fallback provider via `providerForModel(parentModel)`, so it
   * must key off the credential's own model (`getModel()` on the CLI surfaces,
   * which may differ from a `--model`-overridden session model) or the
   * fallback can cross the provider boundary.
   */
  managerParentModel: AgentModelInput;
  /** Resolved default model for dispatches that omit one. */
  defaultSubagentModel: AgentModelInput;
  /**
   * Per-model credential resolver (canonically `getApiKeyForModel`). Injected
   * rather than imported so this module stays free of a `src/cli` dependency.
   */
  resolveApiKeyForModel: (model: string) => string | undefined;
  /**
   * Raw base system prompt (pre-assembly) inherited by forked children and
   * compose nodes — intentionally excludes ROUTING_DIRECTIVE and
   * TOOL_SYSTEM_PROMPT so children stay task workers. Compose coerces
   * `undefined` to `''`.
   */
  systemPrompt?: string;
  /**
   * The BARE operator overlay (AFK.md / afk.config.json `systemPrompt` /
   * AFK_SYSTEM_PROMPT, or a per-chat override): no framework base, no header.
   * Forwarded to the `agent` executor so unnamed children, which receive the
   * lean worker prompt instead of {@link WireExecutorsOptions.systemPrompt},
   * still carry the operator's instructions (#3324). Omit when none.
   */
  operatorOverlay?: string;
  /** Anthropic-compatible endpoint forwarded to children. */
  baseUrl?: string;
  /** OpenAI-compatible endpoint forwarded to OpenAI-routed children. */
  openaiBaseUrl?: string;
  /** xAI endpoint forwarded to xAI-routed children. */
  xaiBaseUrl?: string;
  /**
   * Session/worktree cwd. Anchors the root manager, the named-agent scan, the
   * nested skill-executor factory, and compose DAG nodes.
   */
  cwd?: string;
  /**
   * Cwd for the `agent`/`skill` executors themselves, which anchors depth ≥ 2
   * forks and skill-dispatched subagents.
   *
   * Contract: separate from {@link WireExecutorsOptions.cwd} because Telegram
   * historically set cwd on the manager/registry/compose path but NOT on these
   * two executors. Surfaces that want uniform anchoring pass the same value for
   * both; Telegram passes `undefined` here to preserve its existing (narrower)
   * behaviour. Collapsing the two would be a behaviour change, not a refactor.
   */
  nestedCwd?: string;
  /**
   * Witness-layer writer for the root manager, the `agent` executor, and
   * compose DAG nodes.
   */
  traceWriter?: TraceSink;
  /**
   * Witness-layer writer for the `skill` executor and the nested
   * skill-executor factory.
   *
   * Contract: separate from {@link WireExecutorsOptions.traceWriter} because
   * Telegram traces its manager/agent/compose paths but leaves skill forks
   * untraced. Other surfaces pass the same writer for both.
   */
  skillTraceWriter?: TraceSink;
  /**
   * Registry backing `agent` dispatches with `mode: 'background'`. Only the
   * REPL wires one; elsewhere background dispatch reports as unconfigured
   * rather than silently downgrading to foreground.
   */
  backgroundRegistry?: BackgroundAgentRegistry;
  /**
   * Surface wakes an idle prompt when a background result lands (TTY REPL
   * only). Forwarded to the root `agent` executor; see
   * SubagentExecutorContext.backgroundAutoWake.
   */
  backgroundAutoWake?: () => boolean;
  /**
   * Live probe: will BgResultNotifier buffer the result for the next user
   * message? Forwarded alongside backgroundAutoWake so `resolveBackgroundDelivery`
   * can distinguish `next-message` (deliver enabled) from `manual-join`
   * (AFK_BG_AUTO_DELIVER=0, notifier disabled). See SubagentExecutorContext.backgroundAutoDeliver.
   */
  backgroundAutoDeliver?: () => boolean;
  /**
   * Sink for named-agent scan warnings (e.g. a user agent file shadowing a
   * tool-restricted builtin). When omitted, `loadAgentRegistry` uses its
   * default writer.
   */
  agentRegistryWarn?: (message: string) => void;
  /** Shared workspace store forwarded to compose DAG nodes. */
  workspaceStore?: WorkspaceStore;
  /**
   * Session label for the subagent-log directory
   * (`~/.afk/state/subagent-logs/<sessionLabel>/`).  Forwarded to the root
   * `SubagentManager` so the log writer and `/tasks` reader use the same key.
   */
  sessionLabel?: string;
  /**
   * Executor-tree plugin scope (#3442). Defined => the SOLE plugin source for
   * plugin-agent discovery, the root `skill` executor, and every nested skill
   * executor at all depths (`[]` => no plugins). Undefined => scan every plugin
   * root, exactly as before. Compose is untouched (INV-028).
   */
  pluginConfigs?: SdkPluginConfig[];
  /**
   * Skill allowlist (#3442) enforced by the root and every nested `skill`
   * executor: exact string equality on the requested name (`plugin:name` etc.
   * must be listed verbatim; bare `name` authorizes only `name`). Undefined =>
   * no gate.
   */
  skillAllowlist?: readonly string[];
  /**
   * Hook registry (#3442) for the root manager and the nested managers built
   * with stub parents (agent-tool depth 2+, skill forks, skill-child agent
   * forks), so SubagentStart/Stop fire at every depth. Undefined => unchanged.
   */
  hookRegistry?: HookRegistry;
}

/** The wired executor set returned by {@link wireExecutors}. */
export interface WiredExecutors {
  /**
   * The single root manager shared by all three executors. Reuse it — do not
   * construct another for the same session.
   */
  rootManager: SubagentManager;
  subagentExecutor: SubagentExecutor;
  skillExecutor: SkillExecutor;
  composeExecutor: ComposeExecutor;
  /**
   * The continuation registry for this session. Exposed so callers can invoke
   * `continuationRegistry.dispose()` at session end to release any worktrees
   * kept for continuation chains. `createWiredExecutors` calls this from its
   * own `dispose()`.
   */
  continuationRegistry: ContinuationRegistry;
  /** Broadcast a new default subagent model to all three executors. */
  setDefaultSubagentModel: (model: AgentModelInput) => void;
}

/**
 * Background-dispatch fields for the root `agent` executor: the registry plus
 * the surface probes that drive `resolveBackgroundDelivery`. Only the `agent`
 * tool reads the probes (to pick a truthful delivery note), so skill/compose
 * keep the bare registry.
 */
function agentBackgroundOpts(
  opts: Pick<WireExecutorsOptions, 'backgroundRegistry' | 'backgroundAutoWake' | 'backgroundAutoDeliver'>,
): Pick<WireExecutorsOptions, 'backgroundRegistry' | 'backgroundAutoWake' | 'backgroundAutoDeliver'> {
  return {
    ...(opts.backgroundRegistry !== undefined ? { backgroundRegistry: opts.backgroundRegistry } : {}),
    ...(opts.backgroundAutoWake !== undefined ? { backgroundAutoWake: opts.backgroundAutoWake } : {}),
    ...(opts.backgroundAutoDeliver !== undefined ? { backgroundAutoDeliver: opts.backgroundAutoDeliver } : {}),
  };
}

/**
 * `defaultConfig` for the root `agent` executor. Extracted from
 * {@link wireExecutors} (function-size ceiling). Conditional spreads keep an
 * absent option an absent key.
 */
function agentDefaultConfig(
  opts: Pick<WireExecutorsOptions, 'apiKey' | 'systemPrompt' | 'operatorOverlay' | 'baseUrl' | 'openaiBaseUrl' | 'xaiBaseUrl'>,
): SubagentExecutorContext['defaultConfig'] {
  return {
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts.operatorOverlay !== undefined ? { operatorOverlay: opts.operatorOverlay } : {}),
    ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.openaiBaseUrl !== undefined ? { openaiBaseUrl: opts.openaiBaseUrl } : {}),
    ...(opts.xaiBaseUrl !== undefined ? { xaiBaseUrl: opts.xaiBaseUrl } : {}),
  };
}

/**
 * Step 4 of {@link wireExecutors}: the depth-aware nested skill-executor
 * factory. Extracted (function-size ceiling); the positional order matches
 * `createChildSkillExecutorFactory`. The workspace store is the READ channel at
 * every nesting depth (a skill dispatched BY a skill otherwise gets a
 * store-less executor and its forks lose the preamble); the trailing #3442
 * scope args carry pluginConfigs / skillAllowlist / hookRegistry to every depth.
 */
/** #5597: return type for buildChildSkillFactory — factory + live model ref. */
interface ChildSkillFactoryResult {
  factory: ReturnType<typeof createChildSkillExecutorFactory>;
  modelRef: { current: AgentModelInput | undefined };
}

function buildChildSkillFactory(
  opts: WireExecutorsOptions,
  childProviderFactory: ReturnType<typeof createChildProviderFactory>,
  agentRegistry: ReturnType<typeof loadAgentRegistry>,
  delegationBudget: DelegationBudget | undefined,
  onSubagentSucceeded: NonNullable<import('../subagent/fork-types.js').SubagentManagerOptions['onSubagentSucceeded']>,
  // #3961: shared billing-stream registry; #5597: ref owned here so wireExecutors stays within ceiling.
  parentBillingStreams?: Set<Promise<void>>,
): ChildSkillFactoryResult {
  const modelRef: { current: AgentModelInput | undefined } = { current: opts.defaultSubagentModel };
  const factory = createChildSkillExecutorFactory(
    opts.model,
    opts.apiKey,
    childProviderFactory,
    opts.baseUrl,
    opts.skillTraceWriter,
    opts.backgroundRegistry,
    opts.cwd,
    opts.resolveApiKeyForModel,
    opts.surface,
    opts.defaultSubagentModel,
    agentRegistry,
    opts.openaiBaseUrl,
    opts.xaiBaseUrl,
    opts.workspaceStore,
    delegationBudget,
    opts.pluginConfigs,
    opts.skillAllowlist,
    opts.hookRegistry,
    onSubagentSucceeded,
    parentBillingStreams,
    modelRef,
  );
  return { factory, modelRef };
}

/**
 * Build a ContinuationRegistry with its worktree-release evict callback wired.
 * Extracted from wireExecutors to stay within the 200-line ceiling.
 * Exported so tests can use the same factory instead of maintaining hand-rolled
 * copies of the onEvict callback (#4957). Optional `limits` let callers (e.g.
 * tests) override per-chain round/continuation caps without touching the evict
 * logic.
 */
export function buildContinuationRegistry(traceWriter: TraceSink | undefined, limits?: ContinuationLimits): ContinuationRegistry {
  const registry = new ContinuationRegistry(limits);
  // Release any worktree kept for a chain when it is evicted from the 256-cap
  // or disposed at session end (#4266). Best-effort: the callback never throws.
  registry.onEvict = (chain) => {
    if (chain.isolatedWorktreePath === undefined) return;
    // Resolve repoRoot from worktreePath: afk worktrees live under
    // <repoRoot>/.afk-worktrees/<slug>, so parent of parent is the repo root.
    const repoRoot = repoRootFromWorktreePath(chain.isolatedWorktreePath);
    if (repoRoot === undefined) return;
    const p = releaseChainWorktree({ repoRoot, worktreePath: chain.isolatedWorktreePath, chainId: chain.chainId, registry, traceWriter }).catch(() => { /* best-effort */ });
    registry.registerReleaseWrite(p);
  };
  return registry;
}

/**
 * Step 1 of {@link wireExecutors}: construct the single root SubagentManager.
 * Extracted to stay within the 200-line ceiling; takes all params explicitly
 * so it closes over nothing from the outer function.
 */
function buildRootManager(
  credentialOpt: Pick<SubagentManagerOptions, 'parentCredential'>,
  model: AgentModelInput,
  baseUrlOpt: Pick<SubagentManagerOptions, 'baseUrl'>,
  cwdOpt: Pick<SubagentManagerOptions, 'cwd'>,
  traceOpt: Pick<SubagentManagerOptions, 'traceWriter'>,
  surface: Surface,
  opts: Pick<WireExecutorsOptions, 'workspaceStore' | 'sessionLabel' | 'hookRegistry' | 'resolveApiKeyForModel'>,
): SubagentManager {
  return new SubagentManager({
    ...credentialOpt,
    sessionModel: model, // #652 coercion substitute: the session's real model, not the key's source model
    ...baseUrlOpt,
    ...endpointKeysOpt(opts.resolveApiKeyForModel),
    ...cwdOpt,
    ...traceOpt,
    surface,
    ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
    ...(opts.sessionLabel !== undefined ? { sessionLabel: opts.sessionLabel } : {}),
    ...hookRegistryOpt(opts),
  });
}

/**
 * Construct the `agent` / `skill` / `compose` executor trio plus the single
 * root {@link SubagentManager} they share.
 *
 * @see WireExecutorsOptions for the per-surface parameters.
 */
export function wireExecutors(opts: WireExecutorsOptions): WiredExecutors {
  const {
    surface,
    parentSession,
    apiKey,
    model,
    managerParentModel,
    defaultSubagentModel,
    resolveApiKeyForModel,
    systemPrompt,
    baseUrl,
    openaiBaseUrl,
    xaiBaseUrl,
    cwd,
    nestedCwd,
    traceWriter,
    skillTraceWriter,
    backgroundRegistry,
    agentRegistryWarn,
  } = opts;

  // Conditional spreads (rather than `field: value` with a possibly-undefined
  // value) are preserved from the original call sites so an absent option stays
  // an absent key.
  const baseUrlOpt = baseUrl !== undefined ? { baseUrl } : {};
  const openaiBaseUrlOpt = openaiBaseUrl !== undefined ? { openaiBaseUrl } : {};
  const xaiBaseUrlOpt = xaiBaseUrl !== undefined ? { xaiBaseUrl } : {};
  const cwdOpt = cwd !== undefined ? { cwd } : {};
  const nestedCwdOpt = nestedCwd !== undefined ? { cwd: nestedCwd } : {};
  const traceOpt = traceWriter !== undefined ? { traceWriter } : {};
  const skillTraceOpt = skillTraceWriter !== undefined ? { traceWriter: skillTraceWriter } : {};
  const apiKeyOpt = apiKey !== undefined ? { apiKey } : {}; // used by skill/compose/agent executors below
  const credentialOpt = apiKey !== undefined ? { parentCredential: { key: apiKey, sourceModel: managerParentModel } } : {}; // #2844 paired for rootManager
  const bgRegistryOpt = backgroundRegistry !== undefined ? { backgroundRegistry } : {};
  // Match loadAgentRegistry's default sink so plugin discovery remains audible
  // on non-interactive surfaces that do not provide a boot-warning collector.
  const registryWarn = agentRegistryWarn ?? ((message: string) => process.stderr.write(message + '\n'));
  // Session-static snapshot shared by all root executors and inherited by
  // descendants. Do not resolve inside execute(): sibling calls must not see
  // different caps if the process environment changes during the session.
  const maxDepth = resolveMaxNestingDepth();

  // Delegation budget: tree-wide spawn limits. Resolved once at the root and
  // shared by reference through every executor and child config. Opt-in: when
  // no AFK_MAX_CONCURRENT_CHILDREN_PER_AGENT / AFK_MAX_CONCURRENT_AGENTS / AFK_MAX_TOTAL_AGENTS
  // env vars are set, this is undefined and budget checks are skipped.
  const budgetConfig = resolveDelegationBudgetConfig();
  const delegationBudget = budgetConfig !== undefined ? new DelegationBudget(budgetConfig) : undefined;
  const budgetOpt = delegationBudget !== undefined ? { delegationBudget } : {};
  // Continuation chains (docs/subagent-continuation.md, D2): one in-memory
  // registry per root session, shared by reference with nested executors.
  const continuationRegistry = buildContinuationRegistry(traceWriter);

  // 1. The single root manager. Every executor below reads through this
  //    instance; a second manager would fork children outside the abort graph
  //    and outside the parent's read scope.
  //
  //    Workspace READ channel: the store must reach the MANAGER, not just the
  //    child providers below. The two channels are separate and each is
  //    load-bearing — the provider factory (step 2) registers the
  //    `workspace_publish` handler against the shared store (WRITE), while the
  //    manager is what feeds `assembleChildConfig` → `injectWorkspacePreamble`
  //    (subagent/fork-child-config.ts:107), which queries relevant entries and
  //    injects them into the child's system prompt (READ). Omitting it here left
  //    every depth-1 `agent`/`skill` fork on every surface able to publish but
  //    blind to what its siblings had already published.
  const rootManager = buildRootManager(credentialOpt, model, baseUrlOpt, cwdOpt, traceOpt, surface, opts);

  // 2. Routes each child model to AnthropicDirect / OpenAICompatible, pointing
  //    OpenAI-routed children at the configured local shim when set.
  const gateOpt = opts.childCanUseTool !== undefined ? { childCanUseTool: opts.childCanUseTool } : {};
  const childProviderFactory = createChildProviderFactory({
    ...openaiBaseUrlOpt,
    ...gateOpt,
    ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
  });

  // 3. Named-agent registry: session-static scan enabling `agent_type`
  //    dispatch at every depth.
  const agentRegistry = loadAgentRegistry({
    ...cwdOpt,
    // Same sink both scanners report through: a malformed plugin agent file
    // now warns exactly like a malformed user/project one (#752) instead of
    // vanishing silently ahead of the merge below.
    pluginAgents: discoverPluginAgents(opts.pluginConfigs, registryWarn),
    warn: registryWarn,
  });

  // 4. Shared by the `agent` and `skill` executors so plugin skill children
  //    nest with identical depth-aware wiring at every hop.
  const onSubagentSucceeded = (usage: import('../subagent/result.js').SubagentTrace['usage'], cost: number | undefined): void => rootManager.reportSubagentCompletion(usage, cost);
  // #5597: modelRef is owned by buildChildSkillFactory; setDefaultSubagentModel mutates it.
  const { factory: childSkillExecutorFactory, modelRef: defaultSubagentModelRef } = buildChildSkillFactory(opts, childProviderFactory, agentRegistry, delegationBudget, onSubagentSucceeded, rootManager.billingStreamRegistry);

  // 5. `agent` tool.
  const subagentExecutor = new SubagentExecutor({
    subagentManager: rootManager,
    parentSession,
    surface,
    defaultConfig: agentDefaultConfig(opts),
    defaultSubagentModel,
    childProviderFactory,
    childSkillExecutorFactory,
    ...agentBackgroundOpts(opts),
    resolveApiKeyForModel,
    // Top-level wiring → explicit depth 0. See SubagentExecutorContext.depth
    // for why this is required rather than defaulted.
    depth: 0,
    maxDepth,
    ...nestedCwdOpt,
    agentRegistry,
    inboundAttachmentRegistry,
    parentModel: model,
    ...traceOpt,
    // Workspace READ channel for depth ≥ 2 `agent` forks. The root manager above
    // covers depth 1; this covers the nested managers buildChildConfig creates,
    // exactly as traceOpt does. See SubagentExecutorContext.workspaceStore.
    ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
    ...budgetOpt,
    continuationRegistry,
    ...hookRegistryOpt(opts), // depth-2+ nested managers (child-config.ts)
  });

  // 6. `skill` tool.
  const skillExecutor = new SkillExecutor({
    parentSession,
    onSubagentSucceeded,
    surface,
    defaultModel: model,
    defaultSubagentModel,
    ...apiKeyOpt,
    childProviderFactory,
    childSkillExecutorFactory,
    agentRegistry,
    ...bgRegistryOpt,
    ...baseUrlOpt,
    ...openaiBaseUrlOpt,
    ...xaiBaseUrlOpt,
    resolveApiKeyForModel,
    ...skillTraceOpt,
    ...nestedCwdOpt,
    maxDepth,
    // Read-scope inheritance (#547): skill-forked children inherit the parent
    // session's read scope via the root manager — symmetric with the `agent`
    // tool. Read fresh so mid-session setCwd re-anchors are reflected.
    getReadScopeInputs: () => rootManager.getReadScopeInputs(),
    // Workspace READ channel for INLINE skill handlers only. Fork-path skill
    // children already inherit it via childProviderFactory + rootManager; an
    // inline handler (`/mint` phases, `/audit-fit`) builds its own manager, so
    // the store has to reach it as data on SkillExecutionContext.
    ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
    ...budgetOpt,
    ...skillScopeOpts(opts), // #3442 pluginConfigs / skillAllowlist / hookRegistry
    // #3961: root's billing-stream registry so skill-fork managers at every depth
    // propagate abandoned streams into rootManager.getPendingChildBillingStreams().
    parentBillingStreams: rootManager.billingStreamRegistry,
  });

  // 7. `compose` tool. Nodes receive the raw base prompt so they stay task
  //    workers that cannot spawn nested DAGs or recurse into skills.
  const composeExecutor = new ComposeExecutor({
    parentSession,
    defaultModel: model,
    defaultSubagentModel,
    ...apiKeyOpt,
    credentialModel: managerParentModel, // key's source model, not session routing model
    resolveApiKeyForModel,
    getReadScopeInputs: () => rootManager.getReadScopeInputs(),
    ...baseUrlOpt,
    ...openaiBaseUrlOpt,
    ...cwdOpt,
    systemPrompt: systemPrompt ?? '',
    surface,
    depth: 0,
    maxDepth,
    ...traceOpt,
    ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
    agentRegistry,
    ...budgetOpt,
    ...gateOpt, // surface approval gate for compose DAG nodes
  });

  const setDefaultSubagentModel = (m: AgentModelInput): void => {
    defaultSubagentModelRef.current = m; // #5597: propagates to depth-≥2 skill closures
    subagentExecutor.setDefaultSubagentModel(m);
    skillExecutor.setDefaultSubagentModel(m);
    composeExecutor.setDefaultSubagentModel(m);
  };

  return { rootManager, subagentExecutor, skillExecutor, composeExecutor, continuationRegistry, setDefaultSubagentModel };
}
