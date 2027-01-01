/**
 * Why a model cannot be selected on this machine, before any request is built.
 *
 * Contract: a `local-*` id names a model on the operator's own
 * Anthropic-compatible server. With no server configured the only other route
 * is api.anthropic.com, which would receive a prompt meant to stay local, so
 * the selection is refused. Extends `unconfiguredSlotError`, which cannot check
 * the route itself (`providers/index.ts` imports `model-slots.ts`).
 *
 * @module agent/session/unavailable-model
 */
import { env } from '../../config/env.js';
import { providerForModel, type ProviderRouteHints } from '../providers/index.js';
import { resolveBinding, unconfiguredSlotError } from './model-slots.js';

/**
 * A ready-to-print reason, or undefined when `model` can be used.
 *
 * @param baseUrl The session's Anthropic-compatible endpoint.
 */
export function unavailableModelReason(
  model: string | undefined,
  baseUrl: string | undefined = env.AFK_LOCAL_BASE_URL,
  hints?: ProviderRouteHints,
): string | undefined {
  if (model === undefined) return undefined;
  const unconfigured = unconfiguredSlotError(model);
  if (unconfigured !== undefined) return unconfigured;
  const binding = resolveBinding(model);
  if (!/^local[-_]/i.test(binding.id.trim()) || binding.baseUrl || baseUrl) return undefined;
  if (providerForModel(model, hints) !== 'anthropic') return undefined;
  return `Model '${model}' needs a local server. Set AFK_LOCAL_BASE_URL (for example http://127.0.0.1:8080) to your Anthropic-compatible server, then retry.`;
}
