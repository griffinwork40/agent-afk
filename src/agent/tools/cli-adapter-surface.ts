// Dynamic CLI definitions stay out of the static builtin schema barrel.
import { gogDriver } from './cli-adapter/drivers/gog.js';
import { GMAIL_MANIFEST } from './cli-adapter/manifests/gmail.js';
import { createCliAdapterRegistry } from './cli-adapter/registry.js';

export { isGmailEnabled } from './cli-adapter/drivers/gog.js';

const registry = createCliAdapterRegistry([
  { manifest: GMAIL_MANIFEST, driver: gogDriver },
]);

export const cliAdapterSchemas = registry.schemas;
export const cliAdapterToolNames = registry.toolNames;
export const cliAdapterHandlers = registry.handlers;
