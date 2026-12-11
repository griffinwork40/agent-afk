/**
 * Core type definitions for the generic CLI adapter layer.
 *
 * A `CliToolManifest` is a declarative description of a set of CLI-backed
 * tools. The adapter layer converts manifests into `AnthropicToolDef` schemas
 * and `ToolHandler` functions — no per-tool boilerplate required.
 *
 * @module agent/tools/cli-adapter/types
 */

/**
 * Risk level for a CLI tool operation.
 *
 * - `read`  — idempotent, no side-effects; concurrency-safe.
 * - `write` — mutates local state; not concurrency-safe.
 * - `send`  — irreversible external action (e.g. send email); gated by env flag.
 */
export type CliToolRisk = 'read' | 'write' | 'send';

/**
 * JSON-Schema-compatible type tag for a tool argument.
 */
export type CliToolArgType = 'string' | 'number' | 'boolean';

/**
 * Describes one parameter accepted by a CLI tool.
 */
export interface CliToolArgDef {
  /** JSON Schema type. */
  type: CliToolArgType;
  /** Human-readable description surfaced in the tool schema. */
  description?: string;
  /** Whether the model must supply this argument. */
  required: boolean;
  /**
   * When true, the value is appended after `--` as a positional argument
   * rather than passed as a flag. Positional args are ordered by key name
   * within the manifest entry.
   */
  positional?: boolean;
  /**
   * CLI flag to use when emitting this arg (e.g. `'--max'`).
   * Required when `positional` is false/absent.
   */
  flag?: string;
  /**
   * When true, this argument is consumed by the executor layer (e.g. to select
   * a subcommand) and must NOT be forwarded to `buildArgv`. It has neither a
   * `flag` nor `positional: true`, so without this marker `buildArgv` would
   * return a manifest error when the model supplies a value.
   */
  executorOnly?: boolean;
  /** Default value surfaced in the JSON Schema. */
  default?: string | number | boolean;
  /** Allowed values — renders as `enum` in the JSON Schema. */
  enum?: readonly string[];
}

/**
 * One tool entry within a `CliToolManifest`.
 */
export interface CliToolManifestEntry {
  /** Tool name registered with the model (e.g. `'gmail_search'`). */
  name: string;
  /** Model-facing description. */
  description: string;
  /**
   * Argv segments that form the subcommand (e.g. `['gmail', 'search']`).
   * Prepended after the binary path.
   */
  cmd: string[];
  /** Risk level — controls concurrency-safety and send-gate checks. */
  risk: CliToolRisk;
  /**
   * Flags always appended to every invocation of this tool
   * (e.g. `['--json', '--no-input']`).
   */
  forcedFlags: string[];
  /**
   * Named parameters the model may supply, keyed by the parameter name
   * that appears in the JSON Schema.
   */
  args: Record<string, CliToolArgDef>;
}

/**
 * A complete manifest describing a family of CLI-backed tools.
 */
export interface CliToolManifest {
  /** Entries, one per tool. */
  entries: CliToolManifestEntry[];
  /**
   * Default binary path. Overridden per-session by the `getGogBinPath()`
   * helper (paths.ts) which reads `env.AFK_GOG_BIN`.
   */
  defaultBinary: string;
}
