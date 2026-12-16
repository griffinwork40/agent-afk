/**
 * Arg and entry validators for `CliImportManifest` documents.
 *
 * Split from validate.ts to stay under the 350 code-LOC-per-file cap.
 * Not part of the public API — imported only by validate.ts.
 *
 * @module agent/tools/cli-import/manifest/validate-arg
 */

import {
  MAX_DESCRIPTION_LEN,
  MAX_FLAG_TOKEN_LEN,
  MAX_FIXED_FLAGS,
  MAX_ARGS_PER_ENTRY,
  MAX_DISPLAY_NAME_LEN,
  MAX_ENUM_VALUES,
  MAX_ENUM_VALUE_LEN,
  MAX_STRING_DEFAULT_LEN,
  MAX_CMD_TOKENS,
  MAX_CMD_TOKEN_LEN,
} from './types.js';
import type { ArgType, RiskLevel, OutputMode } from './types.js';

// ── Known field sets ─────────────────────────────────────────────────────────

export const KNOWN_ENTRY_FIELDS = new Set([
  'name',
  'displayName',
  'description',
  'cmd',
  'risk',
  'outputMode',
  'fixedFlags',
  'args',
]);

export const KNOWN_ARG_FIELDS = new Set([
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

export const KNOWN_RANGE_FIELDS = new Set(['min', 'max']);
export const KNOWN_LENGTH_FIELDS = new Set(['minLength', 'maxLength']);

// ── Allowed value sets ───────────────────────────────────────────────────────

export const VALID_ARG_TYPES = new Set<ArgType>(['string', 'number', 'integer', 'boolean']);
export const VALID_RISK_LEVELS = new Set<RiskLevel>(['read', 'write', 'send']);
export const VALID_OUTPUT_MODES = new Set<OutputMode>(['json', 'jsonl', 'text']);

/** Tool entry name: lowercase, starts with letter, underscores and digits. */
export const ENTRY_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;

// ── Shell-metacharacter guard ────────────────────────────────────────────────

const SHELL_META_RE = /[`$&|;<>(){}\[\]"'\\!*?~\n\r]/;

export function containsShellMeta(value: string): boolean {
  return SHELL_META_RE.test(value);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function unknownFields(
  obj: Record<string, unknown>,
  known: Set<string>,
  prefix: string,
  errs: string[],
): void {
  for (const k of Object.keys(obj)) {
    if (!known.has(k)) errs.push(`${prefix}: unknown field '${k}'`);
  }
}

// ── Arg validator ─────────────────────────────────────────────────────────────

export function validateArg(
  key: string,
  raw: unknown,
  entryName: string,
  errs: string[],
): void {
  const prefix = `entry '${entryName}' arg '${key}'`;

  if (!isPlainObject(raw)) { errs.push(`${prefix}: must be an object`); return; }

  unknownFields(raw, KNOWN_ARG_FIELDS, prefix, errs);

  if (!VALID_ARG_TYPES.has(raw['type'] as ArgType)) {
    errs.push(`${prefix}: 'type' must be one of string|number|integer|boolean, got ${JSON.stringify(raw['type'])}`);
  }
  const argType = raw['type'] as ArgType;

  if (raw['description'] !== undefined) {
    if (typeof raw['description'] !== 'string') errs.push(`${prefix}: 'description' must be a string`);
    else if (raw['description'].length > MAX_DESCRIPTION_LEN) errs.push(`${prefix}: 'description' exceeds ${MAX_DESCRIPTION_LEN} chars`);
  }

  if (typeof raw['required'] !== 'boolean') errs.push(`${prefix}: 'required' must be a boolean`);

  const hasExecutorOnly = raw['executorOnly'] === true;
  const hasPositional = raw['positional'] !== undefined;
  const hasFlag = raw['flag'] !== undefined;

  if (hasExecutorOnly) {
    if (hasPositional) errs.push(`${prefix}: executorOnly args must not have 'positional'`);
    if (hasFlag) errs.push(`${prefix}: executorOnly args must not have 'flag'`);
  } else {
    if (hasPositional && hasFlag) errs.push(`${prefix}: 'positional' and 'flag' are mutually exclusive`);
    else if (!hasPositional && !hasFlag) errs.push(`${prefix}: must have exactly one of 'positional' or 'flag'`);
  }

  if (hasPositional) {
    if (typeof raw['positional'] !== 'number' || !Number.isInteger(raw['positional']) || (raw['positional'] as number) < 0) {
      errs.push(`${prefix}: 'positional' must be a non-negative integer`);
    }
  }

  if (hasFlag) {
    if (typeof raw['flag'] !== 'string') {
      errs.push(`${prefix}: 'flag' must be a string`);
    } else {
      const f = raw['flag'] as string;
      if (!f.startsWith('--')) errs.push(`${prefix}: 'flag' must start with '--' (got '${f}')`);
      if (f.length > MAX_FLAG_TOKEN_LEN) errs.push(`${prefix}: 'flag' exceeds ${MAX_FLAG_TOKEN_LEN} chars`);
      if (containsShellMeta(f)) errs.push(`${prefix}: 'flag' contains shell metacharacter`);
    }
  }

  if (raw['enum'] !== undefined) {
    if (argType !== 'string') {
      // Enum values are strings; on any other type the compiled schema is unsatisfiable.
      errs.push(`${prefix}: 'enum' is only valid for string type`);
    } else if (!Array.isArray(raw['enum'])) {
      errs.push(`${prefix}: 'enum' must be an array`);
    } else {
      const enumArr = raw['enum'] as unknown[];
      if (enumArr.length === 0) errs.push(`${prefix}: 'enum' must be non-empty`);
      if (enumArr.length > MAX_ENUM_VALUES) errs.push(`${prefix}: 'enum' exceeds ${MAX_ENUM_VALUES} values`);
      const seen = new Set<string>();
      for (const v of enumArr) {
        if (typeof v !== 'string') { errs.push(`${prefix}: 'enum' values must be strings`); break; }
        if (v.length > MAX_ENUM_VALUE_LEN) errs.push(`${prefix}: enum value '${v.slice(0, 32)}…' exceeds ${MAX_ENUM_VALUE_LEN} chars`);
        if (seen.has(v)) errs.push(`${prefix}: 'enum' has duplicate value '${v}'`);
        seen.add(v);
      }
    }
  }

  if (raw['range'] !== undefined) {
    if (argType !== 'number' && argType !== 'integer') {
      errs.push(`${prefix}: 'range' is only valid for number/integer types`);
    } else if (!isPlainObject(raw['range'])) {
      errs.push(`${prefix}: 'range' must be an object`);
    } else {
      unknownFields(raw['range'] as Record<string, unknown>, KNOWN_RANGE_FIELDS, `${prefix}.range`, errs);
      const range = raw['range'] as Record<string, unknown>;
      if (range['min'] === undefined && range['max'] === undefined) errs.push(`${prefix}: 'range' must have at least one of min/max`);
      for (const k of ['min', 'max'] as const) {
        if (range[k] !== undefined && typeof range[k] !== 'number') errs.push(`${prefix}: range.${k} must be a number`);
      }
      if (typeof range['min'] === 'number' && typeof range['max'] === 'number' && range['min'] > range['max']) {
        errs.push(`${prefix}: range.min (${range['min']}) > range.max (${range['max']})`);
      }
    }
  }

  if (raw['length'] !== undefined) {
    if (argType !== 'string') {
      errs.push(`${prefix}: 'length' is only valid for string type`);
    } else if (!isPlainObject(raw['length'])) {
      errs.push(`${prefix}: 'length' must be an object`);
    } else {
      unknownFields(raw['length'] as Record<string, unknown>, KNOWN_LENGTH_FIELDS, `${prefix}.length`, errs);
      const len = raw['length'] as Record<string, unknown>;
      if (len['minLength'] === undefined && len['maxLength'] === undefined) errs.push(`${prefix}: 'length' must have at least one of minLength/maxLength`);
      for (const k of ['minLength', 'maxLength'] as const) {
        if (len[k] !== undefined && (typeof len[k] !== 'number' || !Number.isInteger(len[k]) || (len[k] as number) < 0)) {
          errs.push(`${prefix}: length.${k} must be a non-negative integer`);
        }
      }
      if (typeof len['minLength'] === 'number' && typeof len['maxLength'] === 'number' && len['minLength'] > len['maxLength']) {
        errs.push(`${prefix}: length.minLength (${len['minLength']}) > length.maxLength (${len['maxLength']})`);
      }
    }
  }

  if (argType === 'string' && !hasExecutorOnly) {
    const hasEnum = Array.isArray(raw['enum']) && (raw['enum'] as unknown[]).length > 0;
    const hasMaxLength = isPlainObject(raw['length']) && typeof (raw['length'] as Record<string, unknown>)['maxLength'] === 'number';
    if (!hasEnum && !hasMaxLength) errs.push(`${prefix}: string arg is unbounded — add 'enum' or 'length.maxLength' to bound it`);
  }

  if (raw['default'] !== undefined) {
    const def = raw['default'];
    const defType = typeof def;
    if (argType === 'string' && defType !== 'string') errs.push(`${prefix}: 'default' must be a string for type 'string'`);
    else if ((argType === 'number' || argType === 'integer') && defType !== 'number') errs.push(`${prefix}: 'default' must be a number for type '${argType}'`);
    else if (argType === 'boolean' && defType !== 'boolean') errs.push(`${prefix}: 'default' must be a boolean for type 'boolean'`);
    if (defType === 'string' && (def as string).length > MAX_STRING_DEFAULT_LEN) errs.push(`${prefix}: 'default' string exceeds ${MAX_STRING_DEFAULT_LEN} chars`);
    if (Array.isArray(raw['enum']) && defType === 'string' && !(raw['enum'] as string[]).includes(def as string)) {
      errs.push(`${prefix}: 'default' value '${def}' is not in 'enum'`);
    }
    if (isPlainObject(raw['range']) && defType === 'number') {
      const range = raw['range'] as Record<string, unknown>;
      const n = def as number;
      if (typeof range['min'] === 'number' && n < range['min']) errs.push(`${prefix}: 'default' ${n} is below range.min ${range['min']}`);
      if (typeof range['max'] === 'number' && n > range['max']) errs.push(`${prefix}: 'default' ${n} is above range.max ${range['max']}`);
    }
    if (isPlainObject(raw['length']) && defType === 'string') {
      const len = raw['length'] as Record<string, unknown>;
      const s = def as string;
      if (typeof len['minLength'] === 'number' && s.length < len['minLength']) errs.push(`${prefix}: 'default' length ${s.length} is below length.minLength ${len['minLength']}`);
      if (typeof len['maxLength'] === 'number' && s.length > len['maxLength']) errs.push(`${prefix}: 'default' length ${s.length} is above length.maxLength ${len['maxLength']}`);
    }
  }
}

// ── Entry validator ───────────────────────────────────────────────────────────

export function validateEntry(raw: unknown, idx: number, errs: string[]): void {
  const prefix = `entry[${idx}]`;
  if (!isPlainObject(raw)) { errs.push(`${prefix}: must be an object`); return; }

  unknownFields(raw, KNOWN_ENTRY_FIELDS, prefix, errs);

  if (typeof raw['name'] !== 'string' || !ENTRY_NAME_RE.test(raw['name'])) {
    errs.push(`${prefix}: 'name' must match /^[a-z][a-z0-9_]{0,62}$/, got ${JSON.stringify(raw['name'])}`);
  }
  const entryName = typeof raw['name'] === 'string' ? raw['name'] : `<unknown[${idx}]>`;

  if (typeof raw['displayName'] !== 'string' || raw['displayName'].trim().length === 0) {
    errs.push(`entry '${entryName}': 'displayName' must be a non-empty string`);
  } else if (raw['displayName'].length > MAX_DISPLAY_NAME_LEN) {
    errs.push(`entry '${entryName}': 'displayName' exceeds ${MAX_DISPLAY_NAME_LEN} chars`);
  }

  if (typeof raw['description'] !== 'string' || raw['description'].trim().length === 0) {
    errs.push(`entry '${entryName}': 'description' must be a non-empty string`);
  } else if (raw['description'].length > MAX_DESCRIPTION_LEN) {
    errs.push(`entry '${entryName}': 'description' exceeds ${MAX_DESCRIPTION_LEN} chars`);
  }

  if (!Array.isArray(raw['cmd'])) {
    errs.push(`entry '${entryName}': 'cmd' must be an array`);
  } else {
    const cmd = raw['cmd'] as unknown[];
    if (cmd.length === 0 || cmd.length > MAX_CMD_TOKENS) errs.push(`entry '${entryName}': 'cmd' must have 1–${MAX_CMD_TOKENS} tokens, got ${cmd.length}`);
    for (const t of cmd) {
      if (typeof t !== 'string' || t.length === 0) errs.push(`entry '${entryName}': 'cmd' token must be a non-empty string`);
      else if (t.length > MAX_CMD_TOKEN_LEN) errs.push(`entry '${entryName}': cmd token '${t}' exceeds ${MAX_CMD_TOKEN_LEN} chars`);
      else if (containsShellMeta(t)) errs.push(`entry '${entryName}': cmd token '${t}' contains shell metacharacter`);
    }
  }

  if (!VALID_RISK_LEVELS.has(raw['risk'] as RiskLevel)) errs.push(`entry '${entryName}': 'risk' must be one of read|write|send, got ${JSON.stringify(raw['risk'])}`);
  if (!VALID_OUTPUT_MODES.has(raw['outputMode'] as OutputMode)) errs.push(`entry '${entryName}': 'outputMode' must be one of json|jsonl|text, got ${JSON.stringify(raw['outputMode'])}`);

  if (!Array.isArray(raw['fixedFlags'])) {
    errs.push(`entry '${entryName}': 'fixedFlags' must be an array`);
  } else {
    const ff = raw['fixedFlags'] as unknown[];
    if (ff.length > MAX_FIXED_FLAGS) errs.push(`entry '${entryName}': 'fixedFlags' exceeds ${MAX_FIXED_FLAGS} entries`);
    for (const f of ff) {
      if (typeof f !== 'string') { errs.push(`entry '${entryName}': 'fixedFlags' values must be strings`); continue; }
      if (f.length > MAX_FLAG_TOKEN_LEN) errs.push(`entry '${entryName}': fixedFlag '${f}' exceeds ${MAX_FLAG_TOKEN_LEN} chars`);
      if (containsShellMeta(f)) errs.push(`entry '${entryName}': fixedFlag '${f}' contains shell metacharacter`);
      if (f.startsWith('-') && !f.startsWith('--')) errs.push(`entry '${entryName}': fixedFlag '${f}' uses single-dash form — use long form '--'`);
    }
  }

  if (!isPlainObject(raw['args'])) {
    errs.push(`entry '${entryName}': 'args' must be an object`);
  } else {
    const args = raw['args'] as Record<string, unknown>;
    const argKeys = Object.keys(args);
    if (argKeys.length > MAX_ARGS_PER_ENTRY) errs.push(`entry '${entryName}': 'args' exceeds ${MAX_ARGS_PER_ENTRY} entries`);

    const positionalIndices = new Map<number, string>();
    const positionalRequired = new Map<number, boolean>();
    const flagsSeen = new Map<string, string>();

    for (const key of argKeys) {
      validateArg(key, args[key], entryName, errs);
      const argRaw = args[key];
      if (isPlainObject(argRaw)) {
        if (typeof argRaw['positional'] === 'number') {
          const pi = argRaw['positional'] as number;
          if (positionalIndices.has(pi)) errs.push(`entry '${entryName}': args '${positionalIndices.get(pi)}' and '${key}' both claim positional index ${pi}`);
          else { positionalIndices.set(pi, key); positionalRequired.set(pi, argRaw['required'] === true); }
        }
        if (typeof argRaw['flag'] === 'string') {
          const f = argRaw['flag'] as string;
          if (flagsSeen.has(f)) errs.push(`entry '${entryName}': args '${flagsSeen.get(f)}' and '${key}' both use flag '${f}'`);
          else flagsSeen.set(f, key);
        }
      }
    }

    if (positionalIndices.size > 0) {
      for (let i = 0; i < positionalIndices.size; i++) {
        if (!positionalIndices.has(i)) errs.push(`entry '${entryName}': positional indices are not contiguous — missing index ${i}`);
      }
      // An omitted optional positional would shift every later positional into the wrong argv slot.
      let firstOptional: number | undefined;
      for (const i of [...positionalIndices.keys()].sort((a, b) => a - b)) {
        if (!positionalRequired.get(i)) { firstOptional ??= i; continue; }
        if (firstOptional !== undefined) {
          errs.push(`entry '${entryName}': required positional '${positionalIndices.get(i)}' (index ${i}) follows optional positional '${positionalIndices.get(firstOptional)}' (index ${firstOptional})`);
        }
      }
    }
  }
}
