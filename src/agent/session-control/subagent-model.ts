/**
 * Validate and apply a default-subagent-model switch (mid-session).
 * Analogous to setSessionModel for the parent model, but only mutates
 * the executor policy — no provider swap needed.
 */
import type { AgentModelInput } from '../types.js';
import type { SessionStats } from '../../cli/slash/types.js';
import { isValidModelArg } from '../session/model-validate.js';
import { MODEL_ALIASES_HINT } from '../session/model-slots.js';
import { unavailableModelReason } from '../session/unavailable-model.js';

export type SetDefaultSubagentModelResult =
  | { ok: true; model: AgentModelInput }
  | { ok: false; message: string };

export function setDefaultSubagentModel(
  stats: SessionStats,
  broadcastToExecutors: (model: AgentModelInput) => void,
  target: string,
): SetDefaultSubagentModelResult {
  // Preserve the REPL's historical normalization for aliases AND full IDs.
  const model = target.trim().toLowerCase();
  if (!isValidModelArg(model)) {
    return {
      ok: false,
      message: `Unknown model. Aliases: ${MODEL_ALIASES_HINT.join(', ')}  (or a full model id)`,
    };
  }
  const unavailable = unavailableModelReason(model);
  if (unavailable) return { ok: false, message: unavailable };
  broadcastToExecutors(model as AgentModelInput);
  stats.defaultSubagentModel = model as AgentModelInput;
  return { ok: true, model: model as AgentModelInput };
}
