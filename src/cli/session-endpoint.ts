/**
 * Endpoint and credentials for a server-hosted session (`afk web`, ACP).
 *
 * Contract: `AFK_LOCAL_BASE_URL` redirects every Anthropic-routed model of the
 * session, children included, and the ambient Anthropic credential never goes
 * to that endpoint: the key is left undefined so the provider's token
 * resolution supplies `AFK_LOCAL_API_KEY` or the `local` placeholder (the same
 * rule the provider router applies, #6100). `AFK_OPENAI_BASE_URL` likewise
 * redirects OpenAI-routed models, with `OPENAI_API_KEY`, as in `afk chat`, but
 * only when no ChatGPT login could follow it there ({@link openaiBaseUrl}).
 *
 * @module cli/session-endpoint
 */
import { env } from '../config/env.js';
import { classifyEndpoint, OFFICIAL_API_HOSTS } from '../agent/auth/credential-endpoint.js';
import { loadOpenAICredential } from '../agent/auth/credential-resolver.js';
import { bindKeysToEndpoint } from '../agent/auth/endpoint-keys.js';
import { providerForModel } from '../agent/providers/index.js';
import { getSlotBindings } from '../agent/session/model-slots.js';
import { slotKeyIsForeign } from '../agent/session/slot-key-owner.js';
import { normalizeOpenAIBaseUrl } from './config.js';
import { getApiKeyForModel } from './shared-helpers.js';

export interface SessionEndpoint {
  /** The session's own key, or undefined when the provider must resolve it. */
  apiKey: string | undefined;
  /** Anthropic-compatible endpoint, when one is configured. */
  baseUrl?: string;
  /** OpenAI-compatible endpoint, when one is configured. */
  openaiBaseUrl?: string;
  /** Per-model key for child agents, under the same rule as `apiKey`. */
  resolveApiKeyForModel: (model: string) => string | undefined;
}

/**
 * The configured Anthropic-compatible endpoint, or undefined. Anthropic's own
 * API is not one: it takes the Anthropic credential, not a placeholder.
 */
export function localBaseUrl(): string | undefined {
  const url = env.AFK_LOCAL_BASE_URL;
  return url && classifyEndpoint(url, OFFICIAL_API_HOSTS.anthropic) !== 'official' ? url : undefined;
}

/**
 * The configured OpenAI-compatible endpoint, or undefined when a hosted session
 * must not use it. The OpenAI provider sends whatever credential it finds to
 * the endpoint it is given. Without a key in the environment that is what
 * `codex login` stored, and a `chatgpt-oauth` tier without a URL always uses
 * the ChatGPT login. In both cases the session stays on OpenAI's own hosts.
 */
export function openaiBaseUrl(): string | undefined {
  if (!env.AFK_OPENAI_BASE_URL || !loadOpenAICredential()?.trim()) return undefined;
  const loginTier = Object.values(getSlotBindings()).some((b) => b.provider === 'chatgpt-oauth' && !b.baseUrl);
  return loginTier ? undefined : normalizeOpenAIBaseUrl(env.AFK_OPENAI_BASE_URL);
}

/** Throws, before building anything, when the model's slot key belongs to another provider. */
export function resolveSessionEndpoint(model: string): SessionEndpoint {
  const baseUrl = localBaseUrl();
  const openai = openaiBaseUrl();
  if (slotKeyIsForeign(model, { baseUrl, openaiBaseUrl: openai })) {
    throw new Error(`Model ${model} is configured for a different provider than AFK_PROVIDER selects. Unset AFK_PROVIDER or change the model.`);
  }
  const resolve = (m: string): string | undefined =>
    baseUrl !== undefined && providerForModel(m) === 'anthropic' ? undefined : getApiKeyForModel(m);
  return {
    apiKey: resolve(model),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(openai !== undefined ? { openaiBaseUrl: openai } : {}),
    resolveApiKeyForModel: baseUrl !== undefined ? bindKeysToEndpoint(resolve, baseUrl) : resolve,
  };
}
