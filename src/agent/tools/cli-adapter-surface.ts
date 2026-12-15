/**
 * Dynamic CLI schemas for provider surfaces and top-level allowlists. Keep
 * manifest-generated names out of the static builtin schema barrel.
 *
 * @module agent/tools/cli-adapter-surface
 */

import { gmailEnabled, gmailSendEnabled } from '../../gmail/policy.js';
import { GMAIL_MANIFEST } from './cli-adapter/manifests/gmail.js';
import { buildCliToolSchemas } from './cli-adapter/schema-builder.js';
import type { AnthropicToolDef } from './types.js';

export { gmailEnabled as isGmailEnabled };

const schemas = buildCliToolSchemas(GMAIL_MANIFEST);
const readSchemas = buildCliToolSchemas({
  ...GMAIL_MANIFEST,
  entries: GMAIL_MANIFEST.entries.filter(entry => entry.risk === 'read'),
});

/** Cache only static definitions. Recheck policy every time the surface is built. */
export function cliAdapterSchemas(): AnthropicToolDef[] {
  if (!gmailEnabled()) return [];
  return gmailSendEnabled() ? [...schemas] : [...readSchemas];
}

export function cliAdapterToolNames(): string[] {
  return cliAdapterSchemas().map((schema) => schema.name);
}
