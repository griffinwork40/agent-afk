/**
 * The credential a session sends to its OpenAI-compatible endpoint.
 *
 * Contract: a ChatGPT login found only as the last-resort tier of
 * `resolveOpenAIAuth` belongs to OpenAI's own hosts. Nobody paired it with a
 * custom endpoint, so that endpoint gets the same placeholder a keyless tier
 * sends (`session/slot-endpoint-key.ts`). Keys, and a tier that names
 * `chatgpt-oauth`, were chosen by the operator and pass through.
 *
 * The result is tagged `config`, not `chatgpt-oauth`: that tag is what enables
 * the mid-session token refresh, which would load the login again.
 *
 * @module agent/providers/openai-compatible/endpoint-auth
 */
import { classifyEndpoint, OFFICIAL_API_HOSTS } from '../../auth/credential-endpoint.js';
import { SLOT_PLACEHOLDER_KEY } from '../../session/slot-endpoint-key.js';
import { resolveOpenAIAuth, type AuthResolverDeps, type OpenAIAuthResolution } from './auth.js';

export function resolveOpenAIAuthForEndpoint(
  explicitConfigKey: string | undefined,
  baseURL: string | undefined,
  deps: AuthResolverDeps = {},
  forceChatgptOAuth = false,
): OpenAIAuthResolution {
  const auth = resolveOpenAIAuth(explicitConfigKey, deps, forceChatgptOAuth);
  const isLogin = auth.source === 'chatgpt-oauth' || auth.source === 'chatgpt-oauth-expired';
  if (!isLogin || forceChatgptOAuth || !baseURL) return auth;
  if (classifyEndpoint(baseURL, OFFICIAL_API_HOSTS.openai) === 'official') return auth;
  return { apiKey: SLOT_PLACEHOLDER_KEY, source: 'config' };
}
