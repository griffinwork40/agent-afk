import { AgentSession } from '../../../agent/session.js';
import type { PermissionMode } from '../../../agent/types/sdk-types.js';
import { injectHotMemory, injectGoalPrompt, injectEpisodeRecall, injectProjectRecall } from '../../../agent/memory/index.js';
import { injectCompanionPrimer } from '../../../agent/companion/index.js';
import type { ThinkingConfig, EffortLevel } from '../../../agent/types.js';
import type { AgentConfig } from '../../../agent/types.js';
import type { ModelProvider } from '../../../agent/provider.js';
import type { HookRegistry } from '../../../agent/hooks.js';
import type { TraceWriter } from '../../../agent/trace/index.js';
import { explicitProviderHints, getApiKeyForModel } from '../../shared-helpers.js';
import { tryCredentialSourceForModel } from '../../../agent/auth/credential-source.js';
import type { CliConfig } from '../../config.js';
import { resolveTopLevelAutoCompact } from '../../config/auto-compact.js';
import { MemoryStore } from '../../../agent/memory/index.js';
import { StateStore } from '../../../agent/state/state-store.js';
import { WorkspaceStore } from '../../../agent/workspace/workspace-store.js';
import { getStateDatabasePath } from '../../../paths.js';
import { env } from '../../../config/env.js';
import { isExplicitlyEnabled } from '../../../config/env-helpers.js';

/**
 * Dependencies for constructing a fresh `AgentSession`. Captures everything
 * the constructor block reads so `buildAgentSession` can be called both from
 * `bootstrapSession` (initial) and from the mid-session swap path.
 */
export interface BuildAgentSessionDeps {
  model: string;
  resumeConfig: Partial<AgentConfig>;
  systemPrompt: string | undefined;
  systemPromptSource: string | undefined;
  thinking: ThinkingConfig | undefined;
  effort: EffortLevel | undefined;
  maxOutputTokens: number | undefined;
  /**
   * Opt-in top-level tool-use-round ceiling (from AFK_MAX_TOOL_USE_ITERATIONS).
   * `undefined` = unlimited (no behavior change). Flows to
   * `AgentConfig.maxToolUseIterations` and hits both providers via
   * `resolveMaxToolIterations()`. Top-level only — subagent forks set their own.
   */
  maxToolUseIterations: number | undefined;
  /**
   * Session-wide USD budget ceiling from `AFK_MAX_BUDGET_USD`.
   * `undefined` = uncapped (no behavior change for operators who have not set
   * the variable). Flows to `AgentConfig.maxBudgetUsd` and is enforced by
   * `stream-consumer.ts`.
   */
  maxBudgetUsd: number | undefined;
  /**
   * Fully-wired provider factory. Passed as `config.providerFactory` so the
   * ProviderRouter builds a wired provider (with executors, memoryStore,
   * mcpManager) on every turn — enabling cross-family /model swaps without
   * losing the agent/skill/compose tools or MCP bridges.
   */
  providerFactory: (model: string | undefined) => ModelProvider;
  hookRegistry: HookRegistry;
  traceWriter: TraceWriter | undefined;
  drainSubagents?: ((reason: string) => Promise<unknown>) | undefined;
  getPendingChildTerminalWrites?: (() => readonly Promise<void>[]) | undefined;
  getPendingChildBillingStreams?: (() => readonly Promise<void>[]) | undefined;
  /** Live bash output tail reporter factory (REPL-only, issue #1506). */
  bashOutputTailReporter?: (toolUseId: string) => (tail: string | undefined) => void;
  /**
   * Session-scoped detach registry for Ctrl+B bash backgrounding (#2542, #2735).
   * Flows through AgentConfig so providers inject it into every per-query
   * dispatcher. Absent for subagent forks and headless surfaces.
   */
  detachRegistry?: import('../../../agent/tools/detach-registry.js').DetachableToolRegistry;
  /** Background process registry (`bash run_in_background`); root REPL only. */
  processJobs?: import('../../../agent/shell-jobs/process-jobs.js').ProcessJobRegistry;
  cwd: string | undefined;
  maxTurns: number;
  autoResumeOnUsageLimit: boolean | undefined;
  /** Top-level auto-compaction (resolveTopLevelAutoCompact); omit to leave it off. */
  autoCompact?: AgentConfig['autoCompact'];
  /** Initial session permission mode (e.g. 'bypassPermissions'). Omit for 'default'. */
  permissionMode?: PermissionMode;
  /** Per-turn file checkpoints for /rewind (#4271). REPL default on; `fileCheckpoints: false` opts out. */
  enableFileCheckpointing?: boolean;
  baseUrl?: string;
  /** Sampling temperature when explicitly set by the user. */
  temperature?: number;
  /**
   * CLI `--provider` value when set. Threaded into credential resolution so
   * `afk i --provider xai` does not inject Anthropic material for a Claude
   * default model.
   */
  explicitProvider?: string;
  /**
   * Per-session episode recall suppression. Set to true when the user passes
   * `--no-recall` on the CLI. Forwarded to `injectEpisodeRecall` as
   * `opts.noRecall` so the flag takes effect without writing to process.env.
   */
  noRecall?: boolean;
}

/**
 * Construct a fresh `AgentSession` from the supplied deps. Extracted so the
 * mid-session swap path can build a new session with a different `resumeConfig`
 * without duplicating the constructor argument list.
 */
export function buildAgentSession(deps: BuildAgentSessionDeps, sharedMemoryStore?: import('../../../agent/memory/memory-store.js').MemoryStore): AgentSession {
  return new AgentSession(injectGoalPrompt(injectCompanionPrimer(injectProjectRecall(injectEpisodeRecall(injectHotMemory({
    model: deps.model,
    // User-facing surface for trace `origin` attribution. The REPL is a CLI
    // entrypoint → 'cli'. (Mid-session swap reuses this helper, also 'cli'.)
    surface: 'cli',
    // Credential source for post-session attribution. Computed once at
    // session construction so the sidecar and trace reflect the tier active
    // at startup, not at an arbitrary later read.
    credentialSource: tryCredentialSourceForModel(String(deps.model), explicitProviderHints(deps.explicitProvider)),
    // Trusted top-level interactive REPL: LSP install consent prompts are
    // reachable. The dispatcher enforces the rest of the predicate (no parent
    // session, no subagent id, not non-interactive) structurally.
    lspInstallAllowed: true,
    // Resolve the credential for the ACTUAL session model + explicit
    // `--provider` (if any), not the env-derived default alone. Without
    // explicit hints, `afk i --provider xai` with a Claude model would inject
    // Anthropic material into XaiProvider forced-apikey mode.
    apiKey: getApiKeyForModel(deps.model, explicitProviderHints(deps.explicitProvider)),
    maxTurns: deps.maxTurns,
    hookRegistry: deps.hookRegistry,
    ...(deps.permissionMode !== undefined ? { permissionMode: deps.permissionMode } : {}),
    ...(deps.systemPrompt !== undefined ? { systemPrompt: deps.systemPrompt } : {}),
    ...(deps.systemPromptSource !== undefined ? { systemPromptSource: deps.systemPromptSource } : {}),
    ...(deps.thinking !== undefined ? { thinking: deps.thinking } : {}),
    ...(deps.effort !== undefined ? { effort: deps.effort } : {}),
    ...(deps.temperature !== undefined ? { temperature: deps.temperature } : {}),
    ...(deps.maxOutputTokens !== undefined ? { maxOutputTokens: deps.maxOutputTokens } : {}),
    ...(deps.maxToolUseIterations !== undefined ? { maxToolUseIterations: deps.maxToolUseIterations } : {}),
    ...(deps.maxBudgetUsd !== undefined ? { maxBudgetUsd: deps.maxBudgetUsd } : {}),
    ...deps.resumeConfig,
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
    ...(deps.traceWriter !== undefined ? { traceWriter: deps.traceWriter } : {}),
    ...(deps.bashOutputTailReporter !== undefined
      ? { bashOutputTailReporter: deps.bashOutputTailReporter }
      : {}),
    // #2542/#2735: Detach registry — flows to AgentConfig so providers can
    // inject it into every per-query dispatcher. Absent for forks.
    ...(deps.detachRegistry !== undefined
      ? { detachRegistry: deps.detachRegistry }
      : {}),
    ...(deps.processJobs !== undefined ? { processJobs: deps.processJobs } : {}),
    ...(deps.drainSubagents !== undefined ? { drainSubagents: deps.drainSubagents } : {}),
    ...(deps.getPendingChildTerminalWrites !== undefined
      ? { getPendingChildTerminalWrites: deps.getPendingChildTerminalWrites }
      : {}),
    ...(deps.getPendingChildBillingStreams !== undefined
      ? { getPendingChildBillingStreams: deps.getPendingChildBillingStreams }
      : {}),
    ...(deps.autoResumeOnUsageLimit !== undefined
      ? { autoResumeOnUsageLimit: deps.autoResumeOnUsageLimit }
      : {}),
    ...(deps.autoCompact !== undefined ? { autoCompact: deps.autoCompact } : {}),
    ...(deps.baseUrl !== undefined ? { baseUrl: deps.baseUrl } : {}),
    ...(deps.enableFileCheckpointing !== undefined ? { enableFileCheckpointing: deps.enableFileCheckpointing } : {}),
    providerFactory: deps.providerFactory,
  }), undefined, undefined, sharedMemoryStore, deps.noRecall ? { noRecall: true } : undefined), undefined, undefined, sharedMemoryStore, deps.noRecall ? { noRecall: true } : undefined))), deps.traceWriter);
}

/**
 * Assemble the {@link BuildAgentSessionDeps} bundle shared by the initial
 * session build and the mid-session `/resume` swap closure. Extracted from
 * `bootstrapSession` so the argument list constructed once there is testable
 * in isolation from the heavy session/executor/provider wiring above it.
 */
export function buildSharedDeps(a: {
  sessionModel: string;
  resumeConfig: Partial<AgentConfig>;
  systemPrompt: string | undefined;
  systemPromptSource: string | undefined;
  thinking: ThinkingConfig | undefined;
  effort: EffortLevel | undefined;
  maxOutputTokens: number | undefined;
  maxToolUseIterations: number | undefined;
  maxBudgetUsd: number | undefined;
  cliConfig: CliConfig;
  providerFactory: (m: string | undefined) => ModelProvider;
  hookRegistry: HookRegistry;
  traceWriter: TraceWriter | undefined;
  drainSubagents?: ((reason: string) => Promise<unknown>) | undefined;
  getPendingChildTerminalWrites?: (() => readonly Promise<void>[]) | undefined;
  getPendingChildBillingStreams?: (() => readonly Promise<void>[]) | undefined;
  bashOutputTailReporter?: (toolUseId: string) => (tail: string | undefined) => void;
  detachRegistry?: import('../../../agent/tools/detach-registry.js').DetachableToolRegistry;
  processJobs?: import('../../../agent/shell-jobs/process-jobs.js').ProcessJobRegistry;
  effectiveCwd: string | undefined;
  maxTurns: string;
  initialPermissionMode: PermissionMode | undefined;
  explicitProvider?: string;
  /** Pass true when the user supplied --no-recall to suppress episode recall. */
  noRecall?: boolean;
}): BuildAgentSessionDeps {
  return {
    model: a.sessionModel,
    resumeConfig: a.resumeConfig,
    systemPrompt: a.systemPrompt,
    systemPromptSource: a.systemPromptSource,
    thinking: a.thinking,
    effort: a.effort,
    maxOutputTokens: a.maxOutputTokens,
    maxToolUseIterations: a.maxToolUseIterations,
    maxBudgetUsd: a.maxBudgetUsd,
    ...(a.cliConfig.baseUrl !== undefined ? { baseUrl: a.cliConfig.baseUrl } : {}),
    ...(a.cliConfig.temperature !== undefined ? { temperature: a.cliConfig.temperature } : {}),
    providerFactory: a.providerFactory,
    hookRegistry: a.hookRegistry,
    traceWriter: a.traceWriter,
    drainSubagents: a.drainSubagents,
    getPendingChildTerminalWrites: a.getPendingChildTerminalWrites,
    getPendingChildBillingStreams: a.getPendingChildBillingStreams,
    ...(a.bashOutputTailReporter !== undefined
      ? { bashOutputTailReporter: a.bashOutputTailReporter }
      : {}),
    ...(a.detachRegistry !== undefined
      ? { detachRegistry: a.detachRegistry }
      : {}),
    ...(a.processJobs !== undefined ? { processJobs: a.processJobs } : {}),
    cwd: a.effectiveCwd,
    maxTurns: parseInt(a.maxTurns, 10),
    autoResumeOnUsageLimit: a.cliConfig.autoResumeOnUsageLimit,
    autoCompact: resolveTopLevelAutoCompact(),
    // REPL default-on with an opt-out (#4271); other surfaces never set it.
    enableFileCheckpointing: a.cliConfig.fileCheckpoints !== false,
    ...(a.initialPermissionMode !== undefined ? { permissionMode: a.initialPermissionMode } : {}),
    ...(a.explicitProvider !== undefined ? { explicitProvider: a.explicitProvider } : {}),
    ...(a.noRecall === true ? { noRecall: true } : {}),
  };
}

/** Return type of {@link createBootstrapSharedStores}. */
export interface BootstrapSharedStores {
  sharedWorkspaceStore: WorkspaceStore | undefined;
  sharedMemoryStore: MemoryStore;
  sharedStateStore: StateStore;
}

/**
 * Construct the three session-scoped stores shared across all mid-session
 * swaps: workspace (optional — disabled via AFK_WORKSPACE_DISABLED), memory,
 * and state. Extracted from {@link bootstrapSession} to keep that function
 * within the 200-line function ceiling.
 */
export function createBootstrapSharedStores(): BootstrapSharedStores {
  return {
    sharedWorkspaceStore: isExplicitlyEnabled(env.AFK_WORKSPACE_DISABLED) ? undefined : new WorkspaceStore(),
    sharedMemoryStore: new MemoryStore(),
    sharedStateStore: new StateStore(getStateDatabasePath()),
  };
}
