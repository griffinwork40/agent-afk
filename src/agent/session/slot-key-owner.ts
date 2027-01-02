/**
 * Detects a model slot whose key belongs to a different provider from the one
 * the model would run on, so `afk web` and ACP can refuse to start on it.
 *
 * Contract: a global `AFK_PROVIDER` pin beats a slot's own `provider` when the
 * provider is chosen (`providerForModel` tier 1), but `applySlotCredentials`
 * still hands that slot's key to the session. With `AFK_PROVIDER=anthropic` and
 * an OpenAI slot, the OpenAI key would go to Anthropic. This is only a refusal
 * check: it changes no key, and other surfaces do not call it.
 *
 * A slot that names its `provider` is decisive. Without one the owner is read
 * from the id, and only when the key would not go to a custom endpoint: a
 * gateway may serve any id under its own key. An id that no routing rule
 * recognizes has no known owner; the pin is then the operator's only way to
 * route it, so it is allowed.
 *
 * @module agent/session/slot-key-owner
 */
import { env } from '../../config/env.js';
import { classifyEndpoint, OFFICIAL_API_HOSTS } from '../auth/credential-endpoint.js';
import { providerForModel, type ProviderId } from '../providers/index.js';
import { sameCredentialFamily } from '../tools/child-credential.js';
import { resolveBinding } from './model-slots.js';
import { explicitSlotRoute } from './slot-route.js';

/** The endpoints the session will really use, not merely the ones configured. */
export interface SessionEndpoints {
  baseUrl: string | undefined;
  openaiBaseUrl: string | undefined;
}

/**
 * The provider the id alone points at, ignoring the pin, or undefined when only
 * a fallback would pick one: `providerForModel` resolves an unrecognized id
 * differently with and without an OpenAI base URL.
 */
function namedProvider(model: string): ProviderId | undefined {
  const bare = providerForModel(model, { explicit: '', openaiBaseUrl: '' });
  return bare === providerForModel(model, { explicit: '', openaiBaseUrl: 'set' }) ? bare : undefined;
}

/** A vendor's own API under an endpoint variable is not a gateway. */
function isGateway(url: string | undefined, vendor: keyof typeof OFFICIAL_API_HOSTS): boolean {
  return Boolean(url) && classifyEndpoint(url!, OFFICIAL_API_HOSTS[vendor]) !== 'official';
}

export function slotKeyIsForeign(model: string, endpoints: SessionEndpoints): boolean {
  const binding = resolveBinding(model);
  const wire = providerForModel(model);
  const redirected = wire === 'anthropic'
    ? isGateway(endpoints.baseUrl, 'anthropic')
    // The SDK reads OPENAI_BASE_URL itself when the session passes no endpoint.
    : wire === 'openai-compatible' && isGateway(endpoints.openaiBaseUrl ?? env.OPENAI_BASE_URL, 'openai');
  // A keyless slot behind a gateway has no key to misplace.
  if (binding.apiKey === undefined && redirected) return false;
  const gateway = redirected || Boolean(binding.baseUrl);
  const owner = explicitSlotRoute(binding.provider)
    ?? (binding.apiKey !== undefined && !gateway ? namedProvider(model) : undefined);
  return owner !== undefined && !sameCredentialFamily(owner, wire);
}
