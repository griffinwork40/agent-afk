/**
 * Deterministic compiler: `CliImportManifest` → `CompiledTool[]`.
 *
 * The compiler is the single point that converts a validated manifest into
 * provider-neutral tool descriptors. It is deterministic: same input always
 * produces the same output. No I/O, no randomness, no side-effects.
 *
 * Output contract:
 *   - `toolName`     — fully-qualified: `<namespace>_<entry.name>`
 *   - `inputSchema`  — JSON Schema object (provider-neutral)
 *   - `argv`         — exact ordered token list built from a hypothetical
 *                      `input` object; see `buildArgv` for the calling
 *                      convention used at runtime.
 *   - `risk`         — forwarded from the manifest entry
 *   - `outputMode`   — forwarded from the manifest entry
 *   - `fixedFlags`   — forwarded verbatim (already validated)
 *
 * The compiler accepts only an already-validated `CliImportManifest` (the
 * output of `validateManifest`). Callers must validate before compiling.
 *
 * @module agent/tools/cli-import/manifest/compiler
 */

import type {
  CliImportManifest,
  ManifestEntry,
  ArgDef,
  RiskLevel,
  OutputMode,
} from './types.js';

// ── Output types ─────────────────────────────────────────────────────────────

/**
 * JSON Schema property descriptor for one arg, provider-neutral.
 */
export interface CompiledArgSchema {
  readonly type: string;
  readonly description?: string;
  readonly default?: string | number | boolean;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
}

/**
 * Provider-neutral JSON Schema for a tool's input.
 */
export interface CompiledInputSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, CompiledArgSchema>>;
  readonly required?: readonly string[];
}

/**
 * A single compiled tool ready for registration with any provider.
 *
 * The `cmd` field is included so the runtime can build the subprocess argv
 * without re-reading the manifest. The binary is resolved by the runtime.
 */
export interface CompiledTool {
  /** Fully-qualified tool name: `<namespace>_<entry.name>`. */
  readonly toolName: string;
  /** Entry display name (for consent UI). */
  readonly displayName: string;
  /** Model-facing description. */
  readonly description: string;
  /** Provider-neutral JSON Schema for the tool's input. */
  readonly inputSchema: CompiledInputSchema;
  /** Advisory risk level. */
  readonly risk: RiskLevel;
  /** Expected output format. */
  readonly outputMode: OutputMode;
  /**
   * Flags unconditionally appended to every invocation.
   * Copied verbatim from the manifest entry.
   */
  readonly fixedFlags: readonly string[];
  /**
   * Subcommand tokens appended after the binary.
   * Copied verbatim from the manifest entry.
   */
  readonly cmd: readonly string[];
  /**
   * Ordered list of arg keys that are positionals, sorted by their `positional`
   * index. Used by `buildArgv` to construct the final argv.
   */
  readonly positionalOrder: readonly string[];
  /**
   * Map from arg key → flag string for flag-style args.
   * executorOnly args are excluded.
   */
  readonly flagMap: Readonly<Record<string, string>>;
  /**
   * Set of executor-only arg keys (consumed by caller, not forwarded to argv).
   */
  readonly executorOnlyKeys: readonly string[];
  /**
   * Set of required arg keys (for runtime validation).
   */
  readonly requiredKeys: readonly string[];
}

// ── Compiler result ───────────────────────────────────────────────────────────

export interface CompileSuccess {
  readonly ok: true;
  readonly tools: readonly CompiledTool[];
}

export interface CompileFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type CompileOutcome = CompileSuccess | CompileFailure;

// ── Arg schema builder ────────────────────────────────────────────────────────

function compileArgSchema(def: ArgDef): CompiledArgSchema {
  const schema: Record<string, unknown> = { type: def.type };

  if (def.description !== undefined) schema['description'] = def.description;
  if (def.default !== undefined) schema['default'] = def.default;
  if (def.enum !== undefined) schema['enum'] = def.enum;

  if (def.range !== undefined) {
    if (def.range.min !== undefined) schema['minimum'] = def.range.min;
    if (def.range.max !== undefined) schema['maximum'] = def.range.max;
  }

  if (def.length !== undefined) {
    if (def.length.minLength !== undefined) schema['minLength'] = def.length.minLength;
    if (def.length.maxLength !== undefined) schema['maxLength'] = def.length.maxLength;
  }

  return schema as unknown as CompiledArgSchema;
}

// ── Entry compiler ────────────────────────────────────────────────────────────

function compileEntry(
  entry: ManifestEntry,
  namespace: string,
): CompiledTool {
  const toolName = `${namespace}_${entry.name}`;

  const properties: Record<string, CompiledArgSchema> = {};
  const required: string[] = [];
  const positionals: Array<{ key: string; index: number }> = [];
  const flagMap: Record<string, string> = {};
  const executorOnlyKeys: string[] = [];

  for (const [key, def] of Object.entries(entry.args)) {
    // Build JSON Schema property (all args, including executorOnly)
    properties[key] = compileArgSchema(def);

    if (def.required) required.push(key);

    if (def.executorOnly === true) {
      executorOnlyKeys.push(key);
    } else if (def.positional !== undefined) {
      positionals.push({ key, index: def.positional });
    } else if (def.flag !== undefined) {
      flagMap[key] = def.flag;
    }
  }

  // Sort positionals by explicit index (deterministic)
  positionals.sort((a, b) => a.index - b.index);
  const positionalOrder = positionals.map((p) => p.key);

  const inputSchema: CompiledInputSchema = {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };

  return {
    toolName,
    displayName: entry.displayName,
    description: entry.description,
    inputSchema,
    risk: entry.risk,
    outputMode: entry.outputMode,
    fixedFlags: entry.fixedFlags,
    cmd: entry.cmd,
    positionalOrder,
    flagMap,
    executorOnlyKeys,
    requiredKeys: required,
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Compile a validated `CliImportManifest` into an array of `CompiledTool`
 * objects.
 *
 * The input MUST have already been validated by `validateManifest`. The
 * compiler may still return errors for internal consistency issues that the
 * validator intentionally defers (e.g. duplicate fully-qualified names that
 * only manifest after namespace expansion).
 *
 * Returns `{ ok: true, tools }` on success or `{ ok: false, errors }`.
 */
export function compileManifest(manifest: CliImportManifest): CompileOutcome {
  const errs: string[] = [];
  const fqnSeen = new Set<string>();
  const tools: CompiledTool[] = [];

  for (const entry of manifest.entries) {
    const fqn = `${manifest.namespace}_${entry.name}`;

    if (fqnSeen.has(fqn)) {
      errs.push(`compiler: duplicate fully-qualified tool name '${fqn}'`);
      continue;
    }
    fqnSeen.add(fqn);

    tools.push(compileEntry(entry, manifest.namespace));
  }

  if (errs.length > 0) {
    return { ok: false, errors: errs };
  }

  return { ok: true, tools };
}

// ── Runtime argv builder ──────────────────────────────────────────────────────

/**
 * Build the exact argv for a compiled tool given a model-supplied input map.
 *
 * Returns `{ argv }` on success or `{ error }` with a human-readable message.
 *
 * Argv shape (all tokens are literal strings, no shell interpretation):
 *   [...cmd, ...flagPairs, ...fixedFlags, '--', ...positionalValues]
 *
 * Notes:
 *   - Boolean flags emit only the flag name (no value) when true; they are
 *     omitted when false/undefined.
 *   - Positional args are separated from flags with `--` only when positionals
 *     are non-empty.
 *   - executorOnly keys are silently skipped.
 *   - `fixedFlags` are always appended before positionals.
 */
export function buildArgv(
  tool: CompiledTool,
  input: Readonly<Record<string, unknown>>,
): { argv: string[] } | { error: string } {
  const flags: string[] = [];
  const positionalValues: string[] = [];

  // Check required keys
  for (const key of tool.requiredKeys) {
    if (input[key] === undefined || input[key] === null) {
      return { error: `Required argument '${key}' was not provided.` };
    }
  }

  // Emit flag-style args
  for (const [key, flagName] of Object.entries(tool.flagMap)) {
    const raw = input[key];
    if (raw === undefined || raw === null) continue;

    const schema = tool.inputSchema.properties[key];
    if (schema?.type === 'boolean') {
      if (raw === true) flags.push(flagName);
      // false → omit
    } else {
      flags.push(flagName, String(raw));
    }
  }

  // Emit positional args in order. Once an optional positional is omitted, no
  // later positional may be supplied: it would shift into the omitted slot.
  let omitted: string | undefined;
  for (const key of tool.positionalOrder) {
    const raw = input[key];
    if (raw === undefined || raw === null) {
      // Required check already fired above; optional positionals are skipped.
      omitted ??= key;
      continue;
    }
    if (omitted !== undefined) {
      return { error: `Positional argument '${key}' requires '${omitted}' to be provided.` };
    }
    positionalValues.push(String(raw));
  }

  const argv: string[] = [
    ...tool.cmd,
    ...flags,
    ...tool.fixedFlags,
    ...(positionalValues.length > 0 ? ['--', ...positionalValues] : []),
  ];

  return { argv };
}
