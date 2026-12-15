/**
 * Portable, versioned manifest types for the CLI-import layer.
 *
 * A `CliImportManifest` is a self-contained JSON document that fully describes
 * one family of CLI-backed tools. It is decoupled from any provider API —
 * the compiler (`compiler.ts`) converts it to provider-neutral `CompiledTool`
 * objects from which any consumer can produce its own wire schema.
 *
 * Design constraints (B-lane, #5775):
 *   - `schemaVersion` is required and must equal `1`. Future versions are a
 *     breaking change gated by a new lane.
 *   - All string length bounds are explicit. No field may be unbounded.
 *   - Unknown top-level fields are rejected (open objects are unsafe).
 *   - No executable templates: `fixedFlags` values are literal string tokens,
 *     not shell fragments. The compiler rejects values containing shell
 *     metacharacters.
 *   - Enum lists must be non-empty and all-distinct when present.
 *   - Flag names must start with `--` (long form only); single-dash forms are
 *     ambiguous in combination arguments and are rejected.
 *   - Positional order is explicit (the `order` field), never inferred from
 *     key iteration order (which is non-deterministic across engines).
 *   - Descriptions have a hard upper bound of 1024 characters; tool names have
 *     an upper bound of 64 characters.
 *
 * @module agent/tools/cli-import/manifest/types
 */

// ── Schema version ──────────────────────────────────────────────────────────

/** The only currently-supported schema version. */
export const SCHEMA_VERSION = 1 as const;
export type SchemaVersion = typeof SCHEMA_VERSION;

// ── Bounds ──────────────────────────────────────────────────────────────────

/** Maximum length for a tool name (characters). */
export const MAX_TOOL_NAME_LEN = 64;
/** Maximum length for a display name (characters). */
export const MAX_DISPLAY_NAME_LEN = 128;
/** Maximum length for a namespace (characters). */
export const MAX_NAMESPACE_LEN = 48;
/** Maximum length for any description field (characters). */
export const MAX_DESCRIPTION_LEN = 1024;
/** Maximum length for a fixed-flag token (characters). */
export const MAX_FLAG_TOKEN_LEN = 128;
/** Maximum number of fixed flags per entry. */
export const MAX_FIXED_FLAGS = 16;
/** Maximum number of args per entry. */
export const MAX_ARGS_PER_ENTRY = 32;
/** Maximum number of entries per manifest. */
export const MAX_ENTRIES = 64;
/** Maximum number of enum values per arg. */
export const MAX_ENUM_VALUES = 64;
/** Maximum length of a single enum value (characters). */
export const MAX_ENUM_VALUE_LEN = 256;
/** Maximum length of a string arg value at compile/validation time. */
export const MAX_STRING_DEFAULT_LEN = 512;
/** Maximum number of command tokens. */
export const MAX_CMD_TOKENS = 8;
/** Maximum length of a single command token. */
export const MAX_CMD_TOKEN_LEN = 64;

// ── Primitives ──────────────────────────────────────────────────────────────

/**
 * JSON-Schema-compatible primitive type tag.
 */
export type ArgType = 'string' | 'number' | 'integer' | 'boolean';

/**
 * Advisory risk level for an operation. This is informational only — it does
 * not constitute an authorisation decision.
 *
 * - `read`  — idempotent, no side-effects.
 * - `write` — mutates local state.
 * - `send`  — irreversible external action.
 */
export type RiskLevel = 'read' | 'write' | 'send';

/**
 * Output format hint emitted by the tool. The runtime uses this to decide
 * how to present raw bytes to the model.
 *
 * - `json`   — structured JSON object; the runtime may pretty-print.
 * - `jsonl`  — newline-delimited JSON records.
 * - `text`   — plain text; no transformation.
 */
export type OutputMode = 'json' | 'jsonl' | 'text';

// ── Arg constraints ─────────────────────────────────────────────────────────

/**
 * Numeric range constraint. At least one of `min` / `max` must be present.
 * Both are inclusive.
 */
export interface NumericRange {
  readonly min?: number;
  readonly max?: number;
}

/**
 * String length constraint. At least one of `minLength` / `maxLength` must be
 * present. Both are inclusive.
 */
export interface LengthConstraint {
  readonly minLength?: number;
  readonly maxLength?: number;
}

// ── Arg definition ──────────────────────────────────────────────────────────

/**
 * Describes one parameter that a CLI tool accepts.
 *
 * Exactly one of `positional` or `flag` must be set (not both, not neither),
 * unless `executorOnly` is true in which case both must be absent.
 */
export interface ArgDef {
  /** JSON Schema primitive type. */
  readonly type: ArgType;
  /**
   * Human-readable description (≤ MAX_DESCRIPTION_LEN chars).
   * Optional but strongly recommended.
   */
  readonly description?: string;
  /** Whether the model must supply this argument. */
  readonly required: boolean;
  /**
   * When present, this arg is emitted as a positional. The value is the
   * zero-based index in the positional list. Must be unique within an entry.
   * Mutually exclusive with `flag`.
   */
  readonly positional?: number;
  /**
   * Long-form flag (must start with `--`, e.g. `'--max-results'`).
   * Mutually exclusive with `positional`.
   */
  readonly flag?: string;
  /**
   * When true, this arg is consumed by the executor layer and must NOT be
   * forwarded to argv. Must have no `flag` and no `positional`.
   */
  readonly executorOnly?: boolean;
  /** Default value. Must satisfy any `enum` / `range` / `length` constraints. */
  readonly default?: string | number | boolean;
  /**
   * Exhaustive set of allowed string values. When present the list must be
   * non-empty, all values distinct, and ≤ MAX_ENUM_VALUES entries each
   * ≤ MAX_ENUM_VALUE_LEN chars.
   */
  readonly enum?: readonly string[];
  /**
   * Numeric range (inclusive). Valid only when `type` is `'number'` or
   * `'integer'`.
   */
  readonly range?: NumericRange;
  /**
   * String length constraint. Valid only when `type` is `'string'`.
   */
  readonly length?: LengthConstraint;
}

// ── Manifest entry ──────────────────────────────────────────────────────────

/**
 * One tool within a manifest.
 */
export interface ManifestEntry {
  /**
   * Tool name as registered with the provider (e.g. `'imsg_send'`).
   * Must match `/^[a-z][a-z0-9_]{0,63}$/` and be unique within the manifest.
   * The compiler prepends the namespace so callers must NOT include it here.
   */
  readonly name: string;
  /**
   * Human-readable display name (≤ MAX_DISPLAY_NAME_LEN chars).
   * Used in consent UI; not sent to providers.
   */
  readonly displayName: string;
  /** Model-facing description (≤ MAX_DESCRIPTION_LEN chars). */
  readonly description: string;
  /**
   * Subcommand tokens appended after the binary (e.g. `['messages', 'send']`).
   * Each token must be a plain identifier or flag; no shell metacharacters.
   * 1–MAX_CMD_TOKENS entries, each ≤ MAX_CMD_TOKEN_LEN chars.
   */
  readonly cmd: readonly string[];
  /** Advisory risk level. */
  readonly risk: RiskLevel;
  /**
   * Output format produced by this tool. The runtime uses this to handle
   * raw CLI output correctly.
   */
  readonly outputMode: OutputMode;
  /**
   * Flags unconditionally appended to every invocation. Each must be a
   * valid long-form flag or `--flag=value` token; no shell metacharacters.
   * ≤ MAX_FIXED_FLAGS entries, each ≤ MAX_FLAG_TOKEN_LEN chars.
   */
  readonly fixedFlags: readonly string[];
  /**
   * Named parameters, keyed by the JSON Schema property name.
   * ≤ MAX_ARGS_PER_ENTRY entries.
   */
  readonly args: Readonly<Record<string, ArgDef>>;
}

// ── Top-level manifest ──────────────────────────────────────────────────────

/**
 * A portable, versioned manifest describing a family of CLI-backed tools.
 *
 * This is the canonical serialisation format. It may be written to disk,
 * embedded in source, or transmitted between hosts. It is not a live object —
 * the compiler validates and converts it to `CompiledTool[]`.
 */
export interface CliImportManifest {
  /**
   * Schema version. Must equal `SCHEMA_VERSION` (currently `1`).
   * Future incompatible changes must increment this.
   */
  readonly schemaVersion: SchemaVersion;
  /**
   * Namespace prefix prepended to every tool name (e.g. `'imsg'`).
   * Must match `/^[a-z][a-z0-9_]{0,47}$/`.
   * The resulting name `<namespace>_<entry.name>` must remain ≤ MAX_TOOL_NAME_LEN.
   */
  readonly namespace: string;
  /**
   * Human-readable display name for the CLI family (e.g. `'iMessage'`).
   * ≤ MAX_DISPLAY_NAME_LEN chars.
   */
  readonly displayName: string;
  /**
   * Description of the CLI family (≤ MAX_DESCRIPTION_LEN chars).
   */
  readonly description: string;
  /**
   * Default binary path. Must be an absolute path. The runtime may override
   * this via environment variables; the manifest value is the fallback.
   */
  readonly defaultBinary: string;
  /** Tool entries. 1–MAX_ENTRIES entries. */
  readonly entries: readonly ManifestEntry[];
}
