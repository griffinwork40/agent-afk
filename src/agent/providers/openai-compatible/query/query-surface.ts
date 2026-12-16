/**
 * ProviderQuery read-only surface for the openai-compatible provider.
 *
 * Extracted from `query.ts` (350-code-line ceiling) — see issue #4521.
 * Contains the pure delegating methods that only read session state and
 * never mutate anything on the owning query instance.
 *
 * Context contract:
 *   The caller (OpenAICompatibleQuery) passes `this` as a QuerySurfaceContext
 *   so every accessor reflects the live instance state.
 *
 * @module agent/providers/openai-compatible/query/query-surface
 */

import type {
  ProviderContextUsage,
  ProviderMcpServerStatus,
  ProviderAccountInfo,
  ProviderModelInfo,
  ProviderCommandInfo,
  ProviderAgentInfo,
  ProviderUsage,
} from '../../../provider.js';
import { contextLimitFor } from '../../../model-limits.js';
import { collectSupportedCommands } from '../../shared/supported-commands.js';
import {
  contextWindowTokensUsed,
  buildContextUsageFields,
  resolveAutoCompactThreshold,
} from '../../shared/auto-compact.js';
import type { AgentConfig } from '../../../types/config-types.js';
import { OPENAI_COMPATIBLE_MODELS } from './capabilities.js';

/** Live accessors the read-only query surface needs from the owning query instance. */
export interface QuerySurfaceContext {
  readonly currentModel: string;
  readonly lastUsage: ProviderUsage | null;
  readonly opts: {
    readonly auth: { readonly source: string };
    readonly mcpManager?: {
      getServerStates(): Array<{ serverName: string; status: string; toolCount?: number }>;
    };
  };
}

/** Returns the list of supported slash commands. */
export async function getSupportedCommands(): Promise<ProviderCommandInfo[]> {
  return collectSupportedCommands();
}

/** Returns the static list of supported OpenAI-compatible models. */
export async function getSupportedModels(): Promise<ProviderModelInfo[]> {
  return OPENAI_COMPATIBLE_MODELS;
}

/** Returns an empty agent list (openai-compatible provider exposes no agents). */
export async function getSupportedAgents(): Promise<ProviderAgentInfo[]> {
  return [];
}

/** Returns context-window usage for the current session. */
export async function getContextUsage(ctx: QuerySurfaceContext, autoCompact: AgentConfig['autoCompact']): Promise<ProviderContextUsage> {
  const last = ctx.lastUsage;
  const contextLimit = contextLimitFor(ctx.currentModel, ctx.opts.auth.source === 'chatgpt-oauth');
  let percentage: number | undefined;
  if (last && contextLimit > 0) {
    const used = contextWindowTokensUsed(last);
    percentage = Math.min(100, Math.max(0, (used / contextLimit) * 100));
  }
  const { totalTokens, apiUsage } = buildContextUsageFields(last);
  return {
    tools: [],
    agents: [],
    // Enabled iff the config resolves a threshold (#5768: no per-instance cached field).
    isAutoCompactEnabled: resolveAutoCompactThreshold(autoCompact) !== undefined,
    apiUsage,
    totalTokens,
    ...(percentage !== undefined ? { percentage } : {}),
    maxTokens: contextLimit,
  };
}

/** Returns MCP server status for all configured servers. */
export async function getMcpServerStatus(ctx: QuerySurfaceContext): Promise<ProviderMcpServerStatus[]> {
  if (!ctx.opts.mcpManager) return [];
  return ctx.opts.mcpManager.getServerStates().map((s) => ({
    name: s.serverName,
    status: s.status,
    toolCount: s.toolCount,
  }));
}

/** Returns the account/auth-source info for this session. */
export async function getAccountInfo(ctx: QuerySurfaceContext): Promise<ProviderAccountInfo> {
  return { authSource: ctx.opts.auth.source };
}
