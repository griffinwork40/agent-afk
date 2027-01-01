/**
 * Classifiers for the network-retry tier: which errors it parks on, and which
 * events prove a replayed turn has recovered.
 *
 * @module agent/providers/anthropic-direct/query/network-retry-tier.classify
 */

import type { ProviderEvent } from '../../../provider.js';
import { isNetworkError } from '../../../../utils/error-classifiers.js';
import {
  isConnectionPhaseNetworkError,
  isConnectionTimeoutError,
} from '../../shared/connection-error.js';

/** Bound on the `cause` walk; matches the shared connection classifiers. */
const MAX_CAUSE_DEPTH = 5;

/**
 * Contract: true when `err` is a transport failure the tier should park on.
 *
 * The message test (`isNetworkError`) misses the SDK's typed connection errors:
 * `APIConnectionTimeoutError` reads "Request to api.anthropic.com timed out",
 * and "timed out" is not "timeout". So the constructor-name classifiers also
 * run, on the error and its bounded `cause` chain, because fast-mode
 * annotation (`annotateFastError`) rewraps the SDK error in a plain `Error`
 * whose `cause` is the original.
 *
 * Kept local to the tier on purpose. The shared `isNetworkError` also drives
 * CLI and Telegram error wording, which this change must not alter.
 *
 * Abort safety: the SDK throws `APIUserAbortError`, never a timeout, when the
 * request signal fires (client.js, `options.signal?.aborted` check). AFK's
 * TTFB and stall watchdogs abort through that signal, so a deliberate abort
 * never reaches the tier looking like a network timeout. The tier still
 * checks the turn signal before every replay.
 */
export function isTierNetworkError(err: unknown): boolean {
  if (isNetworkError(err)) return true;
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (cur === null || typeof cur !== 'object') return false;
    if (isConnectionTimeoutError(cur) || isConnectionPhaseNetworkError(cur)) return true;
    const next = (cur as { cause?: unknown }).cause;
    if (next === cur) return false;
    cur = next;
  }
  return false;
}

/**
 * Event types that exist only once the model has answered: streamed text or
 * reasoning, a finished assistant message, or a tool call it emitted.
 * Bookkeeping events (`paused`, `resumed`, `stream.retry`, `notice`,
 * `session.*`) are excluded because inner tiers emit them without any bytes
 * from the model.
 */
const PROGRESS_EVENT_TYPES: ReadonlySet<ProviderEvent['type']> = new Set<ProviderEvent['type']>([
  'delta.text',
  'delta.reasoning',
  'assistant.message',
  'tool.use.start',
  'tool.use',
]);

/** True when `event` proves the model answered after a network pause. */
export function isModelProgressEvent(event: ProviderEvent): boolean {
  return PROGRESS_EVENT_TYPES.has(event.type);
}
