/**
 * Pause-card fallback hint line.
 *
 * When a usage-limit pause fires AND a fallback model is configured AND the
 * session is not already on that fallback, one additional line is shown
 * telling the user what they can do. The automatic switch could not fire
 * (work was already in progress for the turn), so the instruction must be
 * accurate: `/retry` replays on the CURRENT model — the user must switch
 * first.
 *
 * Returns `undefined` when no hint applies (no fallback configured, or
 * already on the fallback).
 *
 * @module cli/render/fallback-hint
 */

import { getConfiguredFallbackModel } from '../../agent/session/fallback-model.js';
import { unavailableModelReason } from '../../agent/session/unavailable-model.js';
import { resolveModelId } from '../../agent/session/model-resolution.js';
import { palette } from '../palette.js';

/**
 * Build the one-line fallback hint, or return `undefined` when none applies.
 *
 * @param currentModel - The model the session is currently on (stats.model).
 */
export function buildFallbackHint(currentModel: string): string | undefined {
  const fallback = getConfiguredFallbackModel();
  if (!fallback) return undefined;
  // stats.model may already be a concrete ID while config retains an alias.
  if (resolveModelId(fallback) === resolveModelId(currentModel)) return undefined;
  const unavailable = unavailableModelReason(fallback);
  if (unavailable !== undefined) return palette.dim(`  Fallback not used. ${unavailable}`);
  return (
    palette.dim(`  Fallback ${palette.brand(fallback)} is configured. `) +
    palette.dim(`Run ${palette.brand('/model ' + fallback)}, then ${palette.brand('/retry')}.`)
  );
}
