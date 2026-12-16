/**
 * Persistent-mode (`/persistent`) limits: a contiguous slice of `ENV_REGISTRY`.
 *
 * Contract: data only. Never reads `process.env`; no var here can turn the
 * mode ON — it is only switched on per session with `/persistent on`.
 *
 * @module config/env.persistent
 */

import type { EnvVarMeta } from './env.js';

export const PERSISTENT_ENV_REGISTRY = [
  {
    name: 'AFK_PERSISTENT_DEFAULT_HOURS',
    description: 'Default per-turn duration (hours) for `/persistent on` when no duration is given. Clamped to AFK_PERSISTENT_MAX_HOURS.',
    type: 'number',
    required: false,
    default: '4',
    example: '2',
    category: 'model',
  },
  {
    name: 'AFK_PERSISTENT_MAX_HOURS',
    description: 'Upper bound (hours) on the per-turn duration accepted by `/persistent on`.',
    type: 'number',
    required: false,
    default: '24',
    example: '12',
    category: 'model',
  },
  {
    name: 'AFK_PERSISTENT_MAX_CONTINUATIONS',
    description: 'Maximum persistent-mode continuation nudges per user turn. Counted separately from the Stop-hook continuation cap.',
    type: 'number',
    required: false,
    default: '50',
    example: '20',
    category: 'model',
  },
  {
    name: 'AFK_PERSISTENT_MAX_USD',
    description: 'Per-turn spend cap (USD) after which persistent mode stops asking the model to continue.',
    type: 'number',
    required: false,
    default: '25',
    example: '10',
    category: 'model',
  },
] as const satisfies readonly EnvVarMeta[];
