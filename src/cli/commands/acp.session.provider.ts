import { parseProvider } from '../provider-parser.js';
import type { ParseProviderOptions } from '../provider-parser.js';
import { AnthropicDirectProvider } from '../../agent/providers/anthropic-direct/index.js';
import { topLevelSurfaceAllowedTools } from '../../agent/tools/top-level-allowlist.js';
import { cliProviderFamily } from '../provider-selection.js';
import { injectedProviderWiring } from '../provider-fallback-factory.js';
import type { ModelProvider } from '../../agent/provider.js';

export interface AcpProviderWiring {
  provider: ModelProvider;
  providerFactory?: (model: string | undefined) => ModelProvider;
}

/**
 * Build the ACP primary provider and, unless the operator pinned a provider
 * family, the per-session fallback factory for `models.fallback`.
 *
 * When `models.fallback` is configured and the primary hits a usage-limit or
 * model-rejected error, `AgentSession` calls `providerFactory` with the
 * fallback model and replays the turn on the returned provider — identical to
 * the chat / daemon wiring.  The factory re-uses `parseProvider` so every
 * ACP-routable provider family (Anthropic, OpenAI-compatible, xAI) is covered.
 *
 * A pinned provider (`AFK_PROVIDER`) forces one family for every model, so the
 * factory is omitted: a fallback on the wrong backend would be misleading.
 */
export function createAcpProviderWiring(opts: ParseProviderOptions): AcpProviderWiring {
  const model = opts.model ?? '';
  return injectedProviderWiring({
    model,
    build: (m): ModelProvider =>
      parseProvider(undefined, { ...opts, model: m }) ?? new AnthropicDirectProvider({
        ...(opts.subagentExecutor !== undefined ? { subagentExecutor: opts.subagentExecutor } : {}),
        ...(opts.skillExecutor !== undefined ? { skillExecutor: opts.skillExecutor } : {}),
        ...(opts.composeExecutor !== undefined ? { composeExecutor: opts.composeExecutor } : {}),
        ...(opts.memoryStore !== undefined ? { memoryStore: opts.memoryStore } : {}),
        ...(opts.stateStore !== undefined ? { stateStore: opts.stateStore } : {}),
        ...(opts.mcpManager !== undefined ? { mcpManager: opts.mcpManager } : {}),
        ...(opts.canUseTool !== undefined ? { canUseTool: opts.canUseTool } : {}),
        permissions: { allowedTools: topLevelSurfaceAllowedTools(opts.mcpManager?.getMcpToolWireNames() ?? []) },
        surface: 'cli',
      }),
    familyOf: (m) => cliProviderFamily(undefined, { model: m }),
  });
}

/**
 * @deprecated Use `createAcpProviderWiring` instead.
 * Kept for any external embedder that calls this directly; it returns only the
 * provider (no factory), preserving the pre-#4911 behaviour for callers that
 * have not migrated.
 */
export function createAcpProvider(opts: ParseProviderOptions): ModelProvider {
  return createAcpProviderWiring(opts).provider;
}
