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
 * Gating: `cliAdapterSchemas()` returns `[]` unless `AFK_GOG_BIN` is set,
 * following the same opt-in pattern as `desktopSchemas()` / `AFK_DESKTOP_ENABLED`.
 * This ensures the Gmail tools are never advertised in environments where the
 * gog binary is absent, keeping the default tool surface byte-identical to
 * before this feature for sessions that have not configured the CLI adapter.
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
import { env } from '../../config/env.js';


/** Cached Gmail schemas built from GMAIL_MANIFEST at module load. */
const _gmailSchemas: readonly AnthropicToolDef[] = buildCliToolSchemas(GMAIL_MANIFEST);

/**
 * True when `AFK_GOG_BIN` is set to a non-empty value, indicating the gog CLI
 * binary has been explicitly configured. Read live per call (mirrors
 * `isDesktopEnabled()` lazy-getter pattern so tests can mutate `process.env`).
 *
 * NOTE: `getGogBinPath()` in `paths.cli-adapter.ts` falls back to
 * `/opt/homebrew/bin/gog` when `AFK_GOG_BIN` is unset, so the binary may be
 * present even when this gate returns `false`. The gate is intentional: Gmail
 * tools are opt-in and must not be advertised unless the operator has explicitly
 * configured the binary path. Any code path that bypasses the schema layer and
 * calls `getGogBinPath()` directly should validate `isGmailEnabled()` first, or
 * accept that the fallback path may point to a non-existent binary (the executor
 * handles this via `fs.access` before spawning).
 */
export function isGmailEnabled(): boolean {
  const bin = env.AFK_GOG_BIN;
  return bin !== undefined && bin !== '';
}

/**
 * Returns the CLI-adapter tool schemas (Gmail tools) when `AFK_GOG_BIN` is
 * set, or `[]` otherwise (default surface byte-identical).
 * Appended by `buildProviderSchemas` after the builtin tail.
 */
export function cliAdapterSchemas(): AnthropicToolDef[] {
  return isGmailEnabled() ? [..._gmailSchemas] : [];
}

/** Tool names for top-level allowlists, gated identically to the advertised schemas. */
export function cliAdapterToolNames(): string[] {
  return cliAdapterSchemas().map((schema) => schema.name);

}
