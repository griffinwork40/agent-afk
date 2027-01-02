/**
 * Which models a browser-started session may run, and where they go.
 *
 * Contract: fail closed. Without `models.fallback` a web session talks to ONE
 * provider instance (Anthropic Messages) built for its launch model, so a model
 * that needs another provider, endpoint or key is refused before any credential
 * is resolved or any request is built. With a fallback configured (and no
 * pinned provider) the session runs on the ProviderRouter, which builds the
 * right provider with that provider's own key for every model.
 */
import { env } from '../config/env.js';
import { localBaseUrl, openaiBaseUrl } from '../cli/session-endpoint.js';
import { isProviderPinned } from '../cli/provider-fallback-factory.js';
import { providerForModel } from '../agent/providers/index.js';
import { isCustomOpenAIEndpoint } from '../agent/providers/openai-compatible/query/fast-tier-session.js';
import { isCatalogModelPriorityEligible } from '../agent/providers/openai-compatible/models-catalog.js';
import type { FastModeContext } from '../agent/fast-mode.js';
import { resolveModelId } from '../agent/session/model-resolution.js';
import { getConfiguredFallbackModel } from '../agent/session/fallback-model.js';
import { resolveBinding, unconfiguredSlotError } from '../agent/session/model-slots.js';
import { isValidModelArg } from '../agent/session/model-validate.js';
import { applySlotCredentials, type SlotCredentialTarget } from '../agent/session/slot-credentials.js';
import { slotKeyIsForeign } from '../agent/session/slot-key-owner.js';
import type { AgentSession } from '../agent/session/agent-session.js';
import { HttpError } from './http-error.js';

/**
 * True when sessions created now run on the ProviderRouter. Read once per
 * session: a config change must not move a live session to the other path.
 */
export function webSessionsAreRouted(): boolean {
  return !isProviderPinned(undefined) && getConfiguredFallbackModel() !== undefined;
}

/**
 * Why a browser chat cannot run `model`, in words for the user; undefined when
 * it can. `launchModel` is the operator's own choice, so an id this check does
 * not recognise is trusted there (a proxy may serve it), never from a browser.
 */
export function webModelRefusal(model: string, routed: boolean, launchModel?: string): string | undefined {
  const name = model.slice(0, 80);
  if (name.trim() === '') return 'Unknown model: (empty).';
  const unconfigured = unconfiguredSlotError(model);
  if (unconfigured !== undefined) return unconfigured;
  if (!routed && (providerForModel(model) !== 'anthropic' || slotKeyIsForeign(model, { baseUrl: localBaseUrl(), openaiBaseUrl: openaiBaseUrl() }))) {
    const pinned = env.AFK_PROVIDER?.trim();
    // Under a non-Anthropic pin every model is refused, so picking another one is no help.
    const advice = pinned && providerForModel('sonnet') !== 'anthropic'
      ? 'Unset AFK_PROVIDER and restart to use browser chats.'
      : 'Pick a Claude model here, or use this one from the terminal.';
    return `${name} cannot run in a browser chat: it needs a provider other than Anthropic${pinned ? ` (AFK_PROVIDER=${pinned})` : ''}. ${advice}`;
  }
  const hasEndpoint = localBaseUrl() !== undefined || resolveBinding(model).baseUrl !== undefined;
  if (hasEndpoint) return undefined;
  if (/^local[-_]/i.test(resolveBinding(model).id.trim())) {
    return `${name} needs a local server: set AFK_LOCAL_BASE_URL and restart afk web.`;
  }
  return isValidModelArg(model) || model === launchModel ? undefined : `Unknown model: ${name}.`;
}

/** Throw the refusal as a 422 the create and resume routes pass through. */
export function assertWebModel(model: string, routed: boolean, launchModel?: string): void {
  const refusal = webModelRefusal(model, routed, launchModel);
  if (refusal !== undefined) throw new HttpError(422, { error: 'model_not_supported', message: refusal });
}

/** The endpoint and key a direct session on `model` uses. In memory only: holds the key. */
function endpointOf(model: string, baseUrl: string | undefined): { baseUrl: string | undefined; apiKey: string | undefined } {
  const target: SlotCredentialTarget = { model, ...(baseUrl !== undefined ? { baseUrl } : {}) };
  applySlotCredentials(target);
  return { baseUrl: target.baseUrl, apiKey: target.apiKey };
}

/**
 * What `/fast` needs to know about a session on `model`. Computed from the
 * current model each time: in a routed session `/model` can change the provider
 * and the endpoint, and the request itself decides from those (mirrors the
 * REPL's `getFastModeContext`).
 */
export function webFastModeContext(model: string): FastModeContext {
  const providerFamily = providerForModel(model);
  const resolvedModelId = resolveModelId(model) ?? model;
  const isOpenAI = providerFamily === 'openai-compatible';
  const modelEligible = isOpenAI ? isCatalogModelPriorityEligible(resolvedModelId) : undefined;
  return {
    resolvedModelId,
    providerFamily,
    hasCustomEndpoint: isOpenAI
      ? isCustomOpenAIEndpoint(resolveBinding(model).baseUrl ?? openaiBaseUrl())
      : endpointOf(model, localBaseUrl()).baseUrl !== undefined,
    executionPath: 'top-level',
    ...(modelEligible !== undefined ? { modelEligible } : {}),
  };
}

/** Per session, the automatic-fallback notice that an explicit switch has since replaced. */
const replacedFallback = new WeakMap<object, unknown>();

/** The model the next request goes to. An automatic fallback does not update `chosen`. */
export function servingModel(session: Pick<AgentSession, 'getSessionMetadata'>, chosen: string): string {
  const { model, modelFallback } = session.getSessionMetadata();
  if (modelFallback === undefined || replacedFallback.get(session) === modelFallback) return chosen;
  return resolveModelId(modelFallback.to) === model ? modelFallback.to : chosen;
}

/**
 * Refuse a `/model` switch the session's provider cannot honour.
 *
 * Invariant: a direct session's endpoint and key are fixed when it is built;
 * the provider's own `setModel` only changes the model id. Forwarding a switch
 * to a tier on another endpoint would send that tier's prompts to the old one.
 * The router rebuilds its provider per model, so routed sessions only need the
 * model check. Throws before the provider or session metadata changes.
 */
export function guardModelSwitch(
  session: Pick<AgentSession, 'setModel' | 'getSessionMetadata'>,
  startModel: string,
  routed: boolean,
  launchModel?: string,
): void {
  const baseUrl = localBaseUrl();
  const start = endpointOf(startModel, baseUrl);
  const setModel = session.setModel;
  session.setModel = async (model) => {
    if (model !== undefined) {
      const refusal = webModelRefusal(String(model), routed, launchModel);
      if (refusal !== undefined) throw new Error(refusal);
      const next = endpointOf(String(model), baseUrl);
      if (!routed && (next.baseUrl !== start.baseUrl || next.apiKey !== start.apiKey)) {
        throw new Error(`${String(model).slice(0, 80)} uses a different endpoint or key from this chat. Start a new chat on it instead.`);
      }
    }
    await setModel.call(session, model);
    replacedFallback.set(session, session.getSessionMetadata().modelFallback);
  };
}
