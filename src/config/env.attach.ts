/**
 * REPL attach-server env vars: a contiguous slice of `ENV_REGISTRY`, spliced
 * in through `env.session-storage.ts` (env.ts is grandfathered over the size
 * ceiling).
 *
 * Contract: data only. Never read `process.env` here.
 *
 * @module config/env.attach
 */

import type { EnvVarMeta } from './env.js';

export const ATTACH_ENV_REGISTRY = [
  {
    name: 'AFK_REPL_ATTACH',
    description:
      'Set to 0 to stop the interactive REPL from listening on its per-session local attach ' +
      'socket. By default every REPL accepts same-user clients such as `afk web`, which can ' +
      'watch the live session and send, queue, or interrupt messages as if typed at the prompt.',
    type: 'boolean',
    required: false,
    example: '0',
    category: 'process',
  },
] as const satisfies readonly EnvVarMeta[];
