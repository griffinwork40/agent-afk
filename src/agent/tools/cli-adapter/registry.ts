/**
 * Registry of CLI-adapter bindings (manifest + driver pairs).
 *
 * Contract: this list is the single source for every CLI-backed tool. The
 * advertised schemas, the top-level allowed tool names and the registered
 * handlers are all derived from it, so adding a CLI is one new binding here
 * plus its manifest and driver; the shared executor does not change.
 *
 * Schemas and allowed names include only bindings whose driver is enabled
 * right now. Handlers are registered for every binding because handler maps
 * are snapshotted per dispatcher while the gate is read live; each handler
 * re-checks `driver.isEnabled()` at call time and refuses without spawning.
 *
 * @module agent/tools/cli-adapter/registry
 */

import type { AnthropicToolDef } from '../types.js';
import type { CliToolBinding, CliToolManifest } from './types.js';
import { buildCliToolSchemas } from './schema-builder.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';
import { GOG_DRIVER } from './drivers/gog.js';

export const CLI_TOOL_REGISTRY: readonly CliToolBinding[] = [
  { manifest: GMAIL_MANIFEST, driver: GOG_DRIVER },
];

/** Bindings whose driver is enabled right now (gate read live). */
export function enabledCliBindings(
  registry: readonly CliToolBinding[] = CLI_TOOL_REGISTRY,
): CliToolBinding[] {
  return registry.filter((binding) => binding.driver.isEnabled());
}

/** Manifests are static, so each one's schemas are built once and reused. */
const schemaCache = new WeakMap<CliToolManifest, readonly AnthropicToolDef[]>();

function schemasFor(manifest: CliToolManifest): readonly AnthropicToolDef[] {
  let schemas = schemaCache.get(manifest);
  if (schemas === undefined) {
    schemas = buildCliToolSchemas(manifest);
    schemaCache.set(manifest, schemas);
  }
  return schemas;
}

/** Tool schemas for every enabled binding, in registry order. */
export function enabledCliToolSchemas(
  registry: readonly CliToolBinding[] = CLI_TOOL_REGISTRY,
): AnthropicToolDef[] {
  return enabledCliBindings(registry).flatMap((binding) => [...schemasFor(binding.manifest)]);
}
