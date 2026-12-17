/**
 * Strict structural validator for `CliImportManifest` documents.
 *
 * Rules enforced (all failing checks accumulate into one error list):
 *   - schemaVersion === 1
 *   - No unknown top-level fields; executable path fields strictly rejected
 *   - namespace: matches /^[a-z][a-z0-9_]{0,47}$/
 *   - displayName / description: non-empty, within length bounds
 *   - entries: 1–MAX_ENTRIES, no duplicate tool names, fqn ≤ MAX_TOOL_NAME_LEN
 *   - Per entry/arg: see validate-arg.ts
 *
 * @module agent/tools/cli-import/manifest/validate
 */

import { SCHEMA_VERSION, MAX_TOOL_NAME_LEN, MAX_DISPLAY_NAME_LEN, MAX_DESCRIPTION_LEN, MAX_ENTRIES } from './types.js';
import { containsCredential } from './credentials.js';
import type { CliImportManifest } from './types.js';
import { isPlainObject, unknownFields, validateEntry, KNOWN_ENTRY_FIELDS as _EF } from './validate-arg.js';

// ── Known top-level fields ───────────────────────────────────────────────────

const KNOWN_MANIFEST_FIELDS = new Set([
  'schemaVersion',
  'namespace',
  'displayName',
  'description',
  'entries',
]);

/**
 * Fields that look like executable bindings. Strictly rejected: binding belongs
 * to the local runtime, not the portable manifest.
 */
const FORBIDDEN_BINARY_FIELDS = new Set([
  'defaultBinary',
  'binary',
  'executable',
  'executablePath',
  'binaryPath',
]);

// ── Name patterns ────────────────────────────────────────────────────────────

const NAMESPACE_RE = /^[a-z][a-z0-9_]{0,47}$/;

// ── Validation result ────────────────────────────────────────────────────────

export interface ValidationResult {
  readonly ok: true;
  readonly manifest: CliImportManifest;
}

export interface ValidationFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type ValidateOutcome = ValidationResult | ValidationFailure;

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Validate a raw (untrusted) value as a `CliImportManifest`.
 *
 * Returns `{ ok: true, manifest }` on success, or `{ ok: false, errors }`
 * listing every violation found. All errors are collected before returning
 * so callers receive a full picture rather than stopping at the first error.
 */
export function validateManifest(raw: unknown): ValidateOutcome {
  const errs: string[] = [];

  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['manifest must be a plain JSON object'] };
  }

  // Strict rejection of executable path fields before unknown-field sweep
  for (const f of FORBIDDEN_BINARY_FIELDS) {
    if (f in raw) {
      errs.push(`manifest: field '${f}' is not allowed — executable binding belongs to the local runtime, not the portable manifest`);
    }
  }

  unknownFields(raw, KNOWN_MANIFEST_FIELDS, 'manifest', errs);

  // schemaVersion
  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    errs.push(`manifest.schemaVersion must be ${SCHEMA_VERSION}, got ${JSON.stringify(raw['schemaVersion'])}`);
  }

  // namespace
  if (typeof raw['namespace'] !== 'string' || !NAMESPACE_RE.test(raw['namespace'])) {
    errs.push(`manifest.namespace must match /^[a-z][a-z0-9_]{0,47}$/, got ${JSON.stringify(raw['namespace'])}`);
  }

  // displayName
  if (typeof raw['displayName'] !== 'string' || raw['displayName'].trim().length === 0) {
    errs.push(`manifest.displayName must be a non-empty string`);
  } else if (raw['displayName'].length > MAX_DISPLAY_NAME_LEN) {
    errs.push(`manifest.displayName exceeds ${MAX_DISPLAY_NAME_LEN} chars`);
  }

  // description
  if (typeof raw['description'] !== 'string' || raw['description'].trim().length === 0) {
    errs.push(`manifest.description must be a non-empty string`);
  } else if (raw['description'].length > MAX_DESCRIPTION_LEN) {
    errs.push(`manifest.description exceeds ${MAX_DESCRIPTION_LEN} chars`);
  }

  // entries
  if (!Array.isArray(raw['entries'])) {
    errs.push(`manifest.entries must be an array`);
  } else {
    const entries = raw['entries'] as unknown[];
    if (entries.length === 0 || entries.length > MAX_ENTRIES) {
      errs.push(`manifest.entries must have 1–${MAX_ENTRIES} items, got ${entries.length}`);
    }

    const namesSeen = new Map<string, number>();
    for (let i = 0; i < entries.length; i++) {
      validateEntry(entries[i], i, errs);
      const e = entries[i];
      if (isPlainObject(e) && typeof e['name'] === 'string') {
        const n = e['name'] as string;
        if (namesSeen.has(n)) {
          errs.push(`manifest.entries: duplicate tool name '${n}' at indices ${namesSeen.get(n)} and ${i}`);
        } else {
          namesSeen.set(n, i);
        }
      }
    }

    // Fully-qualified name length check
    const ns = typeof raw['namespace'] === 'string' ? raw['namespace'] : '';
    for (const [n] of namesSeen) {
      const fqn = `${ns}_${n}`;
      if (fqn.length > MAX_TOOL_NAME_LEN) {
        errs.push(`manifest: fully-qualified name '${fqn}' (namespace_name) exceeds ${MAX_TOOL_NAME_LEN} chars`);
      }
    }
  }

  if (errs.length > 0) return { ok: false, errors: errs };
  if (containsCredential(raw)) return { ok: false, errors: ['manifest: credentials are not permitted'] };
  return { ok: true, manifest: raw as unknown as CliImportManifest };
}
