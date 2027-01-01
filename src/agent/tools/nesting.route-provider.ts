/**
 * Provider selection and construction for forked children, shared by every
 * child provider builder (`nesting.ts`, `nesting.restricted-providers.ts`).
 *
 * @module agent/tools/nesting.route-provider
 */

import { env } from '../../config/env.js';
import type { ModelProvider } from '../provider.js';
import type { AgentModelInput } from '../types.js';
import { AnthropicDirectProvider } from '../providers/anthropic-direct/index.js';
import type { AnthropicDirectProviderOptions } from '../providers/anthropic-direct/provider-options.js';
import { OpenAICompatibleProvider, type OpenAICompatibleProviderOptions } from '../providers/openai-compatible/index.js';
import { XaiProvider, type XaiProviderOptions } from '../providers/xai/index.js';
import { resolveXaiConstructionAuthMode } from '../providers/xai/force-mode.js';
import { normalizeProviderId } from '../providers/provider-id.js';
import { providerForModel } from '../providers/index.js';

/** The constructor options a child builder may set; every provider accepts all of them. */
export type ChildProviderOptions = Pick<
  AnthropicDirectProviderOptions & OpenAICompatibleProviderOptions,
  | 'permissions'
  | 'subagentExecutor'
  | 'skillExecutor'
  | 'readOnlyBash'
  | 'readOnlyMemory'
  | 'readOnlyState'
  | 'blockDestructiveGit'
  | 'isGroundStateSession'
  | 'subscribeHandler'
  | 'customTools'
  | 'canUseTool'
  | 'workspaceStore'
>;

/** xAI child provider. Honours an AFK_PROVIDER auth pin, as `resolveProvider` does for a parent. */
function xaiChildProvider(route: 'xai' | 'xai-oauth', opts: XaiProviderOptions): XaiProvider {
  const pin = normalizeProviderId(env.AFK_PROVIDER);
  const authMode = resolveXaiConstructionAuthMode(route, pin === 'xai' || pin === 'xai-oauth');
  return new XaiProvider({ ...opts, ...(authMode !== undefined ? { authMode } : {}) });
}

/**
 * Construct the provider that `model` routes to, with exactly `opts`.
 *
 * Invariant: this function never adds, drops or defaults a restriction. The
 * builders differ in which ones they set, so each states its own options in
 * full. The only route-specific additions are `baseURL`
 * (openai-compatible) and `authMode` (xAI).
 *
 * @param openaiBaseUrl Endpoint for an OpenAI-routed child; ignored on every
 *   other route. Required so each builder states whether it forwards one.
 */
export function buildRoutedChildProvider(
  model: AgentModelInput | undefined,
  opts: ChildProviderOptions,
  openaiBaseUrl: string | undefined,
): ModelProvider {
  const route = providerForModel(typeof model === 'string' ? model : undefined);
  switch (route) {
    case 'openai-compatible':
      return new OpenAICompatibleProvider({
        ...opts,
        ...(openaiBaseUrl !== undefined ? { baseURL: openaiBaseUrl } : {}),
      });
    // Invariant: a Grok child's config carries the xAI key, so Grok needs its own
    // branch; the Anthropic provider would send that key to Anthropic.
    // XaiProvider wraps OpenAICompatibleProvider for the Chat Completions wire
    // path while adding xAI-specific auth logic. Without this branch, grok-*
    // children silently fall through to AnthropicDirectProvider, misrouting
    // requests to api.anthropic.com and bypassing restrictions.
    case 'xai':
    case 'xai-oauth':
      return xaiChildProvider(route, opts);
    // Mirrors the resolveProvider() default: unrecognised models have already
    // been routed to 'anthropic' by providerForModel.
    case 'anthropic':
      return new AnthropicDirectProvider(opts);
    default: {
      // A new ProviderId without a case above fails to compile here. Throwing
      // (not defaulting) keeps a child's key from reaching the wrong vendor.
      const unhandled: never = route;
      throw new Error(`No child provider for route: ${String(unhandled)}`);
    }
  }
}
