import type { ToolHandler } from '../types.js';
import { createCliToolHandlers } from './handler-factory.js';
import { buildCliToolSchemas } from './schema-builder.js';
import type { CliAdapter } from './types.js';

/** Compile static definitions once, but never cache the operator's opt-in. */
export function createCliAdapterRegistry(adapters: readonly CliAdapter[]) {
  const names = new Set<string>();
  const groups = adapters.map(({ manifest, driver }) => {
    for (const { name } of manifest.entries) {
      if (names.has(name)) throw new Error(`Duplicate CLI tool name: ${name}`);
      names.add(name);
    }
    return {
      driver,
      schemas: buildCliToolSchemas(manifest),
      handlers: createCliToolHandlers(manifest, driver),
    };
  });

  const enabled = () => groups.filter(group => group.driver.isEnabled());
  const schemas = () => enabled().flatMap(group => group.schemas);
  return {
    schemas,
    toolNames: () => schemas().map(schema => schema.name),
    handlers: () => new Map<string, ToolHandler>(enabled().flatMap(group => [...group.handlers])),
  };
}
