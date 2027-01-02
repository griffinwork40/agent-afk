/** ACP session composition and resource ownership. */
import { AgentSession } from '../../agent/session.js';
import { makeDeferredParentProxy } from '../../agent/session/deferred-parent-proxy.js';
import { managerShutdownConfig } from '../../agent/session/manager-shutdown-config.js';
import { withContinuationDispose } from '../../agent/subagent/continuation-dispose.js';
import { wireExecutors } from '../../agent/session/wire-executors.js';
import { ensurePluginEntrypointsLoaded } from '../../agent/tools/skill-bridge.js';
import { createDefaultHookRegistry } from '../../agent/default-hook-registry.js';
import { loadHooksConfig } from '../../agent/hooks/config-loader.js';
import { MemoryStore, injectHotMemory, injectEpisodeRecall, injectProjectRecall } from '../../agent/memory/index.js';
import { StateStore } from '../../agent/state/state-store.js';
import { getStateDatabasePath } from '../../paths.js';
import { createDefaultTraceWriter } from '../../agent/trace/factory.js';
import { getDefaultSubagentModel } from '../shared-helpers.js';
import { resolveSessionEndpoint } from '../session-endpoint.js';
import type { AgentModelInput } from '../../agent/types.js';
import type { AgentConfig } from '../../agent/types/config-types.js';
import type { CanUseTool } from './acp.wire.js';
import type { ChildCanUseToolFactory } from '../../agent/tools/nesting.can-use-tool.js';
import { connectAcpMcp } from './acp.session.mcp.js';
import { resolveAcpPrompt } from './acp.session.prompt.js';
import { createAcpProviderWiring } from './acp.session.provider.js';
import { AcpSessionResources, onceAcpShutdown } from './acp.session.resources.js';
import { resolveTopLevelAutoCompact } from '../config/auto-compact.js';

export interface AcpSessionOptions {
  model: AgentModelInput;
  maxTurns: number;
  cwd?: string;
  /** Inject into the provider, not AgentConfig, because this provider is prebuilt. */
  canUseTool?: CanUseTool;
  /** D9: per-child approval callback factory, passed to executor wiring. */
  childCanUseTool?: ChildCanUseToolFactory;
  resume?: string;
  sessionId?: string;
  /** Already converted from the wire stdio array to AFK's name-keyed config. */
  mcpServers?: AgentConfig['mcpServers'];
  /**
   * Client-supplied system prompt appended after the operator overlay.
   * `buildAcpSession` accepts this field unconditionally; the session/new
   * restriction (ACP profile §8) is enforced by `parseSessionSetup` before
   * the options reach this function.  Direct callers (embedders, test doubles)
   * that bypass `parseSessionSetup` are responsible for their own mode guard.
   */
  systemPrompt?: string;
}

export interface AcpSessionHandle {
  session: AgentSession;
  memoryStore: MemoryStore;
  stateStore: StateStore;
  /** Optional for backward-compatible handles created by embedders/test doubles. */
  resources?: AcpSessionResources;
}

export async function buildAcpSession(opts: AcpSessionOptions): Promise<AcpSessionHandle> {
  const { model, maxTurns } = opts;
  const permissionMode = 'bypassPermissions';
  const cwd = opts.cwd ?? process.cwd();
  const resources = new AcpSessionResources();
  try {
    const traceWriter = createDefaultTraceWriter()?.writer;
    if (traceWriter !== undefined) resources.add(() => traceWriter.close());
    const memoryStore = new MemoryStore();
    resources.add(() => memoryStore.close());
    const stateStore = new StateStore(getStateDatabasePath());
    resources.add(() => stateStore.close());
    const { basePrompt, operatorOverlay, systemPrompt: resolvedPrompt, systemPromptSource } = resolveAcpPrompt(cwd);
    const clientPrompt = opts.systemPrompt;
    // parseSessionSetup already rejects whitespace-only values on the ACP path.
    // This trim guard is defence-in-depth for callers that invoke buildAcpSession
    // directly (embedders, test doubles) without going through parseSessionSetup.
    const hasClientPrompt = clientPrompt !== undefined && clientPrompt.trim().length > 0;
    const systemPrompt = hasClientPrompt
      ? (resolvedPrompt !== undefined ? `${resolvedPrompt}\n\n${clientPrompt}` : clientPrompt)
      : resolvedPrompt;
    const effectiveSystemPromptSource = hasClientPrompt
      ? `${systemPromptSource}+client`
      : systemPromptSource;
    const mcpManager = await connectAcpMcp(cwd, opts.mcpServers, traceWriter);
    if (mcpManager !== undefined) resources.add(() => mcpManager.disconnectAll());
    const { proxy: deferredParent, bind: bindParent } = makeDeferredParentProxy();
    const endpoint = resolveSessionEndpoint(model);
    const { rootManager, subagentExecutor, skillExecutor, composeExecutor, continuationRegistry } = wireExecutors({
      surface: 'cli',
      parentSession: deferredParent,
      ...endpoint,
      model,
      // `endpoint.apiKey` was resolved for `model`. Labelling it with the default
      // model would hand, say, an OpenAI key to a Claude child.
      managerParentModel: model,
      defaultSubagentModel: getDefaultSubagentModel(model),
      cwd,
      nestedCwd: cwd,
      ...(basePrompt !== undefined ? { systemPrompt: basePrompt } : {}),
      ...(operatorOverlay !== undefined ? { operatorOverlay } : {}),
      ...(traceWriter !== undefined ? { traceWriter, skillTraceWriter: traceWriter } : {}),
      ...(opts.childCanUseTool !== undefined ? { childCanUseTool: opts.childCanUseTool } : {}),
      // No backgroundRegistry: ACP lists "No background subagents" as a surface
      // limit (website/content/docs/surfaces/acp.mdx:264); background dispatch
      // is omitted intentionally, not accidentally.
    });
    const shutdown = withContinuationDispose(managerShutdownConfig(rootManager, composeExecutor, undefined, continuationRegistry), continuationRegistry);
    const drainSubagents = onceAcpShutdown(shutdown.drainSubagents);
    // Invariant: drainSubagents is called twice on a normal close: once by
    // session.close() (which calls it internally via AgentSession) and once
    // through this disposer when resources.release() runs. The double-call is
    // safe only because onceAcpShutdown makes drainSubagents idempotent: the
    // second call returns the same promise as the first without re-running the
    // drain. Do not replace onceAcpShutdown with a plain async wrapper here
    // without also removing one of the two call sites.
    resources.add(() => drainSubagents('close'));
    const providerWiring = createAcpProviderWiring({
      model: String(model), subagentExecutor, skillExecutor, composeExecutor, memoryStore, stateStore,
      ...(endpoint.openaiBaseUrl !== undefined ? { openaiBaseUrl: endpoint.openaiBaseUrl } : {}),
      ...(mcpManager !== undefined ? { mcpManager } : {}),
      ...(opts.canUseTool !== undefined ? { canUseTool: opts.canUseTool } : {}),
    });
    const { provider } = providerWiring;
    // AgentSession closes the query; the surface also owns the provider's stores.
    resources.add(() => provider.close?.());
    await ensurePluginEntrypointsLoaded();

    // Companion/goal injection remains intentionally omitted: those carry
    // additional state dependencies unrelated to ACP (see issue #4725).
    const session = new AgentSession(
      injectProjectRecall(injectEpisodeRecall(injectHotMemory({
        model,
        surface: 'cli',
        apiKey: endpoint.apiKey,
        ...(endpoint.baseUrl !== undefined ? { baseUrl: endpoint.baseUrl } : {}),
        ...shutdown,
        drainSubagents,
        maxTurns,
        isNonInteractive: true,
        permissionMode,
        // Top-level session: default-on auto-compaction (env > config > 0.45).
        autoCompact: resolveTopLevelAutoCompact(),
        hookRegistry: createDefaultHookRegistry(
          () => {},
          'cli',
          memoryStore,
          () => permissionMode,
          loadHooksConfig({ cwd }),
          // Project shell hooks run in the client's session directory, not the
          // directory the server was launched from (config-bridge falls back to
          // process.cwd() when cwd is absent).
          {
            cwd,
            ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
            ...(traceWriter !== undefined ? { traceWriter } : {}),
          },
        ).registry,
        provider,
        ...(providerWiring.providerFactory !== undefined ? { providerFactory: providerWiring.providerFactory } : {}),
        cwd,
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        systemPromptSource: effectiveSystemPromptSource,
        ...(traceWriter !== undefined ? { traceWriter } : {}),
        ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
        ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      }), undefined, cwd, memoryStore), undefined, cwd, memoryStore),
      traceWriter,
    );
    bindParent(session);
    return { session, memoryStore, stateStore, resources };
  } catch (error) {
    await resources.release();
    throw error;
  }
}

/** Session close drains children/seals the trace; release external owners last. */
export async function closeAcpSession(handle: AcpSessionHandle): Promise<void> {
  try {
    await handle.session.close();
  } finally {
    if (handle.resources !== undefined) await handle.resources.release();
    else {
      try { handle.memoryStore.close(); } catch { /* best-effort legacy handle */ }
      try { handle.stateStore.close(); } catch { /* best-effort legacy handle */ }
    }
  }
}
