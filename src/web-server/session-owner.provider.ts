/** Per-session fallback providers with the web surface's existing tool wiring. */
import { AnthropicDirectProvider, OpenAICompatibleProvider, providerForModel } from '../agent/providers/index.js';
import { XaiProvider } from '../agent/providers/xai/index.js';
import { resolveXaiConstructionAuthMode } from '../agent/providers/xai/force-mode.js';
import { seedPersistedGrants } from '../agent/permissions-store.js';
import { topLevelSurfaceAllowedTools } from '../agent/tools/top-level-allowlist.js';
import { injectedProviderWiring } from '../cli/provider-fallback-factory.js';
import type { ModelProvider, ProviderQueryArgs, ProviderQuery } from '../agent/provider.js';
import type { WiredExecutors } from '../agent/session/wire-executors.js';
import type { McpManager } from '../agent/mcp/index.js';
import type { WorkspaceStore } from '../agent/workspace/index.js';
import type { FastModeController } from '../agent/fast-mode.js';

/**
 * The concrete fallback providers (OpenAICompatibleProvider, XaiProvider) expose
 * `addReadRoot`/`addWriteRoot` for `seedPersistedGrants`.  Capture that shape
 * locally so the wrapper can forward the calls without depending on a specific
 * provider class.
 *
 * Coupling note: `seedPersistedGrants` (permissions-store.ts) uses the
 * narrower two-argument form `(absPath, source)` — it never passes `sessionId`.
 * The optional `sessionId?: string` here is the full provider-method signature,
 * not what the seeder uses.  The `GrantSeeding` types in session-lifecycle.ts
 * and session-builder.ts intentionally omit `sessionId?` to reflect that
 * narrower shape; this interface intentionally retains it to stay compatible
 * with the full provider contract.  If either side changes, the other will
 * need a matching update.
 */
interface GrantableProvider extends ModelProvider {
  addReadRoot(absPath: string, source: 'slash' | 'tool', sessionId?: string): void;
  addWriteRoot(absPath: string, source: 'slash' | 'tool', sessionId?: string): void;
}

/**
 * Wraps a fallback provider to call `seedPersistedGrants` after each `query()`
 * initialises cwd roots — restoring persisted permission grants before the
 * first tool execution (Telegram-surface parity).  Using a wrapper class rather
 * than monkey-patching `provider.query` means future changes to the
 * `ModelProvider` interface (new optional methods, etc.) are automatically
 * forwarded to the inner provider without additional changes here.
 */
class SeededGrantsProvider implements GrantableProvider {
  readonly name: string;
  constructor(private readonly inner: GrantableProvider) {
    this.name = inner.name;
  }
  query(args: ProviderQueryArgs): ProviderQuery {
    // query initialises cwd roots synchronously; restore persisted grants
    // afterwards, before the iterator can execute a tool (Telegram parity).
    // Pass `this` (the wrapper) so callers that hold a reference to the
    // wrapper (e.g. AgentSession) see grants applied to the same object.
    const result = this.inner.query(args);
    seedPersistedGrants(this);
    return result;
  }
  get complete(): ModelProvider['complete'] { return this.inner.complete ? (...args) => this.inner.complete!(...args) : undefined; }
  get completeWithStop(): ModelProvider['completeWithStop'] { return this.inner.completeWithStop ? (...args) => this.inner.completeWithStop!(...args) : undefined; }
  close(): void | Promise<void> { return this.inner.close?.(); }
  grantsTool(toolName: string): boolean { return this.inner.grantsTool?.(toolName) ?? true; }
  addReadRoot(absPath: string, source: 'slash' | 'tool', sessionId?: string): void { this.inner.addReadRoot(absPath, source, sessionId); }
  addWriteRoot(absPath: string, source: 'slash' | 'tool', sessionId?: string): void { this.inner.addWriteRoot(absPath, source, sessionId); }
}

interface WebProviderOptions {
  model: string;
  executors: WiredExecutors;
  mcpManager: McpManager | undefined;
  workspaceStore: WorkspaceStore;
  openaiBaseUrl?: string;
  fastModeController?: FastModeController;
}

// No modelRouting: the web surface always constructs AnthropicDirectProvider as
// its primary provider. The injectedProviderWiring fallback factory handles
// model-family switching for child agents (gpt-*, xai-*), but the top-level
// session provider is always Anthropic-direct regardless of the model string.
// SessionOwner.create() therefore refuses a model that needs another provider
// (session-owner.route.ts) unless `models.fallback` puts the session on the
// ProviderRouter. This gap is recorded in the surface capability census
// (surface-capability-census.test.ts) under the 'web' surface as an intentional
// omission.
/** Keep the existing primary path when no fallback is configured or a provider is pinned. */
export function webProviderWiring(opts: WebProviderOptions) {
  const shared = {
    surface: 'web' as const,
    permissions: { allowedTools: topLevelSurfaceAllowedTools(opts.mcpManager?.getMcpToolWireNames() ?? []) },
    subagentExecutor: opts.executors.subagentExecutor,
    skillExecutor: opts.executors.skillExecutor,
    composeExecutor: opts.executors.composeExecutor,
    ...(opts.mcpManager !== undefined ? { mcpManager: opts.mcpManager } : {}),
    workspaceStore: opts.workspaceStore,
    ...(opts.fastModeController !== undefined ? { fastModeController: opts.fastModeController } : {}),
  };
  const primary = new AnthropicDirectProvider(shared);
  const wiring = injectedProviderWiring({
    model: opts.model,
    familyOf: providerForModel,
    build: (model): ModelProvider => {
      const family = providerForModel(model);
      // providerForModel returns 'anthropic' for every Anthropic model, so
      // Anthropic requests reuse the shared primary instance rather than
      // constructing a second provider.
      if (family === 'anthropic') return primary;
      const authMode = family === 'xai' || family === 'xai-oauth'
        ? resolveXaiConstructionAuthMode(family, family === 'xai-oauth') : undefined;
      const provider = family === 'xai' || family === 'xai-oauth'
        ? new XaiProvider({ ...shared, ...(authMode !== undefined ? { authMode } : {}) })
        : new OpenAICompatibleProvider({ ...shared, ...(opts.openaiBaseUrl !== undefined ? { baseURL: opts.openaiBaseUrl } : {}) });
      return new SeededGrantsProvider(provider);
    },
  });
  return { provider: primary, ...(wiring.providerFactory !== undefined ? { providerFactory: wiring.providerFactory } : {}) };
}
