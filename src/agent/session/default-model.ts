/**
 * The ONE resolver for the operator's default session model.
 *
 * Contract: precedence is `AFK_MODEL` > `CLAUDE_MODEL` > project
 * `afk.config.json` > user `afk.config.json` (> legacy `~/.afk.config.json`) >
 * `'large'`. It mirrors `loadConfig()`'s `model` resolution
 * (cli/config/env-tier.ts + json-tier.ts) so every surface agrees: before this
 * module, REPL/`afk chat`/status read env only (`getModel()`) while Telegram,
 * the daemon and whatif honoured the JSON `model` key: one key, two meanings.
 *
 * Invariants:
 *   - Side-effect free: no dotenv load, no slot-binding install, no warnings,
 *     no cache. It runs at Commander option-definition time and from the agent
 *     layer, so it must never do what `loadConfig()` does.
 *   - Env binds with `??` like the loader: a SET-but-empty `AFK_MODEL` stops
 *     the alias walk (CLAUDE_MODEL is not consulted) and, being falsy, does not
 *     override config, so the JSON tiers decide.
 *   - JSON selection is FILE-level like `loadJsonConfig()`: the first tier whose
 *     file parses wins the whole file; a `model` it omits is the default, not a
 *     lower tier's value. Known Claude aliases are lowercased as the loader does.
 *   - Known gap: the loader also skips a file rejected by a throwing validator
 *     (an unsafe `interactive.worktreeBase` / branch prefix); this resolver does
 *     not replicate those validators, which live in the CLI layer.
 *
 * @module agent/session/default-model
 */

import { env } from '../../config/env.js';
import { TIER_LABELS, type JsonConfigTier } from '../../config/json-tier-paths.js';
import { firstLoadedTier, readJsonTiers } from '../../config/json-tier-read.js';
import { isValidModel } from './model-resolution.js';
import type { AgentModelInput } from '../types.js';

/**
 * The model used when no env var or config file names one: the `large` tier,
 * which is Claude Opus on an unconfigured install. It is the rebindable TIER,
 * not the fixed `'opus'` alias, so rebinding `models.large` moves the default
 * session model with it. Default subagents stay on `medium` (see
 * `getDefaultSubagentModel`), so forks do not inherit the pricier default. The
 * exception is a `large` rebound to a non-Claude model: such parents pass their
 * own model to forks unless `models.subagent` or `AFK_DEFAULT_SUBAGENT_MODEL` is set.
 */
export const DEFAULT_MODEL_FALLBACK = 'large';

/** Where the effective default model came from. */
export type DefaultModelSource =
  | { readonly kind: 'env'; readonly via: 'AFK_MODEL' | 'CLAUDE_MODEL' }
  | { readonly kind: JsonConfigTier; readonly path: string }
  | { readonly kind: 'default' };

export interface ResolvedDefaultModel {
  readonly value: AgentModelInput;
  readonly source: DefaultModelSource;
  /** JSON model the env var outranks, when one exists (the shadow case). */
  readonly shadowedJson?: { readonly value: string; readonly tier: JsonConfigTier; readonly path: string };
}

/**
 * The JSON-tier model, applying the loader's file-level selection: the first
 * tier that parses to an object supplies the whole config. Malformed files fall
 * through silently (the loader warns; this runs where a warning would corrupt
 * output).
 */
function resolveJsonModel(): { value: string; tier: JsonConfigTier; path: string } | undefined {
  const first = firstLoadedTier(readJsonTiers());
  if (first === undefined) return undefined;
  const raw = first.value['model'];
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const lowered = raw.toLowerCase();
  return { value: isValidModel(lowered) ? lowered : raw, tier: first.tier, path: first.path };
}

/** Resolve the effective default model and the tier that supplied it. */
export function resolveDefaultModel(): ResolvedDefaultModel {
  const afk = env.AFK_MODEL;
  const via = afk !== undefined ? 'AFK_MODEL' : 'CLAUDE_MODEL';
  const envRaw = afk ?? env.CLAUDE_MODEL;
  const json = resolveJsonModel();
  if (envRaw !== undefined && envRaw.length > 0) {
    return {
      value: envRaw,
      source: { kind: 'env', via },
      ...(json ? { shadowedJson: json } : {}),
    };
  }
  if (json) return { value: json.value, source: { kind: json.tier, path: json.path } };
  return { value: DEFAULT_MODEL_FALLBACK, source: { kind: 'default' } };
}

/** Human label for a source, e.g. `env AFK_MODEL`, `user afk.config.json`, `default`. */
export function describeDefaultModelSource(source: DefaultModelSource): string {
  if (source.kind === 'env') return `env ${source.via}`;
  if (source.kind === 'default') return 'default';
  return TIER_LABELS[source.kind];
}
