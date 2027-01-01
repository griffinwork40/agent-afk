/**
 * Fact-recall env vars: a contiguous slice of `ENV_REGISTRY`.
 *
 * Extracted as a standalone file following the env.episode.ts precedent.
 * `env.ts` spreads this into `ENV_REGISTRY`.
 *
 * Contract: data only. Never read `process.env` here; `EnvVarMeta` is
 * imported as a type only so there is no runtime cycle.
 *
 * @module config/env.fact-recall
 */

import type { EnvVarMeta } from './env.js';

export const FACT_RECALL_ENV_REGISTRY = [
  {
    name: 'AFK_FACT_RECALL',
    description:
      'Enable automatic project-fact recall at session start. When set to 1, ' +
      'stored facts whose content matches the current project name (the main ' +
      'checkout\'s folder name, also from a worktree or subfolder; outside git, ' +
      'the current folder\'s name) are surfaced as a <project-recall> block in the system prompt ' +
      '(up to 10 facts, capped at ~800 tokens). Episode-category facts are ' +
      'excluded — those are handled by AFK_EPISODE_RECALL. Off by default — ' +
      'opt in once the fact archive has accumulated project-specific facts ' +
      'worth surfacing at session start.',
    type: 'boolean',
    required: false,
    default: '0',
    example: '1',
    category: 'misc',
  },
] as const satisfies readonly EnvVarMeta[];
