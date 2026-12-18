/**
 * Display view of the effective default model for `afk config` and `/config`.
 *
 * Both surfaces used to re-derive the model from env alone (`?? 'sonnet'`), so
 * a model saved with `afk config set model opus` showed as `sonnet (default)`
 * even though the session ran opus. This view reads the shared resolver
 * (agent/session/default-model.ts) so the displayed value, its source label,
 * and the derived provider match what `getModel()` actually returns.
 *
 * @module cli/config/model-display
 */

import { providerForModel, type BundledProviderName } from '../../agent/providers/index.js';
import {
  describeDefaultModelSource,
  resolveDefaultModel,
} from '../../agent/session/default-model.js';
import { TIER_LABELS } from './json-tier-paths.js';

export interface EffectiveModelView {
  readonly model: string;
  /** e.g. `env AFK_MODEL`, `user afk.config.json`, `default`. */
  readonly sourceLabel: string;
  readonly provider: BundledProviderName;
  /** Set when an env var outranks a JSON `model` value. */
  readonly shadowNote?: string;
  /** JSON model value the env var outranks, if any. */
  readonly shadowedValue?: string;
}

/** Resolve the effective default model plus display metadata. */
export function effectiveModelView(): EffectiveModelView {
  const r = resolveDefaultModel();
  const model = String(r.value);
  const base = {
    model,
    sourceLabel: describeDefaultModelSource(r.source),
    provider: providerForModel(model),
  };
  if (r.source.kind !== 'env' || !r.shadowedJson) return base;
  const s = r.shadowedJson;
  return {
    ...base,
    shadowedValue: s.value,
    shadowNote:
      `${r.source.via} overrides "${s.value}" from ${TIER_LABELS[s.tier]} (${s.path}) — unset it to use the file value.`,
  };
}
