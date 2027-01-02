/**
 * Per-slot provider credential application (model slots, Stage 2).
 *
 * A session runs exactly one model. When that model resolves to a slot carrying
 * per-slot `provider`/`baseUrl`/`apiKey`, route those onto the session config so
 * the active provider picks them up at query time:
 *   - apiKey   → `config.apiKey` (read by both providers at query time).
 *   - baseUrl  → `config.baseUrl` (Anthropic) or `config.openaiBaseUrl` (OpenAI),
 *     chosen by the resolved provider family.
 *
 * Lives in its own module (not `model-slots.ts`) because the provider-family
 * inference needs `providerForModel`, and `providers/index.ts` already imports
 * `model-slots.ts` — importing it back there would create a cycle. Nothing
 * imports this module except `agent-session.ts`, so no cycle here.
 *
 * Invariant (#548): for a configured slot the slot's key is *authoritative*.
 * Either the per-slot key is applied, or — for an OpenAI tier or any custom
 * `baseUrl` shim with no per-slot key — `config.apiKey` is CLEARED so the
 * provider falls back to its own env source (`OPENAI_API_KEY` / `~/.codex`, or
 * `AFK_LOCAL_API_KEY`). An OpenAI or xAI tier on its own endpoint gets a fixed
 * placeholder instead, because those env sources belong to the provider's API
 * (see slot-endpoint-key.ts). This matters because the `loadConfig` #548 gate runs
 * *before* slot bindings are installed, so a file-bound non-Anthropic tier can
 * momentarily carry the global Anthropic credential in `config.apiKey`; clearing
 * here — at the point of use, before the provider reads it — guarantees an
 * Anthropic key never reaches an OpenAI tier or a custom-endpoint shim. An
 * Anthropic *cloud* tier with no per-slot key keeps the resolved credential.
 *
 * @module agent/session/slot-credentials
 */

import { providerForModel } from '../providers/index.js';
import { CHATGPT_BACKEND_BASE_URL } from '../providers/openai-compatible/responses-config.js';
import { normalizeProviderId, type ProviderId } from '../providers/provider-id.js';
import { sameCredentialFamily } from '../tools/child-credential.js';
import { slotEndpointPlaceholderKey, xaiSlotNeedsKeyMode } from './slot-endpoint-key.js';
import { getSlotBindings, resolveBinding, SLOT_NAMES, type ModelSlots } from './model-slots.js';
import { explicitSlotRoute } from './slot-route.js';
import { slotKeyIsForeign } from './slot-key-owner.js';
import type { AgentConfig } from '../types.js';

/** The session-config fields {@link applySlotCredentials} may mutate. */
export interface SlotCredentialTarget {
  model: string;
  apiKey?: string;
  baseUrl?: string;
  openaiBaseUrl?: string;
  /** Set true for a `provider: 'chatgpt-oauth'` slot — forces ChatGPT OAuth. */
  forceChatgptOAuth?: boolean;
  /** Set true for a `provider: 'xai-oauth'` slot — forces SuperGrok OAuth. */
  forceXaiOAuth?: boolean;
  /** Set true for a `provider: 'xai'` slot — forces metered API-key mode. */
  forceXaiApiKey?: boolean;
  /** Per-slot xAI endpoint only (never global AFK_OPENAI_BASE_URL). */
  xaiBaseUrl?: string;
  /**
   * Per-endpoint concurrency cap resolved from the active slot's
   * `maxConcurrency`. Set by {@link applySlotCredentials} when the resolved
   * binding carries a `maxConcurrency` value. Cleared to `undefined` for
   * unconfigured slots. Part of #3886.
   */
  endpointConcurrency?: number;
}

/** The endpoint and key a session had before its startup slot was applied. */
interface PreSlotCredentials {
  readonly baseUrl: string | undefined;
  readonly openaiBaseUrl: string | undefined;
  readonly xaiBaseUrl: string | undefined;
  readonly apiKey: string | undefined;
}

/** Symbol own-property, so it survives the `{ ...config }` copies sessions make. */
const PRE_SLOT = Symbol('preSlotCredentials');
type ConfigWithRecord = SlotCredentialTarget & { [PRE_SLOT]?: PreSlotCredentials };

/**
 * Apply the STARTUP model's slot credentials onto the long-lived session
 * config, recording what a later `/model` switch must go back to.
 *
 * Contract: a key only ever goes to the endpoint it was configured for. The
 * session config outlives its startup model, so without the record a switch
 * would send the global credential to the slot's endpoint. A slot with no
 * endpoint of its own has nothing to undo, and its key stays the session's key.
 * Safe to call again on the same config or a copy of it.
 */
export function applyStartupSlotCredentials(
  config: SlotCredentialTarget & { readonly provider?: { readonly name: string } },
): void {
  const target = config as ConfigWithRecord;
  const before = preSlotCredentials(config);
  Object.assign(target, before);
  applySlotCredentials(target, undefined, normalizeProviderId(config.provider?.name));
  // Read from the binding, not by comparing URLs: a slot can name the same URL
  // the session already had and still clear the key.
  const slotHasEndpoint = resolveBinding(target.model).baseUrl !== undefined;
  // Fail closed for non-Anthropic slots: `before.apiKey` can be the global
  // Anthropic key (#548), so the next model must resolve its own.
  const ownKey = providerForModel(target.model) === 'anthropic' ? before.apiKey : undefined;
  target[PRE_SLOT] = { ...before, apiKey: slotHasEndpoint ? ownKey : target.apiKey };
}

/** The endpoint and key a `/model` switch must start from, not the slot's. */
export function preSlotCredentials(config: SlotCredentialTarget): PreSlotCredentials {
  return (config as ConfigWithRecord)[PRE_SLOT] ?? {
    baseUrl: config.baseUrl,
    openaiBaseUrl: config.openaiBaseUrl,
    xaiBaseUrl: config.xaiBaseUrl,
    apiKey: config.apiKey,
  };
}

/**
 * A copy of a used session config with its startup slot undone and the record
 * dropped. Any code that reuses such a config with other credentials must start
 * from this copy: a leftover record would override what it sets.
 */
export function withoutStartupSlot(config: AgentConfig): AgentConfig {
  const copy: AgentConfig = { ...config, ...preSlotCredentials(config) };
  delete (copy as ConfigWithRecord)[PRE_SLOT];
  return copy;
}

/**
 * True when {@link applySlotCredentials} sets or clears the key for `model`
 * whatever it was before, so resolving a global credential first is wasted.
 */
export function slotDecidesKey(model: string | undefined): boolean {
  const { apiKey, baseUrl } = resolveBinding(model);
  return apiKey !== undefined || baseUrl !== undefined;
}

/**
 * Apply the resolved model's per-slot credentials onto `config` in place.
 *
 * Near-no-op when `config.model` is not a configured slot (a raw id or `auto`
 * that does not match any slot's `id`): only clears any inherited OAuth flags so
 * they cannot leak across a `/model` switch. For a configured slot (matched by
 * tier name, custom name, OR raw id equal to a slot's configured `id`):
 *   - apiKey: the per-slot key when present; otherwise CLEARED for an OpenAI
 *     tier or a custom-`baseUrl` shim (so a global Anthropic credential can't
 *     leak onto it — see the #548 invariant in the module doc). An Anthropic
 *     cloud tier with no per-slot key keeps the resolved credential.
 *   - baseUrl: routed to `config.baseUrl` (Anthropic) or `config.openaiBaseUrl`
 *     (OpenAI) per the resolved provider.
 *     A `chatgpt-oauth` tier without one goes to ChatGPT itself: its login must
 *     not follow a global `AFK_OPENAI_BASE_URL` to a gateway.
 *
 * @param config   Session config to mutate (`model` is the input alias/id).
 * @param bindings Optional explicit bindings (tests); defaults to the installed
 *                 process-global table.
 * @param actual   The provider the session really runs on, when known. Without
 *                 it `--provider` is invisible here and `AFK_PROVIDER` decides.
 */
export function applySlotCredentials(config: SlotCredentialTarget, bindings?: ModelSlots, actual?: ProviderId): void {
  const table = bindings ?? getSlotBindings();
  // Contract: use resolveBinding (not slotForInput) so a raw id equal to a
  // slot's configured `id` (e.g. "qwen-3.8-27b") is treated as that slot and
  // receives its baseUrl/apiKey.  slotForInput only matches tier names and custom
  // names, silently returning undefined for raw-id inputs — this PR fixed
  // provider routing via resolveBinding but the credential path was still using
  // the old lookup, causing applySlotCredentials to return early and never apply
  // the slot's credentials for raw-id model inputs.
  const binding = resolveBinding(config.model, table);
  // A binding is a "configured slot" when it is the same object as one of the
  // table's slot entries (resolveBinding returns bindings[s] by reference for
  // both name-matched and raw-id-matched slots; bare passthroughs are new
  // objects — { id: config.model } — and will not match).
  const isConfiguredSlot = SLOT_NAMES.some(s => table[s] === binding);
  if (!isConfiguredSlot) {
    // Not a configured slot (raw id / `auto` that does not match any slot's
    // id): no per-slot force.  Clear any inherited forced-OAuth so a raw id
    // switched to from a chatgpt-oauth / xai-oauth startup slot doesn't keep
    // forcing those tokens — `resolveInner` spreads a shared baseConfig for
    // every /model target (#548).
    config.forceChatgptOAuth = false;
    config.forceXaiOAuth = false;
    config.forceXaiApiKey = false;
    config.xaiBaseUrl = undefined;
    config.endpointConcurrency = undefined;
    return;
  }

  const named = providerForModel(config.model, bindings ? { slots: bindings } : undefined);
  // Contract: `route` follows the slot, never `actual`. The global key in
  // `config.apiKey` was resolved for `named`, so the clear below must fire for
  // that vendor even when the session runs on another one (`--provider`).
  const route = explicitSlotRoute(binding.provider) ?? named;
  const wire = actual ?? named;

  // A slot bound `provider: 'chatgpt-oauth'` selects the ChatGPT-subscription
  // token for THIS tier ahead of OPENAI_API_KEY / an explicit key — see
  // resolveOpenAIAuth(..., forceChatgptOAuth).
  // Written unconditionally (set AND clear): `resolveInner` spreads a shared
  // baseConfig for every /model target, so a stale `forceChatgptOAuth: true`
  // from the startup slot must be cleared when switching to a non-chatgpt slot,
  // else resolveOpenAIAuth keeps forcing the ChatGPT token and ignores the
  // tier/env key. The apiKey is still cleared below (route === 'openai-compatible').
  config.forceChatgptOAuth = binding.provider === 'chatgpt-oauth';
  // SuperGrok OAuth vs metered API-key force — mutual exclusive per slot.
  config.forceXaiOAuth = binding.provider === 'xai-oauth';
  config.forceXaiApiKey = binding.provider === 'xai' || (route === 'xai' && xaiSlotNeedsKeyMode(binding));

  // Contract (#555 nit): a `provider: 'chatgpt-oauth'` slot that also carries an
  // explicit `apiKey` will have `config.apiKey` set below, but `resolveOpenAIAuth`
  // Tier 0 short-circuits on `forceChatgptOAuth` before it ever reaches the
  // explicit-key tier — so the key is effectively ignored and OAuth wins.
  // Behavior is intentional and safe (the slot declared OAuth). A config-load
  // warning when both are present is the right UX fix, but this module has no
  // warning channel today. The redundant assignment is left in place so the
  // clear-branch below does not need a `chatgpt-oauth` carve-out.
  // Contract: an AFK_PROVIDER pin can run this slot on another provider than the
  // one its key was issued for; that provider then resolves its own key.
  if (binding.apiKey !== undefined) {
    config.apiKey = slotKeyIsForeign(config.model, bindings, wire) ? undefined : binding.apiKey;
  } else if (
    route === 'openai-compatible' ||
    route === 'xai' ||
    binding.baseUrl !== undefined
  ) {
    // Authoritative clear: a slot with no per-slot key must not inherit a
    // credential loaded for the default/global model (the #548 gate runs before
    // bindings are installed). Cleared → the provider uses its own env source,
    // unless the slot names an endpoint that source does not belong to. Under a
    // conflicting AFK_PROVIDER pin the slot's endpoint is not used, so neither
    // is its placeholder.
    config.apiKey = sameCredentialFamily(wire, route) ? slotEndpointPlaceholderKey(binding, route) : undefined;
    // An `AFK_PROVIDER=xai-oauth` pin ignores this slot's endpoint and uses the login.
    if (route === 'xai-oauth') config.apiKey = undefined;
  }
  // else: Anthropic cloud tier, no per-slot key — keep the resolved credential.

  if (binding.baseUrl !== undefined) {
    if (route === 'xai') {
      // xAI slot baseUrl only — never via openaiBaseUrl (global AFK_OPENAI_BASE_URL).
      config.xaiBaseUrl = binding.baseUrl;
    } else if (route === 'openai-compatible') {
      config.openaiBaseUrl = binding.baseUrl;
    } else {
      config.baseUrl = binding.baseUrl;
    }
  } else if (binding.provider === 'chatgpt-oauth') {
    config.openaiBaseUrl = CHATGPT_BACKEND_BASE_URL;
  } else if (route === 'xai') {
    // Clear stale slot override when switching to an xAI tier without baseUrl.
    config.xaiBaseUrl = undefined;
  }

  // Per-slot concurrency cap (#3886): propagate maxConcurrency from the binding
  // so the provider request boundary can enforce it via the endpoint semaphore.
  // Cleared when the binding carries no cap so a stale value from a previous
  // slot does not leak onto a new slot after a /model switch.
  config.endpointConcurrency = binding.maxConcurrency;
}

/** The endpoint an OpenAI-routed `model` uses, given the session's global one. */
export function openaiEndpointFor(model: string, globalBaseUrl: string | undefined): string | undefined {
  const target: SlotCredentialTarget = { model, ...(globalBaseUrl ? { openaiBaseUrl: globalBaseUrl } : {}) };
  applySlotCredentials(target);
  return target.openaiBaseUrl;
}
