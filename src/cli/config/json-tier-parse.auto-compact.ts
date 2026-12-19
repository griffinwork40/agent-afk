/**
 * Parse the `autoCompact` key from an afk.config.json file.
 *
 * Accepts the bare-boolean shorthand (`"autoCompact": false`) and the object
 * form (`{ "enabled": true, "threshold": 0.6 }`). Invalid members are dropped
 * silently so a typo never crashes the loader; the resolver then falls back to
 * the default (cli/config/auto-compact.ts).
 *
 * @module cli/config/json-tier-parse.auto-compact
 */
import type { AutoCompactSettings, ConfigFileSchema } from './types.js';

/** True when `n` is a usable compaction threshold: finite, exclusive (0, 1). */
export function isValidAutoCompactThreshold(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1;
}

/**
 * Normalize the raw `autoCompact` value. Returns `undefined` when absent or
 * when nothing valid remains.
 */
export function parseAutoCompactBlock(raw: ConfigFileSchema['autoCompact']): AutoCompactSettings | undefined {
  if (typeof raw === 'boolean') return { enabled: raw };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: AutoCompactSettings = {};
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  if (isValidAutoCompactThreshold(raw.threshold)) out.threshold = raw.threshold;
  return Object.keys(out).length > 0 ? out : undefined;
}
