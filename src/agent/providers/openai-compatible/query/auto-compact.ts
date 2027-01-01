import { HookBlockedError } from '../../../../utils/errors.js';
import { debugLog } from '../../../../utils/debug.js';
import { autoCompactLimitFor } from '../../../model-limits.js';
import {
  autoCompactCooldownActive,
  contextWindowTokensUsed,
  noteAutoCompactAttempt,
  observeAutoCompactBaseline,
  resolveAutoCompactThreshold,
  safeAutoCompactThresholdFor,
  shouldAutoCompact,
} from '../../shared/auto-compact.js';
import { runCompactHistory, type CompactHandlerContext } from './compact-handler.js';
import { resolveEffectiveMaxOutputTokens } from './model-params.js';
import type { TurnDriverContext } from './turn-driver.js';

/** Shared by the normal turn boundary and recovery of already-overflowing history. */
export async function autoCompactIfNeeded(
  ctx: CompactHandlerContext & TurnDriverContext,
): Promise<'aborted' | 'skipped' | 'compacted'> {
  if (ctx.closed || !ctx.lastUsage || !ctx.abort.isIdle()) return 'skipped';
  const { config, auth } = ctx.opts;
  if (!config.autoCompact) return 'skipped';
  // Model swaps and subscription refreshes must not inherit the constructor's cap.
  const model = ctx.currentModel;
  const subscriptionPath = auth.source === 'chatgpt-oauth';
  const budget = { subscriptionPath, maxOutputTokens: resolveEffectiveMaxOutputTokens(model, config.maxOutputTokens) };
  const threshold = resolveAutoCompactThreshold(config.autoCompact, model, budget);
  const limit = autoCompactLimitFor(model, subscriptionPath);
  const used = contextWindowTokensUsed(ctx.lastUsage);
  // Threshold applies to the room above the fixed session footprint (#5890).
  const base = observeAutoCompactBaseline(ctx, used);
  const maxFraction = safeAutoCompactThresholdFor(model, budget);
  // Cooldown first, every turn: it records the post-compaction floor (#5890).
  if (threshold === undefined || autoCompactCooldownActive(ctx, used, limit, base, maxFraction)
    || !shouldAutoCompact(used, limit, threshold, base, maxFraction)) {
    return 'skipped';
  }

  // Drain pending interrupts before invoking hooks, and release the slot before
  // runCompactHistory opens its own scope (including its idle check).
  const hook = ctx.abort.begin();
  try {
    if (hook.signal.aborted) return 'aborted';
    await config.hookRegistry?.dispatch(
      { event: 'PreCompact', sessionId: ctx.initSessionId, trigger: 'auto' }, hook.signal,
    );
  } catch (err) {
    if (hook.signal.aborted) return 'aborted';
    if (!(err instanceof HookBlockedError)) throw err;
    return 'skipped';
  } finally {
    ctx.abort.clear(hook);
  }
  if (ctx.closed || hook.signal.aborted) return 'aborted';
  const result = await runCompactHistory(ctx, 'token_threshold');
  if (result.reason === 'aborted') return 'aborted';
  noteAutoCompactAttempt(ctx, result.compacted, used);
  if (!result.compacted) {
    // Emit the skip reason so failures (e.g. 'summarization-failed: …') are
    // traceable rather than silently swallowed (#5799 item 2).
    if (result.reason) debugLog(`[auto-compact] skipped: ${result.reason}`);
    return 'skipped';
  }
  ctx.lastUsage = null;
  return 'compacted';
}
