import type { ToolHandler } from '../types.js';
import type { CliDriver, CliToolManifest, CliToolManifestEntry } from './types.js';
import { executeCliTool } from './executor.js';

function createHandlerForEntry(entry: CliToolManifestEntry, driver: CliDriver): ToolHandler {
  return async (input, signal) => {
    const rec = typeof input === 'object' && input !== null && !Array.isArray(input)
      ? input as Record<string, unknown>
      : {};

    for (const [key, def] of Object.entries(entry.args)) {
      if (!def.required) continue;
      const value = rec[key];
      if (value === undefined || value === null || value === '') {
        return { content: `Required argument '${key}' is missing or empty.`, isError: true };
      }
    }
    return executeCliTool(driver, entry, rec, signal);
  };
}

export function createCliToolHandlers(manifest: CliToolManifest, driver: CliDriver): Map<string, ToolHandler> {
  return new Map(manifest.entries.map(entry => [entry.name, createHandlerForEntry(entry, driver)]));
}
