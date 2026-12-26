/**
 * Inner-provider resolution for {@link ProviderRouter}.
 *
 * Extracted from provider-router.ts to stay within the 350-code-line ceiling.
 * Owns the credential anti-leak logic, slot credential application, and routing
 * signature construction for a given model.
 *
 * @module agent/providers/router/provider-router.resolve
 */

import type { ModelProvider } from '../../provider.js';
import type { AgentConfig } from '../../types/config-types.js';
import { applySlotCredentials, slotDecidesKey, withoutStartupSlot } from '../../session/slot-credentials.js';
import { slotDenyKey } from '../../tools/operator-denied.slots.js';
import type { ProviderRouterDeps } from './provider-router.js';

export interface ResolvedInner {
  provider: ModelProvider;
  innerConfig: AgentConfig;
  signature: string;
}

/**
 * Resolve the effective inner-construction inputs for `model`: its provider,
 * the fully credential-resolved inner config (per-family apiKey anti-leak +
 * per-slot provider/baseUrl/apiKey via {@link applySlotCredentials}), and a
 * routing SIGNATURE capturing the inner's identity.
 *
 * The signature is what `buildInner` stores and the event lane / setModel
 * compare against: two models with the same signature can share one live inner;
 * a differing signature forces a rebuild. Crucially it folds in the per-slot
 * endpoint/credentials — without that, a same-family switch onto a different
 * backend (a cloud OpenAI model → a local OpenAI-shim tier on its own baseUrl)
 * would reuse the old inner's frozen credentials and keep hitting the old
 * endpoint. Pure w.r.t. router state: operates on a fresh copy of baseConfig.
 */
export function resolveInner(
  baseConfig: AgentConfig,
  startupFamily: string,
  model: string | undefined,
  deps: ProviderRouterDeps,
): ResolvedInner {
  const provider = deps.resolveProvider(model);

  // Start from the endpoint and key the session had BEFORE its startup slot
  // was applied, or the credential resolved below goes to that slot's server.
  const innerConfig: AgentConfig = withoutStartupSlot(baseConfig);
  innerConfig.model = (model ?? baseConfig.model) as AgentConfig['model'];

  // Anti-leak credential rule: honor an explicit/startup-resolved key only
  // for the family it was resolved for; otherwise resolve the key for THIS
  // model's family (never inherit another family's credential).
  if (provider.name !== startupFamily) innerConfig.apiKey = undefined;
  // The lookup can open a macOS keychain prompt, so skip it when unused.
  // Track whether the key was already present (caller-provided) before the
  // ambient lookup, so the local-endpoint guard below can distinguish them.
  const hadKeyBeforeLookup = innerConfig.apiKey !== undefined;
  if (!slotDecidesKey(model)) innerConfig.apiKey ??= deps.resolveApiKey(model);
  if (innerConfig.apiKey === undefined) delete (innerConfig as { apiKey?: string }).apiKey;

  // Per-tier slot credentials (model-slots Stage 2) override when a slot
  // carries explicit provider/baseUrl/apiKey for the (possibly aliased) model.
  applySlotCredentials(innerConfig);

  // Local-endpoint guard (#6100 case 1): when the Anthropic inner has a baseUrl
  // (the session's own custom endpoint, e.g. AFK_LOCAL_BASE_URL — preserved by
  // withoutStartupSlot because it is the session credential, not a startup-slot
  // override) AND the key was injected solely by the ambient resolveApiKey lookup
  // (i.e. the caller did not explicitly provide one), do NOT forward the global
  // ANTHROPIC_API_KEY to that endpoint. token-resolution.ts documents that local
  // mode uses config.apiKey → AFK_LOCAL_API_KEY → 'local'; a globally-resolved
  // key placed here bypasses that rule and leaks a real credential to a
  // self-hosted shim. A caller-provided key (hadKeyBeforeLookup) is intentional
  // and kept: the user configured both baseUrl and apiKey deliberately.
  if (
    provider.name === 'anthropic' &&
    typeof innerConfig.baseUrl === 'string' && innerConfig.baseUrl.length > 0 &&
    !hadKeyBeforeLookup
  ) {
    delete (innerConfig as { apiKey?: string }).apiKey;
  }

  // Identity = family + resolved endpoint(s) + resolved key. NUL-joined so no
  // value can collide across fields. In-memory only — never logged/persisted.
  const signature = [
    provider.name,
    innerConfig.baseUrl ?? '',
    innerConfig.openaiBaseUrl ?? '',
    innerConfig.apiKey ?? '',
    // Fold the forced-ChatGPT-OAuth intent in: a `provider: 'chatgpt-oauth'`
    // tier clears apiKey + shares the openai base with a plain openai tier, so
    // without this a switch between them would collide and skip the rebuild.
    innerConfig.forceChatgptOAuth ? 'chatgpt-oauth' : '',
    // Symmetric for SuperGrok OAuth vs API-key xAI tiers.
    innerConfig.forceXaiOAuth ? 'xai-oauth' : '',
    innerConfig.forceXaiApiKey ? 'xai-apikey' : '',
    // Slot-only xAI endpoint (not global AFK_OPENAI_BASE_URL).
    innerConfig.xaiBaseUrl ?? '',
    // Per-slot tool deny list (tools.disabledBySlot): the live inner's
    // dispatcher froze the old model's list, so a switch onto a slot with a
    // different list must rebuild rather than forward setModel().
    slotDenyKey(innerConfig.model),
  ].join('\u0000');

  return { provider, innerConfig, signature };
}
