/**
 * Model-slot rows for the shared config status view-model (config-status.ts).
 *
 * Contract: effective slot values come from the runtime's OWN resolver,
 * `computeSlotBindings(loadJsonConfig().modelsPartial)` — the identical call
 * `loadConfig()` makes before installing the process-global bindings — so the
 * table can never disagree with what a session routes to. Only the SOURCE
 * attribution is computed here, and it follows the same order the resolver
 * applies: `AFK_MODEL_<TIER>` env > the loaded afk.config.json `models.<tier>`
 * > the built-in default (or unconfigured when the default id is empty).
 *
 * Security: a slot's API key is reported as a boolean only, and its base URL is
 * reduced to `scheme://host[:port]` (userinfo, path, query and fragment are
 * dropped) because operators embed credentials in endpoint URLs.
 *
 * @module cli/config/config-status.slots
 */

import { getEnvVarValue } from '../../config/env.js';
import { providerForModel, type BundledProviderName } from '../../agent/providers/index.js';
import {
  SLOT_NAMES,
  computeSlotBindings,
  type ModelSlots,
  type SlotName,
} from '../../agent/session/model-slots.js';
import { loadJsonConfig } from './json-tier.js';
import { jsonConfigTierPaths, TIER_LABELS } from './json-tier-paths.js';

/** One row of the model-slot table. Serializable; never carries secrets. */
export interface SlotStatus {
  readonly slot: SlotName;
  /** False when the slot has no model id (e.g. `local` out of the box). */
  readonly configured: boolean;
  /** Effective model id, or null when unconfigured. */
  readonly model: string | null;
  /** Provider the slot routes to, or null when unconfigured. */
  readonly provider: BundledProviderName | null;
  /** Redacted endpoint (`scheme://host[:port]` or `custom`), null when unset. */
  readonly baseUrl: string | null;
  /** Whether a per-slot API key is set (env or file). Never the value. */
  readonly apiKeySet: boolean;
  /** e.g. `env AFK_MODEL_LOCAL`, `user afk.config.json`, `default`, `unconfigured`. */
  readonly source: string;
}

/**
 * Reduce a base URL to a display-safe form. Parseable URLs keep only
 * `scheme://host[:port]`; anything else collapses to `custom` so an opaque
 * string carrying a credential is never echoed.
 */
export function redactBaseUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (!u.host) return 'custom';
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'custom';
  }
}

/** The env var that sets this slot's id, when it is set to a non-blank value. */
function envIdVar(slot: SlotName): string | undefined {
  const name = `AFK_MODEL_${slot.toUpperCase()}`;
  const raw = getEnvVarValue(name);
  return raw !== undefined && raw.trim().length > 0 ? name : undefined;
}

/** Label for the afk.config.json file the loader actually read. */
function jsonSourceLabel(sourcePath: string | undefined): string {
  const tier = jsonConfigTierPaths().find((t) => t.path === sourcePath)?.tier;
  return tier ? TIER_LABELS[tier] : 'afk.config.json';
}

/** Resolve every slot (canonical `SLOT_NAMES` order) to a display row. */
export function resolveSlotStatuses(): SlotStatus[] {
  const { modelsPartial, sourcePath } = loadJsonConfig();
  const bindings: ModelSlots = computeSlotBindings(modelsPartial);
  return SLOT_NAMES.map((slot) => {
    const b = bindings[slot];
    const id = b.id.trim();
    const configured = id.length > 0;
    const envVar = envIdVar(slot);
    const fromFile = (modelsPartial[slot]?.id.trim() ?? '').length > 0;
    const source = envVar !== undefined
      ? `env ${envVar}`
      : fromFile
        ? jsonSourceLabel(sourcePath)
        : configured ? 'default' : 'unconfigured';
    return {
      slot,
      configured,
      model: configured ? id : null,
      provider: configured ? providerForModel(slot, { slots: bindings }) : null,
      baseUrl: b.baseUrl ? redactBaseUrl(b.baseUrl) : null,
      apiKeySet: typeof b.apiKey === 'string' && b.apiKey.length > 0,
      source,
    };
  });
}
