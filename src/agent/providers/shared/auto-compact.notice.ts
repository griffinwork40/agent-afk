/**
 * Runs one automatic compaction and announces it as `notice` events
 * (`kind: 'compaction'`). Shared by both providers so the started/ended
 * pairing and interrupt handling cannot drift apart.
 *
 * @module agent/providers/shared/auto-compact.notice
 */

import type { ProviderAbortReason } from '../../abort-reason.js';
import {
  classifyCompactionResult,
  formatCompactionNoticeText,
  type CompactionNotice,
} from '../../compaction-notice.js';
import type { ProviderCompactResult, ProviderEvent } from '../../provider.js';
import type { CompactionTrigger } from '../../trace/types.compaction.js';
import { debugLog } from '../../../utils/debug.js';
import { errorMessage } from '../../../utils/errors.js';
import { truncate } from '../../../utils/truncate.js';
import type { AbortCoordinator } from './abort-coordinator.js';

/**
 * A provider error can carry a whole response body; the start names the cause.
 * 200 matches the other provider error heads (`ERROR_HEAD_CAP`).
 */
const MAX_REASON_CHARS = 200;

export interface AnnouncedCompactionDeps {
  readonly abort: Pick<AbortCoordinator, 'begin' | 'clear' | 'requestAbort'>;
  readonly sessionId: string;
  readonly trigger: CompactionTrigger;
  compact(): Promise<ProviderCompactResult>;
  /**
   * The provider's own bookkeeping. Runs before the `ended` notice is yielded,
   * so a consumer that reads context usage on `ended` sees the new state.
   */
  onResult(result: ProviderCompactResult): void;
}

// Invariant: a notice is yielded only inside an abort scope. These yields sit
// between turns, where no scope is open, and the consumer may hold the event
// for a while (a Telegram send, a repaint). An interrupt landing then would be
// PARKED by the coordinator and pre-abort the user turn that is about to
// start, which ends the anthropic-direct generator for good and leaves the
// openai-compatible consumer without a terminal event. The scope catches it
// instead. It must be cleared before compact() runs, whose isIdle() guard
// would otherwise report 'turn-in-flight'.
async function* yieldNotice(
  deps: AnnouncedCompactionDeps,
  compaction: CompactionNotice,
): AsyncGenerator<ProviderEvent, ProviderAbortReason | undefined, void> {
  const scope = deps.abort.begin();
  try {
    yield {
      type: 'notice',
      kind: 'compaction',
      text: formatCompactionNoticeText(compaction),
      compaction,
      sessionId: deps.sessionId,
    };
  } finally {
    deps.abort.clear(scope);
  }
  return scope.signal.aborted ? (scope.signal.reason as ProviderAbortReason) : undefined;
}

/**
 * Yield `started`, run the compaction, yield exactly one `ended`. A throw from
 * `compact()` is announced as `failed` and then rethrown unchanged. Why a pass
 * did not summarize goes to the debug log, except when the user cancelled it.
 *
 * Contract: this does not report interrupts. The pass runs at the head of the
 * next send's stream, so the caller must take them from the coordinator
 * (`requestCount` / `takeRequestsSince`) and drop that send's turn. The result
 * can miss one: a pass with nothing to compact reports that, not `aborted`.
 */
export async function* runAnnouncedCompaction(
  deps: AnnouncedCompactionDeps,
): AsyncGenerator<ProviderEvent, ProviderCompactResult, void> {
  const { trigger } = deps;
  const interrupt = yield* yieldNotice(deps, { phase: 'started', trigger, startedAt: Date.now() });
  // Park it again so compact()'s own scope drains it and cancels natively. If
  // compact() returns without opening a scope, the `ended` scope drains it.
  if (interrupt !== undefined) deps.abort.requestAbort(interrupt);

  const t0 = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - t0);
  let result: ProviderCompactResult;
  try {
    result = await deps.compact();
  } catch (err) {
    const reason = truncate(errorMessage(err), MAX_REASON_CHARS);
    debugLog(`[auto-compact] skipped: ${reason}`);
    yield* yieldNotice(deps, { phase: 'ended', trigger, elapsedMs: elapsed(), outcome: 'failed', reason });
    throw err;
  }
  const ended = classifyCompactionResult(result, trigger, elapsed());
  if (ended.reason !== undefined) ended.reason = truncate(ended.reason, MAX_REASON_CHARS);
  deps.onResult(result);
  const skipReason = ended.reason ?? (result.compacted ? undefined : result.reason);
  if (skipReason && skipReason !== 'aborted') debugLog(`[auto-compact] skipped: ${skipReason}`);
  yield* yieldNotice(deps, ended);
  return result;
}
