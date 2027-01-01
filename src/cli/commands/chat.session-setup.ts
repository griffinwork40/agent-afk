/**
 * Session construction helpers for `afk chat`.
 *
 * Extracted from chat.ts to stay under the 350-code-line ceiling (#832).
 * Exports: `buildChatSession`, `ChatSessionSetupParams`, `ChatSessionSetupResult`.
 *
 * This module owns the AgentSession construction block and the executor wiring
 * that was previously inlined in registerChatCommand's action handler.
 */

import { AgentSession } from '../../agent/session.js';
import { palette } from '../palette.js';
import { managerShutdownConfig } from '../../agent/session/manager-shutdown-config.js';
import { withContinuationDispose } from '../../agent/subagent/continuation-dispose.js';
import { wireExecutors } from '../../agent/session/wire-executors.js';
import { ensurePluginEntrypointsLoaded } from '../../agent/tools/skill-bridge.js';
import { AnthropicDirectProvider } from '../../agent/providers/anthropic-direct/index.js';
import { OpenAICompatibleProvider } from '../../agent/providers/openai-compatible/index.js';
import { XaiProvider } from '../../agent/providers/xai/index.js';
import { createDefaultHookRegistry } from '../../agent/default-hook-registry.js';
import { loadHooksConfig } from '../../agent/hooks/config-loader.js';
import { resolveModelId } from '../../agent/session/model-resolution.js';
import { MemoryStore, injectHotMemory, injectEpisodeRecall, injectGoalPrompt, injectProjectRecall } from '../../agent/memory/index.js';
import { StateStore } from '../../agent/state/state-store.js';
import { getStateDatabasePath } from '../../paths.js';
import { WorkspaceStore } from '../../agent/workspace/workspace-store.js';
import { env } from '../../config/env.js';
import { isExplicitlyEnabled } from '../../config/env-helpers.js';
import { injectCompanionPrimer } from '../../agent/companion/index.js';
import type { AgentModelInput, ThinkingConfig, EffortLevel } from '../../agent/types.js';
import { topLevelSurfaceAllowedTools } from '../../agent/tools/top-level-allowlist.js';
import { parseProvider, getApiKeyForModel, getModel, getDefaultSubagentModel } from '../shared-helpers.js';
import { tryCredentialSourceForModel } from '../../agent/auth/credential-source.js';
import { cliProviderFamily } from '../provider-selection.js';
import { injectedProviderWiring } from '../provider-fallback-factory.js';
import type { ModelProvider } from '../../agent/provider.js';
import type { TraceWriter } from '../../agent/trace/writer.js';
import { formatSubagentCompletion } from './interactive/progress-banner.js';
import type { McpManager } from '../../agent/mcp/index.js';
import type { PermissionMode } from '../../agent/types/sdk-types.js';
import type { ProviderRouteHints } from '../../agent/providers/index.js';
import { resolveTopLevelAutoCompact } from '../config/auto-compact.js';

// ---------------------------------------------------------------------------
// Parameter / result shapes
// ---------------------------------------------------------------------------

export interface ChatSessionSetupParams {
  /** The model input supplied by the CLI flag (--model). */
  model: AgentModelInput;
  /** Effective session model (may differ from model if resuming with a different model). */
  sessionModel: AgentModelInput;
  /** Resolved API key for the session model. */
  apiKey: string | undefined;
  /** Assembled system prompt (base + routing directive). */
  systemPrompt: string | undefined;
  /** Provenance string for the system prompt (surfaced by --dump-prompt). */
  systemPromptSource: string | undefined;
  /** Raw base prompt before routing-directive assembly (forwarded to child sessions). */
  basePrompt: string | undefined;
  /** Bare operator overlay (no framework); reaches unnamed `agent` children (#3324). */
  operatorOverlay?: string | undefined;
  /** Provider hints from --provider flag; forwarded to getApiKeyForModel. */
  providerHints: ProviderRouteHints | undefined;
  /** Raw --provider value for parseProvider (undefined = auto-route). */
  providerRaw: string | undefined;
  thinking: ThinkingConfig | undefined;
  effort: EffortLevel | undefined;
  maxBudgetUsd: number | undefined;
  taskBudget: number | undefined;
  maxOutputTokens: number | undefined;
  maxToolUseIterations: number | undefined;
  worktreeCwd: string | undefined;
  traceWriter: TraceWriter | undefined;
  mcpManager: McpManager | undefined;
  resumeConfig: Record<string, unknown>;
  permissionMode: PermissionMode | undefined;

  maxTurns: number;
  temperature: number | undefined;
  baseUrl: string | undefined;
  openaiBaseUrl: string | undefined;
  autoResumeOnUsageLimit: boolean | undefined;
}

export interface ChatSessionSetupResult {
  session: AgentSession;
  rootManager: ReturnType<typeof wireExecutors>['rootManager'];
  composeExecutor: ReturnType<typeof wireExecutors>['composeExecutor'];
  sharedMemoryStore: MemoryStore;
  sharedStateStore: StateStore;
  workspaceStore: WorkspaceStore | undefined;
}

// ---------------------------------------------------------------------------
// Session builder
// ---------------------------------------------------------------------------

/**
 * Construct the AgentSession and supporting stores for `afk chat`.
 *
 * All parameters are explicit — no closures over action-handler locals.
 * The trace writer must be opened by the caller BEFORE invoking this function
 * so the SkillExecutor and grandchild sessions inherit it correctly.
 */
export async function buildChatSession(
  params: ChatSessionSetupParams,
): Promise<ChatSessionSetupResult> {
  const {
    model,
    sessionModel,
    apiKey,
    systemPrompt,
    systemPromptSource,
    basePrompt,
    operatorOverlay,
    providerHints,
    providerRaw,
    thinking,
    effort,
    maxBudgetUsd,
    taskBudget,
    maxOutputTokens,
    maxToolUseIterations,
    worktreeCwd,
    traceWriter,
    mcpManager,
    resumeConfig,
    permissionMode,
    maxTurns,
    temperature,
    baseUrl,
    openaiBaseUrl,
    autoResumeOnUsageLimit,
  } = params;

  const sharedMemoryStore = new MemoryStore();
  const sharedStateStore = new StateStore(getStateDatabasePath());
  let workspaceStore: WorkspaceStore | undefined;

  // Deferred parent reference so executors can be constructed before the
  // session object exists, then bound lazily.
  let boundSession: AgentSession | undefined;
  const deferredParent = {
    get sessionId() { return boundSession?.sessionId; },
    getInputStreamRef() { return boundSession?.getInputStreamRef?.() ?? { pushUserMessage: () => {} }; },
    get abortSignal() {
      return boundSession?.abortSignal ?? new AbortController().signal;
    },
    get hookRegistry() { return boundSession?.hookRegistry; },
    get messageJournal() { return boundSession?.messageJournal; },
  };

  // Invariant: ONE root manager per session, shared by all three executors.
  // The trace writer is opened by the caller so the manager and every executor
  // inherit it — without it, skill-forked subagents emit zero trace events.
  const { rootManager, subagentExecutor, skillExecutor, composeExecutor, continuationRegistry } = wireExecutors({
    surface: 'cli',
    parentSession: deferredParent,
    apiKey,
    model,
    managerParentModel: getModel(),
    defaultSubagentModel: getDefaultSubagentModel(model),
    resolveApiKeyForModel: getApiKeyForModel,
    ...(basePrompt !== undefined ? { systemPrompt: basePrompt } : {}),
    ...(operatorOverlay !== undefined ? { operatorOverlay } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}),
    ...(worktreeCwd !== undefined ? { cwd: worktreeCwd, nestedCwd: worktreeCwd } : {}),
    ...(traceWriter !== undefined
      ? { traceWriter, skillTraceWriter: traceWriter }
      : {}),
    ...(!isExplicitlyEnabled(env.AFK_WORKSPACE_DISABLED) ? { workspaceStore: (workspaceStore = new WorkspaceStore()) } : {}),
  });

  const mcpToolWireNames = mcpManager?.getMcpToolWireNames() ?? [];
  const familyOf = (m: string): string =>
    cliProviderFamily(providerRaw, { model: m, ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}) });
  // ONE build function for the primary and for a `models.fallback` provider,
  // so a fallback carries the same executors, stores and MCP manager.
  const buildProvider = (m: string): ModelProvider => parseProvider(providerRaw, {
    subagentExecutor,
    skillExecutor,
    composeExecutor,
    memoryStore: sharedMemoryStore,
    stateStore: sharedStateStore,
    model: m,
    ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}),
    ...(mcpManager !== undefined ? { mcpManager } : {}),
  })
    ?? (() => {
      const family = familyOf(m);
      const sharedOpts = {
        permissions: { allowedTools: topLevelSurfaceAllowedTools(mcpToolWireNames) },
        subagentExecutor,
        skillExecutor,
        composeExecutor,
        memoryStore: sharedMemoryStore,
        ...(mcpManager !== undefined ? { mcpManager } : {}),
      };
      if (family === 'openai-compatible') {
        return new OpenAICompatibleProvider({
          ...sharedOpts,
          ...(openaiBaseUrl !== undefined ? { baseURL: openaiBaseUrl } : {}),
        });
      }
      if (family === 'xai' || family === 'xai-oauth') {
        return new XaiProvider({ ...sharedOpts });
      }
      return new AnthropicDirectProvider({
        ...sharedOpts,
        stateStore: sharedStateStore,
        surface: 'cli',
      });
    })();
  const providerWiring = injectedProviderWiring({
    model: String(model),
    explicitProvider: providerRaw,
    build: buildProvider,
    familyOf,
  });

  await ensurePluginEntrypointsLoaded();

  const getChatPermissionMode = (): PermissionMode => permissionMode ?? 'bypassPermissions';

  const session = new AgentSession(injectGoalPrompt(injectCompanionPrimer(injectProjectRecall(injectEpisodeRecall(injectHotMemory({
    model: sessionModel,
    surface: 'cli',
    credentialSource: tryCredentialSourceForModel(String(sessionModel), providerHints),
    apiKey: getApiKeyForModel(sessionModel, providerHints),
    ...withContinuationDispose(managerShutdownConfig(rootManager, composeExecutor, undefined, continuationRegistry), continuationRegistry),
    maxTurns,
    isNonInteractive: true,
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    hookRegistry: createDefaultHookRegistry(
      (info) => { console.log(palette.info(formatSubagentCompletion(info))); },
      'cli',
      sharedMemoryStore,
      getChatPermissionMode,
      loadHooksConfig({ cwd: worktreeCwd }),
      {
        cwd: worktreeCwd,
        ...(traceWriter !== undefined ? { traceWriter } : {}),
        getModel: () => resolveModelId(sessionModel) ?? String(sessionModel),
      },
    ).registry,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(systemPromptSource !== undefined ? { systemPromptSource } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    ...(taskBudget !== undefined ? { taskBudget } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(maxToolUseIterations !== undefined ? { maxToolUseIterations } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(traceWriter !== undefined ? { traceWriter } : {}),
    ...(autoResumeOnUsageLimit !== undefined ? { autoResumeOnUsageLimit } : {}),
    // Top-level session: default-on auto-compaction (env > config > 0.45).
    autoCompact: resolveTopLevelAutoCompact(),
    ...(worktreeCwd !== undefined ? { cwd: worktreeCwd } : {}),
    ...resumeConfig,
    ...providerWiring,
  }), undefined, worktreeCwd, sharedMemoryStore), undefined, worktreeCwd, sharedMemoryStore))), traceWriter);

  boundSession = session;

  return { session, rootManager, composeExecutor, sharedMemoryStore, sharedStateStore, workspaceStore };
}
