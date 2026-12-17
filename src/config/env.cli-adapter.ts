/**
 * CLI-adapter env vars: a contiguous slice of `ENV_REGISTRY`.
 *
 * Extracted from `env.ts` to keep that file within the 350-code-line ceiling.
 * `env.ts` spreads this tuple into `ENV_REGISTRY` at the appropriate position.
 *
 * Contract: this file declares data only. It must never read `process.env`
 * (the single read-point stays `env.ts`, enforced by `pnpm audit:env:check`),
 * and it imports `EnvVarMeta` as a type only so there is no runtime cycle.
 *
 * @module config/env.cli-adapter
 */

import type { EnvVarMeta } from './env.js';

export const CLI_ADAPTER_ENV_REGISTRY = [
  {
    name: 'AFK_CLI_IMPORTS', type: 'string', required: false, category: 'misc', default: '0',
    description: 'Set to 1 to enable reviewed user CLI imports in interactive terminal sessions. Off by default.',
  },
  {
    name: 'AFK_CLI_IMPORTS_DISABLED', type: 'string', required: false, category: 'misc', default: '0',
    description: 'Set to 1 to disable all imported CLI tools, overriding activation and local grants.',
  },
  {
    name: 'AFK_GOG_BIN',
    description: 'Absolute path to the gog CLI binary used by the Gmail adapter tools. Defaults to /opt/homebrew/bin/gog.',
    type: 'string',
    required: false,
    default: '/opt/homebrew/bin/gog',
    example: '/usr/local/bin/gog',
    category: 'misc',
  },
  {
    name: 'AFK_GMAIL_DEFAULT_ACCOUNT',
    description: 'Default Gmail account identifier used by gmail_* tools when the model does not supply an explicit account parameter.',
    type: 'string',
    required: false,
    example: 'alice@example.com',
    category: 'misc',
  },
  {
    name: 'AFK_GMAIL_ACCOUNTS',
    description: 'Comma-separated allowlist of permitted Gmail account identifiers. When set, any account value outside this list is rejected before the CLI is invoked.',
    type: 'string',
    required: false,
    example: 'alice@example.com,work@example.com',
    category: 'misc',
  },
  {
    name: 'AFK_GMAIL_NO_SEND',
    description: 'Set to 1 to block all Gmail send operations (gmail_send, gmail_reply, gmail_forward). Belt-and-suspenders companion to the default-deny posture.',
    type: 'string',
    required: false,
    example: '1',
    category: 'misc',
  },
  {
    name: 'AFK_GMAIL_ALLOW_SEND',
    description: 'Set to 1 to allow Gmail send operations (gmail_send, gmail_reply, gmail_forward). Send tools are blocked by default; this flag must be explicitly set to enable them.',
    type: 'string',
    required: false,
    example: '1',
    category: 'misc',
  },
] as const satisfies readonly EnvVarMeta[];
