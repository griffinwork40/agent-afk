/**
 * Core type definitions for the generic CLI adapter layer.
 *
 * A `CliToolManifest` is a declarative description of a set of CLI-backed
 * tools. The adapter layer converts manifests into `AnthropicToolDef` schemas
 * and `ToolHandler` functions — no per-tool boilerplate required.
 *
 * @module agent/tools/cli-adapter/types
 */

import type { ToolResult } from '../../providers/shared/tool-result.js';

/**
 * Risk level for a CLI tool operation.
 *
 * - `read`  — idempotent, no side-effects; concurrency-safe.
 * - `write` — mutates local state; not concurrency-safe.
 * - `send`  — irreversible external action; subject to driver policy.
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
   * Consumed directly by the driver (e.g. to select a subcommand) rather
   * than emitted as a flag or positional.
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
}

/** Runs only the bound binary with executor-controlled limits. Rejects on failure. */
export type CliInvoke = (argv: string[], authorize?: () => boolean) => Promise<string>;

interface CliDriverBase {
  /** Checked when building the surface and again on invocation. */
  isEnabled(): boolean;
  isVisible?(entry: CliToolManifestEntry): boolean;
  resolveBinary(): string;
  childEnv?(): NodeJS.ProcessEnv;
  binaryHint?: string;
}

interface SingleCommandDriver extends CliDriverBase {
  /** Validate CLI-specific policy and return a complete argument vector or deny. */
  buildArgs(entry: CliToolManifestEntry, input: Record<string, unknown>):
    { argv: string[] } | { error: string };
  parseOutput(stdout: string, entry: CliToolManifestEntry): string;
}

/** Trusted drivers needing fan-out or custom diagnostics must sanitize child errors. */
interface OrchestratingDriver extends CliDriverBase {
  execute(entry: CliToolManifestEntry, input: Record<string, unknown>, invoke: CliInvoke, signal: AbortSignal): Promise<ToolResult>;
}

export type CliDriver = SingleCommandDriver | OrchestratingDriver;

export interface CliAdapter {
  manifest: CliToolManifest;
  driver: CliDriver;
}
