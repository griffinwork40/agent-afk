/**
 * ACP server resource-cap env vars. A contiguous slice of `ENV_REGISTRY`.
 *
 * Extracted from `env.misc.ts` to keep that file within the 350-code-line ceiling.
 * `env.ts` spreads this tuple into `ENV_REGISTRY` at the appropriate position.
 *
 * Contract: this file declares data only. It must never read `process.env`
 * (the single read-point stays `env.ts`, enforced by `pnpm audit:env:check`),
 * and it imports `EnvVarMeta` as a type only so there is no runtime cycle.
 *
 * @module config/env.acp
 */

import type { EnvVarMeta } from './env.js';

export const ACP_ENV_REGISTRY = [
  // ── ACP server resource caps ──────────────────────────────────────────────
  {
    name: 'AFK_ACP_MAX_SESSIONS',
    description:
      'Maximum concurrent live sessions the ACP stdio server accepts. ' +
      'Further session/new, session/load, and session/resume requests are rejected ' +
      'with -32003 (resource exhausted) until a session is closed. ' +
      'Default: 20. Set to 0 for no limit.',
    type: 'number',
    required: false,
    default: '20',
    example: '50',
    category: 'misc',
  },
  {
    name: 'AFK_ACP_MAX_WRITE_QUEUE',
    description:
      'Maximum pending outbound writes the ACP server queues before applying ' +
      'backpressure to inbound line processing. Prevents unbounded promise ' +
      'accumulation from a slow client. Default: 64. Set to 0 for no limit.',
    type: 'number',
    required: false,
    default: '64',
    example: '128',
    category: 'misc',
  },

  // ── Goal quality gates (Phase 2a, #2194) ─────────────────────────────────
  {
    name: 'AFK_GOAL_CHECKS',
    description:
      'Colon-separated list of shell commands that must all exit 0 before a goal ' +
      'is considered complete (Phase 2a quality gates). Each command is executed in ' +
      'the session working directory via the platform shell. Commands are ' +
      'operator-trusted at the same level as all other AFK_* variables — do not set ' +
      'this to values from untrusted sources. An empty or unset value skips all checks ' +
      '(vacuously passing). Example: `pnpm test:pnpm lint` runs the test suite and ' +
      'then the linter. Commands that contain a literal colon must be expressed using ' +
      'an alternative form (limitation of the colon separator).',
    type: 'string',
    required: false,
    example: 'pnpm test:pnpm lint',
    category: 'misc',
  },
] as const satisfies readonly EnvVarMeta[];
