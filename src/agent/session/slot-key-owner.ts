/**
 * Detects a model slot whose key belongs to a different provider from the one
 * the model will actually run on.
 *
 * Contract: a global `AFK_PROVIDER` pin beats a slot's own `provider` when the
 * provider is chosen (`providerForModel` tier 1), but `applySlotCredentials`
 * still hands that slot's key to the session. With `AFK_PROVIDER=anthropic` and
 * an OpenAI slot, the OpenAI key would go to Anthropic. `applySlotCredentials`
 * drops such a key for every session, children included; `afk web` and ACP also
 * refuse to start on such a model, so the user learns why.
 *
 * A slot that names its `provider` is decisive. Without one the owner can only
 * be guessed from the id, and only when the key would not go to a custom
 * endpoint: a gateway may serve any id under its own key. A global endpoint
 * counts only for the provider it redirects, and a keyless slot behind it has
 * no key to misplace.
 *
 * `wire` is the provider the session really runs on, when the caller knows it:
 * `--provider` beats `AFK_PROVIDER`, which is all `providerForModel` can see.
 *
 * @module agent/session/slot-key-owner
 */
import { env } from '../../config/env.js';
import { classifyEndpoint, OFFICIAL_API_HOSTS } from '../auth/credential-endpoint.js';
import { providerForModel } from '../providers/index.js';
import type { ProviderId } from '../providers/provider-id.js';
import { sameCredentialFamily } from '../tools/child-credential.js';
import { resolveBinding, type ModelSlots } from './model-slots.js';
import { explicitSlotRoute } from './slot-route.js';

/** A provider's own API under a global endpoint variable is not a gateway. */
function isGateway(url: string | undefined, vendor: keyof typeof OFFICIAL_API_HOSTS): boolean {
  return Boolean(url) && classifyEndpoint(url!, OFFICIAL_API_HOSTS[vendor]) !== 'official';
}

export function slotKeyIsForeign(
  model: string,
  slots?: ModelSlots,
  wire: ProviderId = providerForModel(model, slots ? { slots } : undefined),
): boolean {
  const binding = resolveBinding(model, slots);
  const redirected = wire === 'anthropic'
    ? isGateway(env.AFK_LOCAL_BASE_URL, 'anthropic')
    // The SDK reads OPENAI_BASE_URL itself when AFK's own variable is unset.
    : wire === 'openai-compatible' && isGateway(env.AFK_OPENAI_BASE_URL || env.OPENAI_BASE_URL, 'openai');
  if (binding.apiKey === undefined && redirected) return false;
  const gateway = redirected || Boolean(binding.baseUrl);
  const owner = explicitSlotRoute(binding.provider)
    // `explicit: ''` ignores the pin: the provider the id alone points at.
    ?? (binding.apiKey !== undefined && !gateway ? providerForModel(model, { explicit: '', ...(slots ? { slots } : {}) }) : undefined);
  return owner !== undefined && !sameCredentialFamily(owner, wire);
}
