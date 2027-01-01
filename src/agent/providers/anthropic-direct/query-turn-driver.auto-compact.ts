/**
 * Auto-compaction helper extracted from query-turn-driver.ts to stay within the
 * 350-line file ceiling.
 *
 * @module agent/providers/anthropic-direct/query-turn-driver.auto-compact
 */

import type { ProviderEvent } from '../../provider.js';
import { autoCompactLimitFor } from '../../model-limits.js';
import {
  autoCompactCooldownActive,
  contextWindowTokensUsed,
  noteAutoCompactAttempt,
  observeAutoCompactBaseline,
  safeAutoCompactThresholdFor,
  shouldAutoCompact,
} from './query/auto-compact.js';
import { runAnnouncedCompaction } from '../shared/auto-compact.notice.js';
import { usageAfterCompaction } from '../shared/compaction.usage.js';
import { HookBlockedError } from '../../../utils/errors.js';
import type { TurnDriverContext } from './query-turn-driver.js';

/**
 * Auto-compaction: fire at the natural turn boundary — after the per-turn
 * event loop exits and the abort slot is cleared — so we never trigger while a
 * tool call is in flight.
 *
 * External constraint: `abort.isIdle()` MUST be true here (cleared by
 * `abort.clear(controller)` in the caller's finally) so compact-handler's own
 * isIdle() guard passes and the 'turn-in-flight' bail is not hit spuriously.
 * Do not call this from inside the inner for-await — compact() mutates
 * state.messages in place and must only run at a clean turn boundary, never
 * mid-tool-call.
 *
 * Yields nothing when no compaction is attempted; otherwise one `started` and
 * one `ended` compaction notice (see shared/auto-compact.notice.ts). The
 * generator is only resumed by the next send, so those events are read at the
 * head of the NEXT turn's stream, before any model output.
 *
 * Returns true when an interrupt landed anywhere in the pass: the caller must
 * then drop that next turn's prompt instead of running it.
 */
export async function* maybeAutoCompact(ctx: TurnDriverContext): AsyncGenerator<ProviderEvent, boolean, void> {
  if (ctx.state.autoCompactThreshold === undefined || ctx.state.closed) return false;
  const usage = ctx.state.lastUsage;
  // requestedModel (not the wire currentModel) so 1M aliases use their
  // true window — opus_1m resolves to the same wire id as opus but must
  // compact at ~90% of 1M, not 200k. autoCompactLimitFor additionally
  // caps the DEFAULT `sonnet` at a 200k working budget: its 1M window is
  // truthful, but base sessions compact early for cost/latency, while the
  // `sonnet_1m` opt-in bypasses the cap. See model-limits.ts.
  const compactionLimit = autoCompactLimitFor(ctx.state.requestedModel);
  if (usage === null || compactionLimit <= 0) return false;
  // Use the context-window footprint (input + cache_read +
  // cache_creation + output for the last round), NOT input+output
  // alone — Anthropic's input_tokens excludes cache, so the cached
  // conversation prefix (often the bulk of the window) must be
  // counted or compaction never fires before the window overflows.
  const usedTokens = contextWindowTokensUsed(usage);
  // The threshold applies to the room above the session's fixed footprint
  // (system prompt + tools), not the whole budget (#5890).
  const baseTokens = observeAutoCompactBaseline(ctx.state, usedTokens);
  const maxFraction = safeAutoCompactThresholdFor(ctx.state.requestedModel);
  // Cooldown first, every turn: it records the post-compaction floor (#5890).
  if (autoCompactCooldownActive(ctx.state, usedTokens, compactionLimit, baseTokens, maxFraction)) return false;
  if (!shouldAutoCompact(usedTokens, compactionLimit, ctx.state.autoCompactThreshold, baseTokens, maxFraction)) return false;
  // Fire-and-await: compact() is async but we hold the turn
  // boundary here (generator suspended at promptIterator.next()
  // on the next iteration). Awaiting inline keeps the ordering
  // deterministic and avoids a dangling promise race.
  //
  // Invariant: dispatch PreCompact(trigger:'auto') BEFORE compact()
  // so registered hooks can block or observe the operation, mirroring
  // the manual-compact paths in REPL (/compact) and Telegram. A block
  // decision throws HookBlockedError — caught here to skip compaction
  // for this turn without propagating to the outer error handler.
  //
  // The hook runs in its own abort scope: an interrupt with no scope open is
  // parked and pre-aborts the next turn, which ends the generator for good.
  // Release it before the compaction, whose isIdle() guard needs a free slot.
  const abortMark = ctx.abort.requestCount;
  const hook = ctx.abort.begin();
  try {
    if (hook.signal.aborted) return true; // parked before the pass; begin() consumed it
    if (ctx.hookRegistry) {
      await ctx.hookRegistry.dispatch(
        { event: 'PreCompact', sessionId: ctx.initSessionId, trigger: 'auto' }, hook.signal,
      );
    }
  } catch (hookErr) {
    // An interrupted hook may throw or block; the accounting below decides.
    if (!hook.signal.aborted) {
      // Hook blocked auto-compaction: skip this turn's compaction without
      // surfacing an error; the session continues normally.
      if (hookErr instanceof HookBlockedError) return false;
      throw hookErr;
    }
  } finally {
    ctx.abort.clear(hook);
  }
  if (ctx.state.closed) return false; // closed during the hook: nothing to attempt or announce
  if (ctx.abort.takeRequestsSince(abortMark)) return true;
  // 'token_threshold' is the trace vocabulary for the automatic trigger
  // (matches openai-compatible/query.ts); the hook above keeps 'auto'.
  yield* runAnnouncedCompaction({
    abort: ctx.abort,
    sessionId: ctx.initSessionId,
    trigger: 'token_threshold',
    compact: () => ctx.compact('token_threshold'),
    onResult: (compactResult) => {
      noteAutoCompactAttempt(ctx.state, compactResult.compacted, usedTokens);
      // Correct lastUsage so the overflow guard (#962) does not false-positive
      // on the next turn: the old count is no longer a valid lower bound once
      // history shrank. A no-op (history too short, summarization failure)
      // keeps it, because it is the only near-limit evidence there is.
      // Start from the figure read before the pass: ctx.compact() has already
      // corrected lastUsage, and correcting that again would count cleared
      // tool results twice.
      ctx.state.lastUsage = usageAfterCompaction(usage, compactResult);
    },
  });
  return ctx.abort.takeRequestsSince(abortMark);
}
