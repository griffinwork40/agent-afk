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
    const handlers = createCliToolHandlers(manifest, driver);
    const tools = buildCliToolSchemas(manifest).map((schema, index) => ({
      entry: manifest.entries[index]!, schema, handler: handlers.get(schema.name)!,
    }));
    return { driver, tools };
  });

  const enabled = () => groups.flatMap(({ driver, tools }) => driver.isEnabled()
    ? tools.filter(({ entry }) => driver.isVisible?.(entry) ?? true)
    : []);
  const schemas = () => enabled().map(tool => tool.schema);
  return {
    schemas,
    toolNames: () => schemas().map(schema => schema.name),
    handlers: () => new Map<string, ToolHandler>(enabled().map(({ schema, handler }) => [schema.name, handler])),
  };
}
