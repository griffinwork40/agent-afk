/**
 * Core type definitions for the generic CLI adapter layer.
 *
 * A `CliToolManifest` is a declarative description of a set of CLI-backed
 * tools: tool names, descriptions, subcommands and parameter schemas. A
 * `CliDriver` owns everything specific to one binary: where it lives, when it
 * is enabled, CLI-specific validation and policy, extra argv, and how stdout
 * is parsed. A `CliToolBinding` pairs one manifest with one driver; the
 * registry of bindings is the single source for advertised schemas, allowed
 * tool names and handlers.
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
   * When true, this argument is consumed by the driver (e.g. to select a
   * subcommand) and must NOT be forwarded to `buildArgv`. It has neither a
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
  /**
   * Risk level — controls concurrency-safety and the advertised risk class.
   * Send gating for `send` entries is the driver's policy, not the executor's.
   */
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
 * A complete manifest describing a family of CLI-backed tools. Binary
 * resolution lives on the paired `CliDriver`, not here.
 */
export interface CliToolManifest {
  /** Entries, one per tool. */
  entries: CliToolManifestEntry[];
}

/**
 * What a driver contributes to one invocation after its checks pass.
 * Final argv: `[...cmd, ...entry.forcedFlags, ...extraArgs, ...manifestArgv]`.
 */
export interface CliInvocation {
  /** Subcommand segments; usually `entry.cmd`, but a driver may reroute. */
  cmd: readonly string[];
  /** Driver-owned flags inserted after the forced flags (e.g. `--account x`). */
  extraArgs: readonly string[];
}

/** Result of `CliDriver.prepare`: an invocation, or a refusal that never spawns. */
export type CliPrepareResult =
  | { ok: true; invocation: CliInvocation }
  | { ok: false; error: string };

/**
 * Contract: the per-binary half of a CLI adapter. The shared executor owns
 * shell-free spawning, cancellation, timeouts, output caps and common error
 * handling, and never reads CLI-specific env vars; everything else that
 * varies by binary goes through this interface.
 */
export interface CliDriver {
  /** Short display name used in generic error text (e.g. `'gog'`). */
  readonly displayName: string;
  /** Live opt-in gate. Disabled drivers advertise nothing and refuse calls. */
  isEnabled(): boolean;
  /** Absolute path of the binary to spawn. Read per call. */
  resolveBinary(): string;
  /** Appended to the binary-not-found error (e.g. `'Set AFK_GOG_BIN to override.'`). */
  readonly binaryHint: string;
  /** Appended to the refusal returned when a call reaches a disabled driver. */
  readonly enableHint: string;
  /**
   * Argument keys the driver resolves itself. They are skipped by the generic
   * required-arg check and by manifest argv building.
   */
  readonly driverArgs: readonly string[];
  /** Per-invocation timeout override in ms; the executor default applies when absent. */
  readonly timeoutMs?: number;
  /**
   * CLI-specific validation, policy and argv shaping. Returning `ok: false`
   * guarantees no process is spawned.
   */
  prepare(entry: CliToolManifestEntry, input: Record<string, unknown>): CliPrepareResult;
  /** Turn trimmed stdout into model-facing text. The executor applies the output cap. */
  parseOutput(stdout: string): string;
}

/** One manifest paired with the driver that executes it. */
export interface CliToolBinding {
  readonly manifest: CliToolManifest;
  readonly driver: CliDriver;
}
