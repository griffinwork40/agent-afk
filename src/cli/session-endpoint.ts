/**
 * Endpoint and credentials for a server-hosted session (`afk web`, ACP).
 *
 * Contract: `AFK_LOCAL_BASE_URL` redirects every Anthropic-routed model of the
 * session, children included, and the ambient Anthropic credential never goes
 * to that endpoint: the key is left undefined so the provider's token
 * resolution supplies `AFK_LOCAL_API_KEY` or the `local` placeholder (the same
 * rule the provider router applies, #6100). `AFK_OPENAI_BASE_URL` likewise
 * redirects every OpenAI-routed model, with `OPENAI_API_KEY`, as in `afk chat`;
 * the provider keeps a ChatGPT login away from it (`endpoint-auth.ts`).
 *
 * @module cli/session-endpoint
 */
import { env } from '../config/env.js';
import { classifyEndpoint, OFFICIAL_API_HOSTS } from '../agent/auth/credential-endpoint.js';
import { providerForModel } from '../agent/providers/index.js';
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

/** Throws, before reading any credential, when the model's slot key belongs to another provider. */
export function resolveSessionEndpoint(model: string): SessionEndpoint {
  if (slotKeyIsForeign(model)) {
    throw new Error(`Model ${model} is configured for a different provider than AFK_PROVIDER selects. Unset AFK_PROVIDER or change the model.`);
  }
  const baseUrl = localBaseUrl();
  const resolveApiKeyForModel = (m: string): string | undefined =>
    baseUrl !== undefined && providerForModel(m) === 'anthropic' ? undefined : getApiKeyForModel(m);
  return {
    apiKey: resolveApiKeyForModel(model),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(env.AFK_OPENAI_BASE_URL ? { openaiBaseUrl: normalizeOpenAIBaseUrl(env.AFK_OPENAI_BASE_URL) } : {}),
    resolveApiKeyForModel,
  };
}
