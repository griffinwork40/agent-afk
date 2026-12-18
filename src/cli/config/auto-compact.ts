/**
 * Contract: the single resolver for a TOP-LEVEL session's
 * `AgentConfig.autoCompact` value.
 *
 * Every user-facing surface that builds a top-level session (REPL, `afk chat`,
 * Telegram, daemon, web, ACP) calls this instead of hard-coding a threshold.
 * The provider-level meaning of `autoCompact: undefined` stays "off"; the
 * default-on behaviour lives here, at the surface layer, so subagent forks
 * (which build their config from caller options) remain off.
 *
 * Precedence: env (`AFK_AUTO_COMPACT`, `AFK_AUTO_COMPACT_THRESHOLD`) >
 * afk.config.json `autoCompact` > default (enabled at 0.45). Invalid values at
 * any tier are ignored, never thrown.
 *
 * Reads the memoized JSON tier directly (side-effect-free, like
 * `resolveAutoResumeOnUsageLimit`) rather than `loadConfig`, which installs
 * process-global model-slot bindings.
 *
 * @module cli/config/auto-compact
 */
import { env } from '../../config/env.js';
import { isExplicitlyDisabled, isExplicitlyEnabled } from '../../config/env-helpers.js';
import type { AgentConfig } from '../../agent/types.js';
import { loadJsonConfig } from './json-tier.js';
import { isValidAutoCompactThreshold } from './json-tier-parse.auto-compact.js';
import type { AutoCompactSettings } from './types.js';

/**
 * Default top-level auto-compaction trigger: 45% of the compaction budget left
 * after the session's fixed footprint (system prompt + tools), see
 * `autoCompactTriggerTokens` (#5890).
 */
export const DEFAULT_TOP_LEVEL_AUTO_COMPACT_THRESHOLD = 0.45;

/** Raw env inputs, injectable for tests. */
export interface AutoCompactEnvInputs {
  AFK_AUTO_COMPACT?: string | undefined;
  AFK_AUTO_COMPACT_THRESHOLD?: string | undefined;
}

function envEnabled(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  if (isExplicitlyDisabled(raw)) return false;
  if (isExplicitlyEnabled(raw)) return true;
  return undefined;
}

function envThreshold(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return isValidAutoCompactThreshold(n) ? n : undefined;
}

/**
 * Resolve the top-level `autoCompact` value: `false` when disabled, else
 * `{ threshold }`. Never returns `undefined` or `true`.
 *
 * @param fileConfig the afk.config.json `autoCompact` block (defaults to the
 *   memoized JSON tier).
 * @param envInputs raw env values (defaults to the env registry).
 */
export function resolveTopLevelAutoCompact(
  fileConfig: AutoCompactSettings | undefined = loadJsonConfig().config.autoCompact,
  envInputs: AutoCompactEnvInputs = {
    AFK_AUTO_COMPACT: env.AFK_AUTO_COMPACT,
    AFK_AUTO_COMPACT_THRESHOLD: env.AFK_AUTO_COMPACT_THRESHOLD,
  },
): Exclude<AgentConfig['autoCompact'], undefined | true> {
  const enabled = envEnabled(envInputs.AFK_AUTO_COMPACT) ?? fileConfig?.enabled ?? true;
  if (!enabled) return false;
  const fileThreshold = isValidAutoCompactThreshold(fileConfig?.threshold) ? fileConfig.threshold : undefined;
  const threshold = envThreshold(envInputs.AFK_AUTO_COMPACT_THRESHOLD)
    ?? fileThreshold
    ?? DEFAULT_TOP_LEVEL_AUTO_COMPACT_THRESHOLD;
  return { threshold };
}

/**
 * Apply the top-level default to a caller-built config: an explicit
 * `autoCompact` (including `false`) wins; only `undefined` is filled in.
 */
export function topLevelAutoCompactFor(
  explicit: AgentConfig['autoCompact'],
): NonNullable<AgentConfig['autoCompact']> {
  return explicit ?? resolveTopLevelAutoCompact();
}
