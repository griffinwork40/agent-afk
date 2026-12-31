/**
 * Contract: the ONE routing decision for a side call (ghost text, narration).
 * Side calls carry unscrubbed session excerpts, so model id, route, endpoint
 * and credential are decided together here and never looked up again.
 *   1. The session's own model routes as the session does: `--provider`, then
 *      `AFK_PROVIDER`, then the slot's provider, then the model id. A model
 *      from `AFK_SUGGEST_MODEL` / `AFK_COMPACT_MODEL` that names a provider
 *      goes to that provider; one that names none stays with the session.
 *   2. A slot's endpoint and key apply only when they belong to that route.
 *   3. A slot endpoint gets the slot key or a placeholder, never an ambient
 *      credential. Any other endpoint gets only its own route's credential.
 *   4. A ChatGPT login goes only to the ChatGPT backend.
 * When no safe call exists this throws, and callers make no call. That
 * includes setups where the main session itself would send a login elsewhere.
 *
 * @module cli/input/suggest-target
 */

import { normalizeProviderId, providerForModel, type ProviderId } from '../../agent/providers/index.js';
import { resolveOpenAIAuth } from '../../agent/providers/openai-compatible/auth.js';
import { resolveWireMode } from '../../agent/providers/openai-compatible/responses-config.js';
import type { OneShotTarget } from '../../agent/providers/shared/one-shot-router.js';
import { resolveBinding, unconfiguredSlotError, type ModelSlotBinding } from '../../agent/session/model-slots.js';
import { env } from '../../config/env.js';
import type { SuggestContext } from './suggest-types.js';

/** The session facts that decide where a side call may go. */
export type SideCallSession = Pick<SuggestContext, 'model' | 'baseUrl' | 'provider'>;

/** A fully decided side call. */
export interface SideCallTarget extends OneShotTarget {
  /** The slot's `maxConcurrency`: side calls count against the endpoint's cap. */
  maxConcurrency?: number;
}

interface Route {
  route: ProviderId;
  slot: ModelSlotBinding;
  /** The slot's endpoint and key belong to `route`. */
  slotApplies: boolean;
  /** Custom endpoint, or undefined for the provider's own cloud. */
  endpoint: string | undefined;
}

const PLACEHOLDER_KEY = 'local';

const namesClaude = (id: string): boolean => /^claude[-_]/i.test(id);
const family = (id: ProviderId): ProviderId => (id === 'xai-oauth' ? 'xai' : id);
const openaiBase = (session: SideCallSession): string => session.baseUrl || env.AFK_OPENAI_BASE_URL || '';

/**
 * The provider that `model`'s slot or id names, ignoring every pin, or
 * undefined when only a fallback would pick one: `providerForModel` resolves
 * an unrecognized id differently with and without an OpenAI base URL.
 */
function namedProvider(model: string): ProviderId | undefined {
  const bare = providerForModel(model, { explicit: '', openaiBaseUrl: '' });
  return bare === providerForModel(model, { explicit: '', openaiBaseUrl: 'set' }) ? bare : undefined;
}

function routeFor(model: string, session: SideCallSession, isSessionModel: boolean): Route {
  const slot = resolveBinding(model);
  const named = namedProvider(model);
  const openaiBaseUrl = openaiBase(session);
  let route = !isSessionModel && named !== undefined
    ? named
    : providerForModel(model, { explicit: session.provider, openaiBaseUrl });
  // AFK_COMPACT_MODEL is no request to leave a pinned provider: AFK_PROVIDER
  // holds it, as it holds compaction, unless the slot names its provider.
  if (!isSessionModel && !env.AFK_SUGGEST_MODEL && !slot.provider && normalizeProviderId(env.AFK_PROVIDER) === 'anthropic') {
    route = 'anthropic';
  }

  // As in `applySlotCredentials`: a slot with an endpoint but no provider
  // follows AFK_PROVIDER, which `--provider` can still override.
  const slotRoute = isSessionModel && slot.baseUrl && !slot.provider
    ? providerForModel(model, { openaiBaseUrl })
    : named ?? route;
  const slotApplies = family(slotRoute) === family(route);

  let endpoint = slotApplies ? slot.baseUrl : undefined;
  if (endpoint === undefined && route === 'openai-compatible') endpoint = openaiBaseUrl || undefined;
  // Naming a Claude model in a side-call setting asks for api.anthropic.com.
  const asksForClaude = !isSessionModel && namesClaude(slot.id);
  if (endpoint === undefined && route === 'anthropic' && !asksForClaude) endpoint = env.AFK_LOCAL_BASE_URL || undefined;
  return { route, slot, slotApplies, endpoint };
}

/**
 * Pick the side-call model: `AFK_SUGGEST_MODEL`; else, for a session on
 * api.anthropic.com, `AFK_COMPACT_MODEL ?? 'haiku'`; else the session model.
 * `AFK_COMPACT_MODEL` is ignored on a custom endpoint: it opts compaction, not
 * every turn's side calls, into another model.
 */
export function pickModel(session: SideCallSession): string {
  if (env.AFK_SUGGEST_MODEL) return env.AFK_SUGGEST_MODEL;
  const { route, endpoint } = routeFor(session.model, session, true);
  return route === 'anthropic' && endpoint === undefined ? env.AFK_COMPACT_MODEL ?? 'haiku' : session.model;
}

/**
 * Decide the side call for `model` (from {@link pickModel}). `anthropicKey`
 * supplies the ambient Anthropic credential; it is asked only when the call
 * goes to api.anthropic.com. Throws when no safe call exists.
 */
export function resolveSideCall(
  model: string,
  session: SideCallSession,
  anthropicKey: () => string | undefined,
  // A setting that repeats the session's model follows the session, except
  // that naming a Claude model always asks for Anthropic.
  isSessionModel = model === session.model && !(env.AFK_SUGGEST_MODEL && namesClaude(resolveBinding(model).id)),
): SideCallTarget {
  const slotError = unconfiguredSlotError(model);
  if (slotError) throw new Error(slotError);
  // An id nobody recognizes would fall back to api.anthropic.com. Keep it on
  // the session's endpoint instead.
  if (!isSessionModel && namedProvider(model) === undefined && !openaiBase(session) && !env.AFK_LOCAL_BASE_URL) {
    return { ...resolveSideCall(session.model, session, anthropicKey, true), model: resolveBinding(model).id };
  }
  // The CLI builds an Anthropic provider for this deprecated flag but gives it
  // the OpenAI key, so there is no session endpoint to follow.
  if (isSessionModel && session.provider === 'openai-codex') throw new Error('no side calls with --provider openai-codex');

  const { route, slot, slotApplies, endpoint } = routeFor(model, session, isSessionModel);
  const target = (provider: ProviderId, binding: OneShotTarget['binding']): SideCallTarget =>
    ({ model: slot.id, provider, binding });

  if (slotApplies && slot.baseUrl) {
    // `xai`, not `xai-oauth`: an OAuth route would send the login here.
    const provider = family(route);
    return {
      ...target(provider, { baseUrl: slot.baseUrl, apiKey: slot.apiKey ?? PLACEHOLDER_KEY, provider }),
      ...(slot.maxConcurrency !== undefined ? { maxConcurrency: slot.maxConcurrency } : {}),
    };
  }
  // A slot key is for the slot's endpoint, so it is dropped along with one.
  const slotKey = slotApplies && !slot.baseUrl ? slot.apiKey : undefined;

  if (route === 'anthropic') {
    if (endpoint !== undefined) {
      return target(route, { baseUrl: endpoint, apiKey: slotKey ?? (env.AFK_LOCAL_API_KEY || PLACEHOLDER_KEY) });
    }
    if (/^local[-_]/i.test(slot.id)) throw new Error(`side-call model '${slot.id}' requires AFK_LOCAL_BASE_URL`);
    const apiKey = slotKey ?? anthropicKey();
    if (!apiKey) throw new Error('no Anthropic credential for side calls');
    return target(route, { apiKey });
  }

  if (route === 'openai-compatible') {
    const forceLogin = slotApplies && slot.provider === 'chatgpt-oauth';
    const auth = resolveOpenAIAuth(slotKey, {}, forceLogin);
    if (auth.apiKey === null) throw new Error(`no OpenAI credential for side calls (${auth.source})`);
    if (auth.source !== 'chatgpt-oauth') {
      return target(route, { apiKey: auth.apiKey, ...(endpoint ? { baseUrl: endpoint } : {}) });
    }
    // The session would send the login to its custom endpoint; do not. A
    // setting that names a chatgpt-oauth slot asks for the ChatGPT backend.
    if (resolveWireMode(auth, false, endpoint).mode !== 'responses' && !(forceLogin && !isSessionModel)) {
      throw new Error('a ChatGPT login may not be sent to a custom endpoint');
    }
    return target(route, { provider: 'chatgpt-oauth' });
  }

  // xAI: the slot's mode, then the pinned one, else auto-detect. The endpoint
  // comes from AFK_XAI_* per mode, never from AFK_OPENAI_BASE_URL.
  const pinned = normalizeProviderId(session.provider ?? env.AFK_PROVIDER);
  const mode = [slotApplies ? slot.provider : undefined, pinned].find((p) => p === 'xai' || p === 'xai-oauth');
  return target(mode === 'xai-oauth' ? 'xai-oauth' : 'xai', {
    ...(slotKey !== undefined ? { apiKey: slotKey } : {}),
    ...(mode !== undefined ? { provider: mode } : {}),
  });
}
