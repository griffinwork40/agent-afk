// Single side-effect-free primitive for reading every afk.config.json tier.
//
// Invariant: this module does NO work beyond disk I/O for the tier list that
// `jsonConfigTierPaths()` owns. It never warns, never caches, never touches
// dotenv, and never binds model slots. Consumers own all fold semantics —
// "first wins", "union across tiers", "warn on malformed", "throw on malformed"
// — which they now express as an explicit fold over the shared reads instead
// of copy-pasting existsSync / readFileSync / JSON.parse.
//
// @module config/json-tier-read

import { existsSync, readFileSync } from 'fs';
import { jsonConfigTierPaths, TIER_LABELS } from './json-tier-paths.js';
import type { JsonConfigTier } from './json-tier-paths.js';

// ── Public types ─────────────────────────────────────────────────────────────

/**
 * One config file's read result, discriminated on `status`:
 *   - 'absent'     file does not exist (not an error; skip it)
 *   - 'ok'         file parsed to a plain object; `value` is that object
 *   - 'malformed'  file exists but could not be parsed; `error` is the thrown value
 *   - 'not-object' file parsed, but the top-level value is not a plain object;
 *                  `value` is the parsed value, for consumers that must keep
 *                  pre-existing handling of e.g. `[]` or `null`
 */
export type JsonFileRead =
  | { status: 'absent' }
  | { status: 'ok'; value: Record<string, unknown> }
  | { status: 'malformed'; error: unknown }
  | { status: 'not-object'; value: unknown };

/** One tier's read result: the tier identity plus its {@link JsonFileRead}. */
export type JsonTierRead = { tier: JsonConfigTier; label: string; path: string } & JsonFileRead;

// ── Implementation ────────────────────────────────────────────────────────────

/**
 * Read one config file. Pure: existsSync / readFileSync / JSON.parse only.
 * Exposed for consumers that address a single known tier file (and is the
 * building block of {@link readJsonTiers}).
 */
export function readJsonFile(path: string): JsonFileRead {
  if (!existsSync(path)) return { status: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    return { status: 'malformed', error };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'not-object', value: parsed };
  }
  return { status: 'ok', value: parsed as Record<string, unknown> };
}

/**
 * Read every afk.config.json tier from disk, in descending precedence order
 * (project → user → legacy), and return a discriminated result for each one.
 *
 * Pure and not memoized: `jsonConfigTierPaths()` follows `$AFK_HOME` and
 * `process.cwd()`, so call once per operation and keep the result if a single
 * pass needs a stable view. Consumers decide how to treat each status.
 */
export function readJsonTiers(): JsonTierRead[] {
  return jsonConfigTierPaths().map(({ tier, path }) => ({
    tier,
    label: TIER_LABELS[tier],
    path,
    ...readJsonFile(path),
  }));
}

/**
 * Return the first tier whose status is 'ok', or undefined when no tier
 * loaded. Implements the file-level "first wins" rule used by `loadJsonConfig`
 * and `resolveConfigProvenance`.
 *
 * Silently falls through 'absent', 'malformed' and 'not-object' tiers. Callers
 * that must warn about a bad file inspect `reads` themselves; this helper only
 * answers "which file supplies the config".
 */
export function firstLoadedTier(
  reads: readonly JsonTierRead[],
): (JsonTierRead & { status: 'ok' }) | undefined {
  return reads.find((r): r is JsonTierRead & { status: 'ok' } => r.status === 'ok');
}
