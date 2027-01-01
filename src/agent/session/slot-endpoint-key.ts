/**
 * The key for a model slot that names its own endpoint but no key.
 *
 * Contract: an ambient credential (`OPENAI_API_KEY`, `XAI_API_KEY`, a ChatGPT
 * or SuperGrok login) belongs to its provider's own API, or to the endpoint the
 * operator paired it with globally (`AFK_OPENAI_BASE_URL`, `AFK_XAI_BASE_URL`).
 * A slot pointing anywhere else gets a fixed placeholder, which keyless local
 * servers accept. Anthropic slots already work this way
 * (`anthropic-direct/query/token-resolution.ts`), as do REPL side calls.
 *
 * @module agent/session/slot-endpoint-key
 */
import { env } from '../../config/env.js';
import { classifyEndpoint, OFFICIAL_API_HOSTS } from '../auth/credential-endpoint.js';
import type { ProviderId } from '../providers/index.js';
import type { ModelSlotBinding } from './model-slots.js';

/** Non-secret key sent to an endpoint that was given none. */
export const SLOT_PLACEHOLDER_KEY = 'local';

function originOf(url: string | undefined): string | undefined {
  try { return url ? new URL(url.trim()).origin : undefined; } catch { return undefined; }
}

/**
 * The placeholder when `binding`'s endpoint must not receive an ambient
 * credential; undefined when the normal key resolution is right (a slot key, no
 * slot endpoint, the provider's own API, or the globally configured endpoint).
 * A slot that names a login (`chatgpt-oauth`, `xai-oauth`) chose its credential.
 */
export function slotEndpointPlaceholderKey(
  binding: Pick<ModelSlotBinding, 'apiKey' | 'baseUrl' | 'provider'>,
  route: ProviderId,
): string | undefined {
  const { apiKey, baseUrl, provider } = binding;
  if (apiKey !== undefined || !baseUrl || provider === 'chatgpt-oauth' || provider === 'xai-oauth') return undefined;
  const openai = route === 'openai-compatible';
  if (!openai && route !== 'xai' && route !== 'xai-oauth') return undefined;
  if (classifyEndpoint(baseUrl, OFFICIAL_API_HOSTS[openai ? 'openai' : 'xai']) === 'official') return undefined;
  const paired = openai ? [env.AFK_OPENAI_BASE_URL, env.OPENAI_BASE_URL] : [env.AFK_XAI_BASE_URL];
  const origin = originOf(baseUrl);
  return origin !== undefined && paired.some((url) => originOf(url) === origin) ? undefined : SLOT_PLACEHOLDER_KEY;
}

/**
 * True when an xAI slot must run in API-key mode: it has its own endpoint and
 * does not ask for the SuperGrok login. Auto mode would send a stored login
 * there, and even `AFK_XAI_BASE_URL` pairs an endpoint with the key only.
 */
export function xaiSlotNeedsKeyMode(binding: Pick<ModelSlotBinding, 'baseUrl' | 'provider'>): boolean {
  return Boolean(binding.baseUrl) && binding.provider !== 'xai-oauth'
    && classifyEndpoint(binding.baseUrl!, OFFICIAL_API_HOSTS.xai) !== 'official';
}
