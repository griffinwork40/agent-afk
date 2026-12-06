/**
 * CLI-adapter surface — dynamically-built tool schemas for CLI-backed tools.
 *
 * Returns the Gmail tool schemas built from GMAIL_MANIFEST. Injected into
 * provider schema lists by `buildProviderSchemas` (both Anthropic and
 * OpenAI-compatible providers), mirroring the `readOnlyGitSchemas()` /
 * `desktopSchemas()` pattern.
 *
 * The schemas are built once at import time and cached. The manifest is
 * static, so there is no per-call cost.
 *
 * NOTE: these schemas are NOT included in `builtinToolSchemas` or
 * `ALL_TOOL_SCHEMAS` in schemas.ts. The static-analysis docs-coverage scanner
 * requires tool `name` fields to be string literals or same-file top-level
 * consts. The CLI adapter generates names from manifest data at runtime, so
 * they must be excluded from the static barrel.
 *
 * @module agent/tools/cli-adapter-surface
 */

import type { AnthropicToolDef } from './types.js';
import { buildCliToolSchemas } from './cli-adapter/schema-builder.js';
import { GMAIL_MANIFEST } from './cli-adapter/manifests/gmail.js';

/** Cached Gmail schemas built from GMAIL_MANIFEST at module load. */
const _gmailSchemas: readonly AnthropicToolDef[] = buildCliToolSchemas(GMAIL_MANIFEST);

/**
 * Returns the CLI-adapter tool schemas (Gmail tools). Always non-empty.
 * Appended by `buildProviderSchemas` after the builtin tail.
 */
export function cliAdapterSchemas(): AnthropicToolDef[] {
  return [..._gmailSchemas];
}
