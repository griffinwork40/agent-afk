/**
 * Context-usage reporting for the OpenAI-compatible provider.
 *
 * Extracted from `query.ts` to keep it within the 350-code-line ceiling.
 * `buildOpenAIContextUsage` is the sole export — `OpenAICompatibleQuery`
 * delegates its `getContextUsage()` implementation here.
 *
 * @module agent/providers/openai-compatible/query.context-usage
 */

import type { ProviderContextUsage, ProviderUsage } from '../../provider.js';
import { contextLimitFor } from '../../model-limits.js';
import {
  contextWindowTokensUsed,
  buildContextUsageFields,
  resolveAutoCompactThreshold,
} from '../shared/auto-compact.js';
import { resolveEffectiveMaxOutputTokens } from './query/model-params.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { OpenAIAuthResolution } from './auth.js';

/** Minimal slice of `OpenAICompatibleQuery` needed to compute context usage. */
export interface ContextUsageSource {
  readonly currentModel: string;
  readonly lastUsage: ProviderUsage | null;
  readonly opts: {
    readonly config: Pick<AgentConfig, 'autoCompact' | 'maxOutputTokens'>;
    readonly auth: Pick<OpenAIAuthResolution, 'source'>;
  };
}

/**
 * Build the `ProviderContextUsage` snapshot for an OpenAI-compatible session.
 *
 * Passes the live model and subscription-path budget to
 * `resolveAutoCompactThreshold` so `isAutoCompactEnabled` reflects the
 * per-model safe cap rather than the raw config threshold (#5799 item 3).
 */
export function buildOpenAIContextUsage(src: ContextUsageSource): ProviderContextUsage {
  const { currentModel, lastUsage: last, opts } = src;
  const subscriptionPath = opts.auth.source === 'chatgpt-oauth';
  const contextLimit = contextLimitFor(currentModel, subscriptionPath);
  let percentage: number | undefined;
  if (last && contextLimit > 0) {
    const used = contextWindowTokensUsed(last);
    percentage = Math.min(100, Math.max(0, (used / contextLimit) * 100));
  }
  const { totalTokens, apiUsage } = buildContextUsageFields(last);
  return {
    tools: [],
    agents: [],
    // Pass the live model and budget so the flag reflects the per-model safe
    // cap rather than the raw threshold (#5799 item 3).
    isAutoCompactEnabled: resolveAutoCompactThreshold(
      opts.config.autoCompact,
      currentModel,
      {
        subscriptionPath,
        maxOutputTokens: resolveEffectiveMaxOutputTokens(currentModel, opts.config.maxOutputTokens),
      },
    ) !== undefined,
    apiUsage,
    totalTokens,
    ...(percentage !== undefined ? { percentage } : {}),
    maxTokens: contextLimit,
  };
}
