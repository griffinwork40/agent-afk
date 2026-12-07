/**
 * Cron-string structural validator for config-key coercion.
 *
 * Extracted from settable-keys.ts to keep that file under the 350-code-line
 * ceiling. Validates that a raw string is a structurally valid 5-field cron
 * expression (or a named shortcut like @hourly) before it is persisted to
 * afk.config.json. Does NOT validate semantic ranges (e.g. month 0..12) —
 * that is the scheduler's concern; this gate catches malformed strings that
 * would silently break daemon scheduling with no error at write time.
 *
 * @module config/settable-keys.cron
 */

import type { ConfigCoerceResult } from './settable-keys.js';

/** Named shortcuts accepted by most cron implementations. */
const NAMED_SHORTCUTS = /^@(hourly|daily|weekly|monthly|yearly|annually|reboot)$/;

/**
 * Each field: digits, *, commas, hyphens, slashes — the structural subset
 * every cron implementation accepts. Rejects shell metacharacters, quotes,
 * and unicode that could surprise downstream parsers.
 */
const FIELD_PATTERN = /^[0-9*][0-9*,\-/]*$/;

/**
 * Validate + normalise a raw string as a cron expression for config storage.
 *
 * @param path  The dotted config key path (for error messages).
 * @param raw   The raw value from the CLI or agent tool.
 */
export function coerceCronValue(path: string, raw: unknown): ConfigCoerceResult {
  if (typeof raw !== 'string') return { ok: false, error: `${path} expects a cron string` };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, error: `${path} must not be empty` };

  if (NAMED_SHORTCUTS.test(trimmed)) {
    return { ok: true, value: trimmed };
  }

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return { ok: false, error: `${path} expects 5 cron fields (min hr dom mon dow), got ${fields.length}` };
  }
  for (const f of fields) {
    if (!FIELD_PATTERN.test(f)) {
      return { ok: false, error: `${path}: invalid cron field "${f}" — use digits, *, commas, hyphens, slashes` };
    }
  }
  // Normalise whitespace: tabs/newlines between fields are collapsed to
  // single spaces so the persisted value is always a clean 5-field string.
  return { ok: true, value: fields.join(' ') };
}
