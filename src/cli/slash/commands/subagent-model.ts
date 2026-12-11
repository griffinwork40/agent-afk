/**
 * /subagent-model — switch the default subagent model mid-session.
 *
 * Usage:
 *   /subagent-model           — show the current default
 *   /subagent-model <name>    — switch to a new default
 *
 * Analogous to /model but for subagent dispatches (agent, compose, skill tools).
 * Takes effect immediately — the next dispatched subagent uses the new default.
 */

import type { SlashCommand } from '../types.js';
import { palette } from '../../palette.js';
import { MODEL_ALIASES_HINT } from '../../../agent/session/model-slots.js';
import { setDefaultSubagentModel } from '../../../agent/session-control/index.js';
import { isModelAvailable } from '../../../agent/auth/model-availability.js';

export const subagentModelCmd: SlashCommand = {
  name: '/subagent-model',
  usage: '/subagent-model [local|small|medium|large|opus|sonnet|haiku|org/model]',
  summary: 'Switch the default model for subagent dispatches',
  hint:
    'Change which model is used when a dispatched subagent (agent, compose, skill) ' +
    'does not specify an explicit model. Bare `/subagent-model` shows the current default. ' +
    'Takes effect immediately — no restart needed.',
  async handler(ctx, args) {
    const target = args.trim();

    // No args → show current default.
    if (!target) {
      const current = ctx.stats.defaultSubagentModel ?? 'medium';
      ctx.out.info(`Default subagent model: ${palette.brand(String(current))}`);
      const aliasList = MODEL_ALIASES_HINT.map((alias) =>
        isModelAvailable(alias) ? alias : `${alias} (needs sign-in)`,
      ).join(', ');
      ctx.out.line(palette.dim(`  Aliases: ${aliasList}  (or any org/model id)`));
      return 'continue';
    }

    // Need the setter wired from bootstrap.
    if (!ctx.setDefaultSubagentModel) {
      ctx.out.warn('Subagent model switching is not available on this surface.');
      return 'continue';
    }

    const result = setDefaultSubagentModel(ctx.stats, ctx.setDefaultSubagentModel, target);
    if (!result.ok) {
      ctx.out.warn(result.message);
      return 'continue';
    }

    ctx.out.success(
      `Default subagent model switched to ${palette.brand(result.model)}. ` +
      `Takes effect on next dispatch.`,
    );
    return 'continue';
  },
};
