/**
 * Top-level automatic context compaction env vars: a contiguous slice of
 * `ENV_REGISTRY`. Consumed by `resolveTopLevelAutoCompact()`
 * (src/cli/config/auto-compact.ts), which every top-level surface uses.
 *
 * Contract: this file declares data only. It must never read `process.env`
 * (the single read-point stays `env.ts`), and it imports `EnvVarMeta` as a
 * type only so there is no runtime cycle.
 *
 * @module config/env.auto-compact
 */

import type { EnvVarMeta } from './env.js';

export const AUTO_COMPACT_ENV_REGISTRY = [
  {
    name: 'AFK_AUTO_COMPACT',
    description:
      'Automatic context compaction for top-level sessions (REPL, afk chat, Telegram, daemon, web, ACP). ' +
      'On by default. Set to 0/false/no/off to disable, or 1/true/yes/on to force it on over a config-file ' +
      '`autoCompact.enabled: false`. Overrides afk.config.json `autoCompact.enabled`. Unrecognized values ' +
      'are ignored. Subagent forks are unaffected (they never auto-compact unless resumed as a continuation).',
    type: 'boolean',
    required: false,
    default: '1',
    example: '0',
    category: 'model',
  },
  {
    name: 'AFK_AUTO_COMPACT_THRESHOLD',
    description:
      'Fraction (exclusive 0-1) of the model\'s compaction budget left after the session\'s fixed footprint (system prompt, tools) at which top-level sessions auto-compact. ' +
      'Default 0.45. Overrides afk.config.json `autoCompact.threshold`. Out-of-range or non-numeric values ' +
      'are ignored (the config value, then the default, applies). The provider still caps the threshold at ' +
      'the model\'s safe output-headroom limit.',
    type: 'number',
    required: false,
    default: '0.45',
    example: '0.6',
    category: 'model',
  },
] as const satisfies readonly EnvVarMeta[];
