/**
 * Hosted-mode env vars (JWT auth, user store path).
 * A contiguous slice of `ENV_REGISTRY`.
 *
 * Extracted as a sub-module so `env.ts` stays within the 350-code-line ceiling.
 * `env.ts` spreads this tuple into `ENV_REGISTRY` under the hosted-mode section.
 *
 * Contract: data only. Never reads `process.env` — the single read-point stays
 * `env.ts`, enforced by `pnpm audit:env:check`. Imports `EnvVarMeta` as a type.
 *
 * @module config/env.hosted
 */

import type { EnvVarMeta } from './env.js';

export const HOSTED_ENV_REGISTRY = [
  // ── JWT auth (hosted mode) ────────────────────────────────────────────────
  {
    name: 'AFK_JWT_SECRET',
    description:
      'JWT signing secret for the hosted `afk serve` surface. ' +
      'When set, POST /auth/signup, /auth/login, and /auth/refresh are enabled, ' +
      'and both REST /api/* and WebSocket upgrade accept JWTs in addition to the ' +
      'existing bearer token. When unset, JWT auth is disabled and the server ' +
      'falls back to bearer-only mode (the default for local `afk web`).',
    type: 'string',
    required: false,
    category: 'auth',
    secret: true,
  },
  // ── User store path (hosted mode) ─────────────────────────────────────────
  {
    name: 'AFK_USER_STORE_PATH',
    description:
      'Override the default path for the hosted-mode JSON user store ' +
      '(default: <AFK_STATE_DIR>/users.json). Useful for running multiple ' +
      'isolated `afk serve` instances on the same machine.',
    type: 'string',
    required: false,
    category: 'paths',
  },
] as const satisfies readonly EnvVarMeta[];
