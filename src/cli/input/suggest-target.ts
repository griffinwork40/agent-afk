/**
 * Contract: endpoint selection for side calls (ghost text, live narration).
 * They carry session content, so they may not leave their model's endpoint.
 *   - A slot with its own `baseUrl` / `apiKey` is called with that slot's id,
 *     endpoint and key. A slot naming its own endpoint never receives an
 *     ambient credential (`OPENAI_API_KEY`, the ChatGPT login, `XAI_API_KEY`,
 *     the Anthropic login): with no slot key it gets a placeholder.
 *   - An Anthropic-routed model follows `AFK_LOCAL_BASE_URL`, as the session
 *     does. The one exception is an explicit `AFK_SUGGEST_MODEL` naming a
 *     Claude model, which is the operator asking for api.anthropic.com.
 *
 * Such calls go through the stateless one-shot router, so two bindings can
 * never share a pooled provider or a cached credential. Everything else keeps
 * the pooled-provider path (see ./suggest-completer).
 *
 * @module cli/input/suggest-target
 */

import { providerForModel, type ProviderRouteHints } from '../../agent/providers/index.js';
import type { OneShotTarget } from '../../agent/providers/shared/one-shot-router.js';
import { resolveBinding, unconfiguredSlotError } from '../../agent/session/model-slots.js';
import { explicitSlotRoute } from '../../agent/session/slot-route.js';
import { env } from '../../config/env.js';
import type { SuggestContext } from './suggest-types.js';

/** The session facts that decide where a side call may go. */
export type SideCallSession = Pick<SuggestContext, 'model' | 'baseUrl' | 'provider'>;

/** A side call that must bypass the shared provider pool. */
export interface BoundTarget extends OneShotTarget {
  /** The slot's `maxConcurrency`: side calls count against the endpoint's cap. */
  maxConcurrency?: number;
}

/**
 * The custom endpoint an Anthropic-routed session on `model` talks to, or
 * undefined for api.anthropic.com. Slot endpoint first, as in
 * `applySlotCredentials`; `AFK_LOCAL_BASE_URL` applies whatever the model id.
 */
export function customAnthropicEndpoint(model: string): string | undefined {
  return resolveBinding(model).baseUrl ?? (env.AFK_LOCAL_BASE_URL || undefined);
}

/** Routing hints for `model`. `--provider` pins the session's own model only. */
export function sideCallHints(model: string, session: SideCallSession): ProviderRouteHints | undefined {
  const explicit = model === session.model ? session.provider : undefined;
  if (!explicit && !session.baseUrl) return undefined;
  return {
    ...(explicit ? { explicit } : {}),
    ...(session.baseUrl ? { openaiBaseUrl: session.baseUrl } : {}),
  };
}

/**
 * Resolve `model` to a target with its own endpoint or credential, or null when
 * the pooled provider for its family serves it. Throws for an unconfigured
 * slot, whose empty id would otherwise fall through to a cloud default.
 */
export function resolveBoundTarget(model: string, session: SideCallSession): BoundTarget | null {
  const slotError = unconfiguredSlotError(model);
  if (slotError) throw new Error(slotError);

  const binding = resolveBinding(model);
  const route = explicitSlotRoute(binding.provider) ?? providerForModel(model, sideCallHints(model, session));
  const operatorChoseClaude = Boolean(env.AFK_SUGGEST_MODEL) && /^claude[-_]/i.test(binding.id);
  const ownEndpoint = binding.baseUrl
    ?? (route === 'anthropic' && !operatorChoseClaude ? customAnthropicEndpoint(model) : undefined);

  if (ownEndpoint !== undefined) {
    // 'local' is the main session's Anthropic-shim placeholder (token-resolution.ts).
    // For an OpenAI-compatible slot the session falls back to OPENAI_API_KEY
    // instead; a side call must not.
    const placeholder = (route === 'anthropic' && env.AFK_LOCAL_API_KEY) || 'local';
    // An OAuth family would send the subscription login to this endpoint.
    const provider = route === 'xai-oauth' ? 'xai' : route;
    return {
      model: binding.id,
      provider,
      binding: { baseUrl: ownEndpoint, apiKey: binding.apiKey ?? placeholder, provider },
      ...(binding.maxConcurrency !== undefined ? { maxConcurrency: binding.maxConcurrency } : {}),
    };
  }

  // chatgpt-oauth: the router forces the subscription login; the pooled
  // provider's complete() cannot, and would bill OPENAI_API_KEY instead.
  if (binding.apiKey === undefined && binding.provider !== 'chatgpt-oauth') return null;
  const baseUrl = route === 'openai-compatible' ? session.baseUrl : undefined;
  return {
    model: binding.id,
    provider: route,
    binding: {
      ...(baseUrl ? { baseUrl } : {}),
      ...(binding.apiKey !== undefined ? { apiKey: binding.apiKey } : {}),
      ...(binding.provider !== undefined ? { provider: binding.provider } : {}),
    },
  };
}
