/**
 * CLI-adapter surface — dynamically-built tool schemas for CLI-backed tools.
 *
 * Returns the schemas of every enabled binding in `CLI_TOOL_REGISTRY`
 * (cli-adapter/registry.ts). Injected into provider schema lists by
 * `buildProviderSchemas` (both Anthropic and OpenAI-compatible providers),
 * mirroring the `readOnlyGitSchemas()` / `desktopSchemas()` pattern.
 *
 * Gating is per driver and read live per call. The gog driver is enabled only
 * when `AFK_GOG_BIN` is set, following the same opt-in pattern as
 * `desktopSchemas()` / `AFK_DESKTOP_ENABLED`, so sessions that have not
 * configured a CLI keep a byte-identical default tool surface.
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
import { enabledCliToolSchemas } from './cli-adapter/registry.js';
import { isGogEnabled } from './cli-adapter/drivers/gog.js';

/**
 * True when `AFK_GOG_BIN` is set to a non-empty value, i.e. the Gmail tools
 * are opted in. `getGogBinPath()` falls back to `/opt/homebrew/bin/gog` when
 * unset, so the binary may exist even when this returns `false`; the gate is
 * intentional and the executor refuses calls to a disabled driver.
 */
export function isGmailEnabled(): boolean {
  return isGogEnabled();
}

/**
 * Returns the schemas of every enabled CLI-adapter binding, or `[]` when none
 * is enabled (default surface byte-identical). Appended by
 * `buildProviderSchemas` after the builtin tail.
 */
export function cliAdapterSchemas(): AnthropicToolDef[] {
  return enabledCliToolSchemas();
}

/** Tool names for top-level allowlists, gated identically to the advertised schemas. */
export function cliAdapterToolNames(): string[] {
  return cliAdapterSchemas().map((schema) => schema.name);
}
