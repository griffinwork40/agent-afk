import type { AgentSession } from '../session.js';
import type { AgentModelInput } from '../types.js';
import type { SessionStats } from '../../cli/slash/types.js';
import { isValidModelArg } from '../session/model-validate.js';
import { MODEL_ALIASES_HINT } from '../session/model-slots.js';
import { unavailableModelReason } from '../session/unavailable-model.js';

export type SetSessionModelResult =
  | { ok: true; model: AgentModelInput }
  | { ok: false; message: string };

/** Validates before provider mutation; provider errors leave stats unchanged. */
export async function setSessionModel(
  session: Pick<AgentSession, 'setModel'>,
  stats: SessionStats,
  target: string,
  /** The session's `--provider` value, when set: it decides where the model goes. */
  explicitProvider?: string,
): Promise<SetSessionModelResult> {
  // Preserve the REPL's historical normalization for aliases AND full IDs.
  // Tradeoff: case-sensitive wire IDs (e.g. HuggingFace names) are lowercased;
  // changing that binding behavior requires a separate compatibility decision.
  const model = target.trim().toLowerCase();
  if (!isValidModelArg(model)) {
    return { ok: false, message: `Unknown model: ${model}. Aliases: ${MODEL_ALIASES_HINT.join(', ')}  (or a full model id)` };
  }
  const unavailable = unavailableModelReason(model, undefined, explicitProvider ? { explicit: explicitProvider } : undefined);
  if (unavailable) return { ok: false, message: unavailable };
  await session.setModel(model as AgentModelInput);
  stats.model = model as AgentModelInput;
  return { ok: true, model: stats.model };
}
