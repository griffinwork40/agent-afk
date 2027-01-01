import { env } from '../../config/env.js';
import { resolveUnattendedLimits } from '../../agent/unattended-limits.js';
import { getApiKeyForModel, getDefaultSubagentModel, parseProvider } from '../shared-helpers.js';
import { tryCredentialSourceForModel } from '../../agent/auth/credential-source.js';
import type { AgentConfig, AgentModelInput } from '../../agent/types.js';
import { AgentSession } from '../../agent/session.js';
import { managerShutdownConfig } from '../../agent/session/manager-shutdown-config.js';
import { withContinuationDispose } from '../../agent/subagent/continuation-dispose.js';
import { MemoryStore, injectHotMemory, injectGoalPrompt, injectEpisodeRecall, injectProjectRecall } from '../../agent/memory/index.js';
import { StateStore } from '../../agent/state/state-store.js';
import { getStateDatabasePath } from '../../paths.js';
import { injectCompanionPrimer } from '../../agent/companion/index.js';
import { wireExecutors } from '../../agent/session/wire-executors.js';
import type { ModelProvider } from '../../agent/provider.js';
import { cliProviderFamily } from '../provider-selection.js';
import { injectedProviderWiring } from '../provider-fallback-factory.js';
import { createStubParentSession } from '../../agent/tools/nesting.js';
import { AnthropicDirectProvider } from '../../agent/providers/anthropic-direct/index.js';
import { topLevelSurfaceAllowedTools } from '../../agent/tools/top-level-allowlist.js';
import { WorkspaceStore } from '../../agent/workspace/workspace-store.js';
import { topLevelAutoCompactFor } from '../config/auto-compact.js';
import { unavailableModelReason } from '../../agent/session/unavailable-model.js';

/**
 * Options for {@link buildDaemonSessionFactory}.
 */
export interface BuildDaemonSessionFactoryOpts {
  model: AgentModelInput;
  apiKey?: string;
  baseUrl?: string;
  openaiBaseUrl?: string;
  cwd?: string;
}

/**
 * The daemon session factory: a callable that builds one AgentSession per task,
 * plus an explicit, opt-in {@link DaemonSessionFactory.dispose} that releases
 * the SQLite-backed stores the factory itself lazily created.
 */
export type DaemonSessionFactory = ((
  config: AgentConfig,
  ownedTraceWriter?: import('../../agent/trace/index.js').TraceWriter,
) => AgentSession) & {
  /**
   * Close the shared MemoryStore / StateStore this factory created (if any)
   * and reset them so a later spawn re-opens fresh handles. Sessions never
   * close these shared stores themselves — the factory is the owner. Also
   * releases any residual per-task workspaces (normally closed with their
   * sessions). Idempotent.
   * Callers (tests, or a daemon shutdown path) must only call this once no
   * session built by this factory is still running.
   */
  dispose(): void;
};

/**
 * Build the fully-wired session factory daemon tasks need so that
 * skill-dispatching commands like `/forge-friction --auto` or `/review pr 123`
 * can call the `skill`, `agent`, and `compose` tools.
 *
 * The executor trio (and the single root SubagentManager they share) comes from
 * `wireExecutors()`; `parseProvider()` then builds the root provider around
 * them, falling back to AnthropicDirectProvider for Anthropic-routed models.
 *
 * The returned factory receives a config that spawnSession() has already
 * populated (including permissionMode:'bypassPermissions'). The config is
 * preserved via spread so no caller-set field is lost.
 */
export function buildDaemonSessionFactory(
  opts: BuildDaemonSessionFactoryOpts,
): DaemonSessionFactory {
  // Invariant: exactly one MemoryStore per daemon process. The constructor
  // opens a SQLite handle synchronously (see memory-store.ts), so building a
  // fresh store inside the per-task closure would leak one file descriptor on
  // every cron tick for the daemon's (long) lifetime AND violate the
  // single-instance-per-DB-file rule chat.ts documents as the "C7 fix". We
  // lazily create the store on the first task spawn and reuse it across every
  // task session, which also gives cross-task memory continuity for free. The
  // store is intentionally not closed here: the daemon owns it for its whole
  // process lifetime and the SIGINT/SIGTERM shutdown path ends in
  // process.exit(), which reclaims the descriptor. Callers that need the
  // handles released earlier (tests on Windows, where an open kv.db blocks
  // tmpdir removal) call the returned factory's opt-in `dispose()`.
  //
  // WorkspaceStore is intentionally NOT shared across tasks: one task's
  // published entries are irrelevant to the next task's compose nodes, and
  // reusing the store would inject stale workspace entries from a prior
  // task's run. Create a fresh store per task invocation instead.
  let memoryStore: MemoryStore | undefined;
  let stateStore: StateStore | undefined;
  const workspaces = new Set<WorkspaceStore>();
  const factory = (config: AgentConfig, ownedTraceWriter?: import('../../agent/trace/index.js').TraceWriter): AgentSession => {
    // Per task: a schedule can name its own model.
    const unavailable = unavailableModelReason(String(config.model ?? opts.model), config.baseUrl ?? opts.baseUrl);
    if (unavailable !== undefined) throw new Error(unavailable);
    // Ephemeral abort controller — the daemon root session has no parent
    // to propagate cancellation from.
    const abortCtrl = new AbortController();
    // Deferred journal view: the session is built after the executors, so the
    // parent exposes its journal lazily via `bound` (bootstrap-infra pattern).
    // Forks journal to `messageJournal.forSubagent(id)`, never the parent's file.
    let bound: AgentSession | undefined;
    const stubParent = {
      ...createStubParentSession(abortCtrl.signal),
      get messageJournal() { return bound?.messageJournal; },
    };

    // Invariant: ONE root manager per session, shared by all three executors.
    // The scheduler (scheduler.ts:spawnSession) already opened a per-tick trace
    // and threaded it in as config.traceWriter — reuse THAT SAME instance here
    // rather than creating a duplicate. Undefined under AFK_TRACE_DISABLED=1,
    // in which case the option is absent and behaviour is unchanged.
    memoryStore ??= new MemoryStore();
    stateStore ??= new StateStore(getStateDatabasePath());
    // WorkspaceStore is fresh per task: one task's published entries are
    // irrelevant to the next task's compose nodes, and reusing the store
    // would inject stale workspace entries from a prior task's run.
    // Skipped when workspace is disabled (AFK_WORKSPACE_DISABLED=1).
    const workspaceStore = env.AFK_WORKSPACE_DISABLED === '1' ? undefined : new WorkspaceStore();
    if (workspaceStore !== undefined) workspaces.add(workspaceStore);
    const { rootManager, subagentExecutor, skillExecutor, composeExecutor, continuationRegistry } = wireExecutors({
      surface: 'daemon',
      parentSession: stubParent,
      apiKey: opts.apiKey,
      model: opts.model,
      // The daemon resolves its credential from the task model itself, so the
      // manager's credential-fallback anchor is the same model.
      managerParentModel: opts.model,
      defaultSubagentModel: getDefaultSubagentModel(opts.model),
      resolveApiKeyForModel: getApiKeyForModel,
      // No sessionPrompt / sessionOverlay: daemon tasks receive no session-level
      // system prompt and no operator overlay. The session is bootstrapped from
      // the scheduled task config alone; a system prompt would require a cwd
      // at factory-build time, which is not available until the per-task config
      // arrives. Scheduled tasks that need a system prompt set it explicitly in
      // their sessionConfig. See also: spawnDaemonSession in session-spawn.ts,
      // which wires the per-tick cwd but similarly omits a base prompt.
      // Daemon tasks carry no base prompt: compose nodes get '' (preserved by
      // wireExecutors) and forked children fall back to the handoff contract.
      // No childOverlay: without a session-level overlay there is nothing to
      // forward to child agents, so operatorOverlay is not passed to wireExecutors.
      ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
      ...(opts.openaiBaseUrl !== undefined ? { openaiBaseUrl: opts.openaiBaseUrl } : {}),
      // Use the per-session config.cwd (set by session-spawn.ts to the resolved
      // per-task cwd) rather than the daemon-wide opts.cwd, so subagents,
      // skills, and compose nodes forked from a task session inherit the
      // task's working directory — the core requirement for fixing grep/glob
      // timeouts in cron tasks that pin to a repo.
      // Precedence (already resolved by session-spawn.ts): task.cwd ?? AFK_DAEMON_CWD ?? process.cwd().
      // Note: the opts.cwd fallback branch is unreachable in production because
      // session-spawn.ts always sets config.cwd (line 179). It is retained as a
      // test-only escape hatch for unit tests that call buildDaemonSessionFactory
      // directly without going through spawnDaemonSession.
      ...(config.cwd !== undefined ? { cwd: config.cwd, nestedCwd: config.cwd } : (opts.cwd !== undefined ? { cwd: opts.cwd, nestedCwd: opts.cwd } : {})),
      ...(config.traceWriter !== undefined
        ? { traceWriter: config.traceWriter, skillTraceWriter: config.traceWriter }
        : {}),
      // No backgroundRegistry: background dispatch is interactive-only.
      workspaceStore,
    });
    const mcpManager = config.mcpManager;
    const mcpToolWireNames = mcpManager?.getMcpToolWireNames() ?? [];

    // ONE build function for the task's primary provider and for a
    // `models.fallback` provider, so a fallback carries the same executors,
    // stores and MCP manager. Built per session (per task tick), never shared.
    const routeHints = opts.openaiBaseUrl !== undefined ? { openaiBaseUrl: opts.openaiBaseUrl } : {};
    const buildProvider = (m: string): ModelProvider => parseProvider(undefined, {
      subagentExecutor,
      skillExecutor,
      composeExecutor,
      memoryStore, stateStore, workspaceStore,
      model: m,
      ...routeHints,
      ...(mcpManager !== undefined ? { mcpManager } : {}),
    }) ?? new AnthropicDirectProvider({
      permissions: { allowedTools: topLevelSurfaceAllowedTools(mcpToolWireNames) },
      subagentExecutor,
      skillExecutor,
      composeExecutor,
      memoryStore, stateStore, workspaceStore,
      surface: 'daemon',
      ...(mcpManager !== undefined ? { mcpManager } : {}),
    });
    const providerWiring = injectedProviderWiring({
      model: String(opts.model),
      build: buildProvider,
      familyOf: (m) => cliProviderFamily(undefined, { model: m, ...routeHints }),
    });

    const unattendedLimits = resolveUnattendedLimits(
      env.AFK_MAX_TOOL_USE_ITERATIONS, env.AFK_MAX_BUDGET_USD, config,
    );
    const session = new AgentSession(injectGoalPrompt(injectCompanionPrimer(injectProjectRecall(injectEpisodeRecall(injectHotMemory({
      ...config,
      ...providerWiring,
      // Daemon sessions are headless by default: no human watches to answer
      // ask_question. Pull tasks set isNonInteractive: false in the caller's
      // config (scheduler.ts spawnSession) so they keep the ask_question tool
      // available (the handoff handler persists the question for async reply).
      // Use ?? so an explicit false from the caller's config passes through;
      // cron/sessionstart callers omit the field and get the safe default (true).
      isNonInteractive: config.isNonInteractive ?? true,
      // Cascade-abort and drain in-flight children before the writer seals,
      // so a wave still running when this session ends emits real `cancelled`
      // rows instead of vanishing (#733).
      // The continuation registry is disposed even when the drain rejects (#4266).
      ...withContinuationDispose(managerShutdownConfig(rootManager, composeExecutor, undefined, continuationRegistry), continuationRegistry),
      // User-facing surface for trace `origin` attribution. Forced after
      // `...config` for the same reason as `isNonInteractive`: every daemon +
      // scheduler/cron session routes through here → 'daemon'.
      surface: 'daemon',
      credentialSource: tryCredentialSourceForModel(String(config.model ?? opts.model)),
      // Top-level daemon session: default-on auto-compaction unless the
      // caller's sessionConfig set autoCompact explicitly (explicit wins).
      autoCompact: topLevelAutoCompactFor(config.autoCompact),
      ...unattendedLimits,
    }), undefined, undefined, memoryStore), undefined, undefined, memoryStore))), ownedTraceWriter);
    bound = session;
    const close = session.close.bind(session);
    let closing: Promise<void> | undefined;
    session.close = () => closing ??= (async () => {
      try { await close(); } finally {
        if (workspaceStore !== undefined && workspaces.delete(workspaceStore)) workspaceStore.close();
      }
    })();
    // Subagent-success rollup: wire both the root manager and the compose
    // executor so all subagent token/cost data (including compose DAG nodes)
    // accumulates into this session's session_sealed telemetry. Late-bound
    // here because the session is constructed after the executors. The daemon
    // creates a fresh session per task tick, so this wiring is per-tick too —
    // each session's costs roll into ITS OWN sealed payload, not a shared one.
    rootManager.setOnSubagentSucceeded((usage, costUsd) => {
      session.recordSubagentCompletion(usage, costUsd);
    });
    composeExecutor.setOnSubagentSucceeded((usage, costUsd) => {
      session.recordSubagentCompletion(usage, costUsd);
    });
    return session;
  };
  return Object.assign(factory, {
    dispose(): void {
      for (const workspace of workspaces) {
        workspaces.delete(workspace);
        workspace.close();
      }
      memoryStore?.close();
      memoryStore = undefined;
      stateStore?.close();
      stateStore = undefined;
    },
  });
}
