/**
 * Converts a `CliToolManifest` into an array of `AnthropicToolDef` objects
 * ready to pass as `tools` to `messages.create`.
 *
 * Each manifest entry's `args` map is converted to a JSON Schema `input_schema`
 * object. `concurrencySafe` is set to `true` for `read`-risk tools and `false`
 * for `write` / `send` tools.
 *
 * @module agent/tools/cli-adapter/schema-builder
 */

import type { AnthropicToolDef } from '../types.js';
import type { CliToolManifest, CliToolManifestEntry, CliToolArgDef } from './types.js';

/**
 * Convert a single `CliToolArgDef` into a JSON Schema property object.
 */
function argDefToJsonSchema(def: CliToolArgDef): Record<string, unknown> {
  const schema: Record<string, unknown> = { type: def.type };

  if (def.description !== undefined) {
    schema['description'] = def.description;
  }
  if (def.default !== undefined) {
    schema['default'] = def.default;
  }
  if (def.enum !== undefined && def.enum.length > 0) {
    schema['enum'] = def.enum;
  }

  return schema;
}

/**
 * Build the `input_schema` for a single manifest entry.
 */
function buildInputSchema(
  entry: CliToolManifestEntry,
): AnthropicToolDef['input_schema'] {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, def] of Object.entries(entry.args) as [string, CliToolArgDef][]) {
    properties[key] = argDefToJsonSchema(def);
    if (def.required) {
      required.push(key);
    }
  }

  const schema: AnthropicToolDef['input_schema'] = {
    type: 'object',
    properties,
  };

  if (required.length > 0) {
    schema['required'] = required;
  }

  return schema;
}

/**
 * Convert a `CliToolManifest` into an array of `AnthropicToolDef` objects.
 *
 * Rules:
 *   - `concurrencySafe: true` for `read` risk; `false` for `write` / `send`.
 *   - `category` is set to `'other'` (AFK-internal; stripped before API wire).
 *   - `riskClass` mirrors the entry risk:
 *       read  → 'safe'
 *       write → 'caution'
 *       send  → 'destructive'
 */
export function buildCliToolSchemas(manifest: CliToolManifest): AnthropicToolDef[] {
  return manifest.entries.map((entry): AnthropicToolDef => {
    const concurrencySafe = entry.risk === 'read';

    const riskClass: AnthropicToolDef['riskClass'] =
      entry.risk === 'read'
        ? 'safe'
        : entry.risk === 'write'
          ? 'caution'
          : 'destructive';

    return {
      name: entry.name,
      description: entry.description,
      input_schema: buildInputSchema(entry),
      category: 'other',
      concurrencySafe,
      riskClass,
    };
  });
}
