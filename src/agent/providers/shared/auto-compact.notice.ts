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
import { errorMessage } from '../../../utils/errors.js';
import type { AbortCoordinator } from './abort-coordinator.js';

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

export interface AnnouncedCompactionOutcome {
  readonly result: ProviderCompactResult;
  /**
   * An interrupt arrived on either notice or cancelled the compaction. The pass
   * runs at the head of the next send's stream, so the caller must not run that
   * send's turn. Tracked here because `result` alone can miss it: a pass that
   * finds nothing to compact reports that instead of `aborted`.
   */
  readonly interrupted: boolean;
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
 * `compact()` is announced as `failed` and then rethrown unchanged.
 */
export async function* runAnnouncedCompaction(
  deps: AnnouncedCompactionDeps,
): AsyncGenerator<ProviderEvent, AnnouncedCompactionOutcome, void> {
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
    yield* yieldNotice(deps, {
      phase: 'ended', trigger, elapsedMs: elapsed(), outcome: 'failed', reason: errorMessage(err),
    });
    throw err;
  }
  const ended = classifyCompactionResult(result, trigger, elapsed());
  deps.onResult(result);
  const late = yield* yieldNotice(deps, ended);
  return { result, interrupted: interrupt !== undefined || late !== undefined || result.reason === 'aborted' };
}
