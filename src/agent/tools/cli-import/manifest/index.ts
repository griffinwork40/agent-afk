/**
 * Public API for the CLI-import manifest layer.
 *
 * Usage:
 *   import { validateManifest, compileManifest, buildArgv } from './manifest/index.js';
 *
 * Typical flow:
 *   1. Parse raw JSON (JSON.parse or equivalent).
 *   2. `validateManifest(raw)` — structural + semantic validation.
 *   3. `compileManifest(result.manifest)` — produce CompiledTool[].
 *   4. At runtime: `buildArgv(tool, input)` — build exact subprocess argv.
 *
 * @module agent/tools/cli-import/manifest
 */

export type {
  SchemaVersion,
  ArgType,
  RiskLevel,
  OutputMode,
  NumericRange,
  LengthConstraint,
  ArgDef,
  ManifestEntry,
  CliImportManifest,
} from './types.js';

export {
  SCHEMA_VERSION,
  MAX_TOOL_NAME_LEN,
  MAX_DISPLAY_NAME_LEN,
  MAX_NAMESPACE_LEN,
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

export type {
  ValidationResult,
  ValidationFailure,
  ValidateOutcome,
} from './validate.js';

export { validateManifest } from './validate.js';

export type {
  CompiledArgSchema,
  CompiledInputSchema,
  CompiledTool,
  CompileSuccess,
  CompileFailure,
  CompileOutcome,
} from './compiler.js';

export { compileManifest, buildArgv } from './compiler.js';
