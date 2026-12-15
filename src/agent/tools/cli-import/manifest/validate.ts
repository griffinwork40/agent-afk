/**
 * Strict structural validator for `CliImportManifest` documents.
 *
 * Rules enforced (all failing checks accumulate into one error list):
 *   - schemaVersion === 1
 *   - No unknown top-level fields
 *   - namespace: matches /^[a-z][a-z0-9_]{0,47}$/
 *   - displayName / description: non-empty, within length bounds
 *   - defaultBinary: absolute path (starts with `/`)
 *   - entries: 1–MAX_ENTRIES, no duplicate tool names
 *   - Per entry: name pattern, displayName, description, cmd tokens,
 *     risk/outputMode enum, fixedFlags token safety, args map
 *   - Per arg: type enum, positional/flag/executorOnly mutex, flag syntax,
 *     positional index uniqueness, enum non-empty+distinct+bounded,
 *     range only on number/integer, length only on string,
 *     default satisfies enum/range/length, no unbounded string args
 *   - fixedFlags: no shell metacharacters, starts with `--`
 *   - cmd tokens: no shell metacharacters
 *
 * @module agent/tools/cli-import/manifest/validate
 */

import {
  SCHEMA_VERSION,
  MAX_TOOL_NAME_LEN,
  MAX_DISPLAY_NAME_LEN,
  MAX_DESCRIPTION_LEN,
  MAX_FLAG_TOKEN_LEN,
  MAX_FIXED_FLAGS,
  MAX_ARGS_PER_ENTRY,
  MAX_ENTRIES,
  MAX_ENUM_VALUES,
  MAX_ENUM_VALUE_LEN,
  MAX_STRING_DEFAULT_LEN,
  MAX_CMD_TOKENS,
  MAX_CMD_TOKEN_LEN,
} from './types.js';
import type {
  CliImportManifest,
  ArgType,
  RiskLevel,
  OutputMode,
} from './types.js';

// ── Known field sets (for unknown-field rejection) ───────────────────────────

const KNOWN_MANIFEST_FIELDS = new Set([
  'schemaVersion',
  'namespace',
  'displayName',
  'description',
  'defaultBinary',
  'entries',
]);

const KNOWN_ENTRY_FIELDS = new Set([
  'name',
  'displayName',
  'description',
  'cmd',
  'risk',
  'outputMode',
  'fixedFlags',
  'args',
]);

const KNOWN_ARG_FIELDS = new Set([
  'type',
  'description',
  'required',
  'positional',
  'flag',
  'executorOnly',
  'default',
  'enum',
  'range',
  'length',
]);

const KNOWN_RANGE_FIELDS = new Set(['min', 'max']);
const KNOWN_LENGTH_FIELDS = new Set(['minLength', 'maxLength']);

// ── Allowed value sets ───────────────────────────────────────────────────────

const VALID_ARG_TYPES = new Set<ArgType>(['string', 'number', 'integer', 'boolean']);
const VALID_RISK_LEVELS = new Set<RiskLevel>(['read', 'write', 'send']);
const VALID_OUTPUT_MODES = new Set<OutputMode>(['json', 'jsonl', 'text']);

// ── Shell-metacharacter guard ────────────────────────────────────────────────

/**
 * Shell metacharacters that must never appear in a flag token or cmd token.
 * This is intentionally conservative — the CLI adapter uses execFile (no
 * shell), but we reject these at manifest parse time to prevent authors from
 * accidentally assuming shell expansion.
 */
const SHELL_META_RE = /[`$&|;<>(){}\[\]"'\\!*?~\n\r]/;

function containsShellMeta(value: string): boolean {
  return SHELL_META_RE.test(value);
}

// ── Name pattern ─────────────────────────────────────────────────────────────

/** Tool entry name: lowercase, starts with letter, underscores and digits. */
const ENTRY_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
/** Namespace pattern. */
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

// ── Internal helpers ─────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function unknownFields(
  obj: Record<string, unknown>,
  known: Set<string>,
  prefix: string,
  errs: string[],
): void {
  for (const k of Object.keys(obj)) {
    if (!known.has(k)) {
      errs.push(`${prefix}: unknown field '${k}'`);
    }
  }
}

function validateArg(
  key: string,
  raw: unknown,
  entryName: string,
  errs: string[],
): void {
  const prefix = `entry '${entryName}' arg '${key}'`;

  if (!isPlainObject(raw)) {
    errs.push(`${prefix}: must be an object`);
    return;
  }

  unknownFields(raw, KNOWN_ARG_FIELDS, prefix, errs);

  // type
  if (!VALID_ARG_TYPES.has(raw['type'] as ArgType)) {
    errs.push(`${prefix}: 'type' must be one of string|number|integer|boolean, got ${JSON.stringify(raw['type'])}`);
  }
  const argType = raw['type'] as ArgType;

  // description
  if (raw['description'] !== undefined) {
    if (typeof raw['description'] !== 'string') {
      errs.push(`${prefix}: 'description' must be a string`);
    } else if (raw['description'].length > MAX_DESCRIPTION_LEN) {
      errs.push(`${prefix}: 'description' exceeds ${MAX_DESCRIPTION_LEN} chars`);
    }
  }

  // required
  if (typeof raw['required'] !== 'boolean') {
    errs.push(`${prefix}: 'required' must be a boolean`);
  }

  // executorOnly / positional / flag mutex
  const hasExecutorOnly = raw['executorOnly'] === true;
  const hasPositional = raw['positional'] !== undefined;
  const hasFlag = raw['flag'] !== undefined;

  if (hasExecutorOnly) {
    if (hasPositional) errs.push(`${prefix}: executorOnly args must not have 'positional'`);
    if (hasFlag) errs.push(`${prefix}: executorOnly args must not have 'flag'`);
  } else {
    if (hasPositional && hasFlag) {
      errs.push(`${prefix}: 'positional' and 'flag' are mutually exclusive`);
    } else if (!hasPositional && !hasFlag) {
      errs.push(`${prefix}: must have exactly one of 'positional' or 'flag'`);
    }
  }

  // positional index
  if (hasPositional) {
    if (typeof raw['positional'] !== 'number' || !Number.isInteger(raw['positional']) || (raw['positional'] as number) < 0) {
      errs.push(`${prefix}: 'positional' must be a non-negative integer`);
    }
  }

  // flag syntax
  if (hasFlag) {
    if (typeof raw['flag'] !== 'string') {
      errs.push(`${prefix}: 'flag' must be a string`);
    } else {
      const f = raw['flag'] as string;
      if (!f.startsWith('--')) {
        errs.push(`${prefix}: 'flag' must start with '--' (got '${f}')`);
      }
      if (f.length > MAX_FLAG_TOKEN_LEN) {
        errs.push(`${prefix}: 'flag' exceeds ${MAX_FLAG_TOKEN_LEN} chars`);
      }
      if (containsShellMeta(f)) {
        errs.push(`${prefix}: 'flag' contains shell metacharacter`);
      }
    }
  }

  // enum
  if (raw['enum'] !== undefined) {
    if (!Array.isArray(raw['enum'])) {
      errs.push(`${prefix}: 'enum' must be an array`);
    } else {
      const enumArr = raw['enum'] as unknown[];
      if (enumArr.length === 0) {
        errs.push(`${prefix}: 'enum' must be non-empty`);
      }
      if (enumArr.length > MAX_ENUM_VALUES) {
        errs.push(`${prefix}: 'enum' exceeds ${MAX_ENUM_VALUES} values`);
      }
      const seen = new Set<string>();
      for (const v of enumArr) {
        if (typeof v !== 'string') {
          errs.push(`${prefix}: 'enum' values must be strings`);
          break;
        }
        if (v.length > MAX_ENUM_VALUE_LEN) {
          errs.push(`${prefix}: enum value '${v.slice(0, 32)}…' exceeds ${MAX_ENUM_VALUE_LEN} chars`);
        }
        if (seen.has(v)) {
          errs.push(`${prefix}: 'enum' has duplicate value '${v}'`);
        }
        seen.add(v);
      }
    }
  }

  // range (only for number/integer)
  if (raw['range'] !== undefined) {
    if (argType !== 'number' && argType !== 'integer') {
      errs.push(`${prefix}: 'range' is only valid for number/integer types`);
    } else if (!isPlainObject(raw['range'])) {
      errs.push(`${prefix}: 'range' must be an object`);
    } else {
      unknownFields(raw['range'] as Record<string, unknown>, KNOWN_RANGE_FIELDS, `${prefix}.range`, errs);
      const range = raw['range'] as Record<string, unknown>;
      if (range['min'] === undefined && range['max'] === undefined) {
        errs.push(`${prefix}: 'range' must have at least one of min/max`);
      }
      for (const k of ['min', 'max'] as const) {
        if (range[k] !== undefined && typeof range[k] !== 'number') {
          errs.push(`${prefix}: range.${k} must be a number`);
        }
      }
      if (typeof range['min'] === 'number' && typeof range['max'] === 'number') {
        if (range['min'] > range['max']) {
          errs.push(`${prefix}: range.min (${range['min']}) > range.max (${range['max']})`);
        }
      }
    }
  }

  // length (only for string)
  if (raw['length'] !== undefined) {
    if (argType !== 'string') {
      errs.push(`${prefix}: 'length' is only valid for string type`);
    } else if (!isPlainObject(raw['length'])) {
      errs.push(`${prefix}: 'length' must be an object`);
    } else {
      unknownFields(raw['length'] as Record<string, unknown>, KNOWN_LENGTH_FIELDS, `${prefix}.length`, errs);
      const len = raw['length'] as Record<string, unknown>;
      if (len['minLength'] === undefined && len['maxLength'] === undefined) {
        errs.push(`${prefix}: 'length' must have at least one of minLength/maxLength`);
      }
      for (const k of ['minLength', 'maxLength'] as const) {
        if (len[k] !== undefined) {
          if (typeof len[k] !== 'number' || !Number.isInteger(len[k]) || (len[k] as number) < 0) {
            errs.push(`${prefix}: length.${k} must be a non-negative integer`);
          }
        }
      }
      if (typeof len['minLength'] === 'number' && typeof len['maxLength'] === 'number') {
        if (len['minLength'] > len['maxLength']) {
          errs.push(`${prefix}: length.minLength (${len['minLength']}) > length.maxLength (${len['maxLength']})`);
        }
      }
    }
  }

  // Unbounded string guard: a required string arg with no enum, no length.maxLength is unbounded.
  if (argType === 'string' && !hasExecutorOnly) {
    const hasEnum = Array.isArray(raw['enum']) && (raw['enum'] as unknown[]).length > 0;
    const hasMaxLength =
      isPlainObject(raw['length']) &&
      typeof (raw['length'] as Record<string, unknown>)['maxLength'] === 'number';
    if (!hasEnum && !hasMaxLength) {
      errs.push(
        `${prefix}: string arg is unbounded — add 'enum' or 'length.maxLength' to bound it`,
      );
    }
  }

  // default
  if (raw['default'] !== undefined) {
    const def = raw['default'];
    const defType = typeof def;

    // Type compatibility
    if (argType === 'string' && defType !== 'string') {
      errs.push(`${prefix}: 'default' must be a string for type 'string'`);
    } else if ((argType === 'number' || argType === 'integer') && defType !== 'number') {
      errs.push(`${prefix}: 'default' must be a number for type '${argType}'`);
    } else if (argType === 'boolean' && defType !== 'boolean') {
      errs.push(`${prefix}: 'default' must be a boolean for type 'boolean'`);
    }

    // String default length
    if (defType === 'string' && (def as string).length > MAX_STRING_DEFAULT_LEN) {
      errs.push(`${prefix}: 'default' string exceeds ${MAX_STRING_DEFAULT_LEN} chars`);
    }

    // Must satisfy enum
    if (Array.isArray(raw['enum']) && defType === 'string') {
      if (!(raw['enum'] as string[]).includes(def as string)) {
        errs.push(`${prefix}: 'default' value '${def}' is not in 'enum'`);
      }
    }

    // Must satisfy range
    if (isPlainObject(raw['range']) && defType === 'number') {
      const range = raw['range'] as Record<string, unknown>;
      const n = def as number;
      if (typeof range['min'] === 'number' && n < range['min']) {
        errs.push(`${prefix}: 'default' ${n} is below range.min ${range['min']}`);
      }
      if (typeof range['max'] === 'number' && n > range['max']) {
        errs.push(`${prefix}: 'default' ${n} is above range.max ${range['max']}`);
      }
    }

    // Must satisfy length
    if (isPlainObject(raw['length']) && defType === 'string') {
      const len = raw['length'] as Record<string, unknown>;
      const s = def as string;
      if (typeof len['minLength'] === 'number' && s.length < len['minLength']) {
        errs.push(`${prefix}: 'default' length ${s.length} is below length.minLength ${len['minLength']}`);
      }
      if (typeof len['maxLength'] === 'number' && s.length > len['maxLength']) {
        errs.push(`${prefix}: 'default' length ${s.length} is above length.maxLength ${len['maxLength']}`);
      }
    }
  }
}

function validateEntry(raw: unknown, idx: number, errs: string[]): void {
  const prefix = `entry[${idx}]`;

  if (!isPlainObject(raw)) {
    errs.push(`${prefix}: must be an object`);
    return;
  }

  unknownFields(raw, KNOWN_ENTRY_FIELDS, prefix, errs);

  // name
  if (typeof raw['name'] !== 'string' || !ENTRY_NAME_RE.test(raw['name'])) {
    errs.push(
      `${prefix}: 'name' must match /^[a-z][a-z0-9_]{0,62}$/, got ${JSON.stringify(raw['name'])}`,
    );
  }

  const entryName = typeof raw['name'] === 'string' ? raw['name'] : `<unknown[${idx}]>`;

  // displayName
  if (typeof raw['displayName'] !== 'string' || raw['displayName'].trim().length === 0) {
    errs.push(`entry '${entryName}': 'displayName' must be a non-empty string`);
  } else if (raw['displayName'].length > MAX_DISPLAY_NAME_LEN) {
    errs.push(`entry '${entryName}': 'displayName' exceeds ${MAX_DISPLAY_NAME_LEN} chars`);
  }

  // description
  if (typeof raw['description'] !== 'string' || raw['description'].trim().length === 0) {
    errs.push(`entry '${entryName}': 'description' must be a non-empty string`);
  } else if (raw['description'].length > MAX_DESCRIPTION_LEN) {
    errs.push(`entry '${entryName}': 'description' exceeds ${MAX_DESCRIPTION_LEN} chars`);
  }

  // cmd
  if (!Array.isArray(raw['cmd'])) {
    errs.push(`entry '${entryName}': 'cmd' must be an array`);
  } else {
    const cmd = raw['cmd'] as unknown[];
    if (cmd.length === 0 || cmd.length > MAX_CMD_TOKENS) {
      errs.push(`entry '${entryName}': 'cmd' must have 1–${MAX_CMD_TOKENS} tokens, got ${cmd.length}`);
    }
    for (const t of cmd) {
      if (typeof t !== 'string' || t.length === 0) {
        errs.push(`entry '${entryName}': 'cmd' token must be a non-empty string`);
      } else if (t.length > MAX_CMD_TOKEN_LEN) {
        errs.push(`entry '${entryName}': cmd token '${t}' exceeds ${MAX_CMD_TOKEN_LEN} chars`);
      } else if (containsShellMeta(t)) {
        errs.push(`entry '${entryName}': cmd token '${t}' contains shell metacharacter`);
      }
    }
  }

  // risk
  if (!VALID_RISK_LEVELS.has(raw['risk'] as RiskLevel)) {
    errs.push(`entry '${entryName}': 'risk' must be one of read|write|send, got ${JSON.stringify(raw['risk'])}`);
  }

  // outputMode
  if (!VALID_OUTPUT_MODES.has(raw['outputMode'] as OutputMode)) {
    errs.push(`entry '${entryName}': 'outputMode' must be one of json|jsonl|text, got ${JSON.stringify(raw['outputMode'])}`);
  }

  // fixedFlags
  if (!Array.isArray(raw['fixedFlags'])) {
    errs.push(`entry '${entryName}': 'fixedFlags' must be an array`);
  } else {
    const ff = raw['fixedFlags'] as unknown[];
    if (ff.length > MAX_FIXED_FLAGS) {
      errs.push(`entry '${entryName}': 'fixedFlags' exceeds ${MAX_FIXED_FLAGS} entries`);
    }
    for (const f of ff) {
      if (typeof f !== 'string') {
        errs.push(`entry '${entryName}': 'fixedFlags' values must be strings`);
      } else {
        if (f.length > MAX_FLAG_TOKEN_LEN) {
          errs.push(`entry '${entryName}': fixedFlag '${f}' exceeds ${MAX_FLAG_TOKEN_LEN} chars`);
        }
        if (containsShellMeta(f)) {
          errs.push(`entry '${entryName}': fixedFlag '${f}' contains shell metacharacter`);
        }
        // fixedFlags that look like flags must start with --
        // (non-flag tokens like subcommand words are allowed in cmd, not fixedFlags)
        if (f.startsWith('-') && !f.startsWith('--')) {
          errs.push(`entry '${entryName}': fixedFlag '${f}' uses single-dash form — use long form '--'`);
        }
      }
    }
  }

  // args
  if (!isPlainObject(raw['args'])) {
    errs.push(`entry '${entryName}': 'args' must be an object`);
  } else {
    const args = raw['args'] as Record<string, unknown>;
    const argKeys = Object.keys(args);
    if (argKeys.length > MAX_ARGS_PER_ENTRY) {
      errs.push(`entry '${entryName}': 'args' exceeds ${MAX_ARGS_PER_ENTRY} entries`);
    }

    // Check for duplicate positional indices
    const positionalIndices = new Map<number, string>();
    // Check for duplicate flags
    const flagsSeen = new Map<string, string>();

    for (const key of argKeys) {
      validateArg(key, args[key], entryName, errs);

      const argRaw = args[key];
      if (isPlainObject(argRaw)) {
        // Positional index uniqueness
        if (typeof argRaw['positional'] === 'number') {
          const idx2 = argRaw['positional'] as number;
          if (positionalIndices.has(idx2)) {
            errs.push(
              `entry '${entryName}': args '${positionalIndices.get(idx2)}' and '${key}' both claim positional index ${idx2}`,
            );
          } else {
            positionalIndices.set(idx2, key);
          }
        }
        // Flag uniqueness
        if (typeof argRaw['flag'] === 'string') {
          const f = argRaw['flag'] as string;
          if (flagsSeen.has(f)) {
            errs.push(
              `entry '${entryName}': args '${flagsSeen.get(f)}' and '${key}' both use flag '${f}'`,
            );
          } else {
            flagsSeen.set(f, key);
          }
        }
      }
    }

    // Positional indices must be contiguous from 0
    if (positionalIndices.size > 0) {
      for (let i = 0; i < positionalIndices.size; i++) {
        if (!positionalIndices.has(i)) {
          errs.push(
            `entry '${entryName}': positional indices are not contiguous — missing index ${i}`,
          );
        }
      }
    }
  }
}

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

  unknownFields(raw, KNOWN_MANIFEST_FIELDS, 'manifest', errs);

  // schemaVersion
  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    errs.push(
      `manifest.schemaVersion must be ${SCHEMA_VERSION}, got ${JSON.stringify(raw['schemaVersion'])}`,
    );
  }

  // namespace
  if (typeof raw['namespace'] !== 'string' || !NAMESPACE_RE.test(raw['namespace'])) {
    errs.push(
      `manifest.namespace must match /^[a-z][a-z0-9_]{0,47}$/, got ${JSON.stringify(raw['namespace'])}`,
    );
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

  // defaultBinary
  if (typeof raw['defaultBinary'] !== 'string' || !raw['defaultBinary'].startsWith('/')) {
    errs.push(`manifest.defaultBinary must be an absolute path (starts with /)`);
  }

  // entries
  if (!Array.isArray(raw['entries'])) {
    errs.push(`manifest.entries must be an array`);
  } else {
    const entries = raw['entries'] as unknown[];
    if (entries.length === 0 || entries.length > MAX_ENTRIES) {
      errs.push(`manifest.entries must have 1–${MAX_ENTRIES} items, got ${entries.length}`);
    }

    // Collect entry names for collision detection
    const namesSeen = new Map<string, number>();

    for (let i = 0; i < entries.length; i++) {
      validateEntry(entries[i], i, errs);
      const e = entries[i];
      if (isPlainObject(e) && typeof e['name'] === 'string') {
        const n = e['name'] as string;
        if (namesSeen.has(n)) {
          errs.push(
            `manifest.entries: duplicate tool name '${n}' at indices ${namesSeen.get(n)} and ${i}`,
          );
        } else {
          namesSeen.set(n, i);
        }
      }
    }

    // Namespace + name collision check: fully-qualified names must be unique
    // and within MAX_TOOL_NAME_LEN
    const ns = typeof raw['namespace'] === 'string' ? raw['namespace'] : '';
    for (const [n] of namesSeen) {
      const fqn = `${ns}_${n}`;
      if (fqn.length > MAX_TOOL_NAME_LEN) {
        errs.push(
          `manifest: fully-qualified name '${fqn}' (namespace_name) exceeds ${MAX_TOOL_NAME_LEN} chars`,
        );
      }
    }
  }

  if (errs.length > 0) {
    return { ok: false, errors: errs };
  }

  return { ok: true, manifest: raw as unknown as CliImportManifest };
}
