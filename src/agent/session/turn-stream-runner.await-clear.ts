/**
 * The wait of a send that is queued behind an earlier provider turn.
 *
 * Contract: the wait is bounded and never silent. After
 * {@link SETTLE_DRAIN_TIMEOUT_MS} the consumer gets one `notice` saying the
 * message is waiting; after {@link SETTLE_WAIT_LIMIT_MS} it gets an `error`
 * and the message is not sent. The send never starts while the earlier turn
 * still has a reader: the provider iterator is shared, so two readers would
 * each take part of one stream (#6142). Starting early would not help with a
 * provider that hangs either, because an async generator queues a second
 * `next()` behind the first one.
 *
 * @module agent/session/turn-stream-runner.await-clear
 */

import { SETTLE_DRAIN_TIMEOUT_MS, SETTLE_WAIT_LIMIT_MS } from '../timeout.js';
import type { OutputEvent } from '../types.js';
import type { PendingSend, ProviderTurns } from './turn-stream-runner.abandoned-turn.js';

/**
 * Wait until `send` may start. Returns false when it was refused; the terminal
 * `error` has then been yielded. On true the caller must still check
 * `send.cancelled`, synchronously before it starts the turn. The send is
 * withdrawn on every path that does not return true.
 */
export async function* awaitClear(
  turns: ProviderTurns,
  send: PendingSend,
  init: Promise<void> | null,
): AsyncGenerator<OutputEvent, boolean, void> {
  let admitted = false;
  try {
    admitted = await turns.untilClear(send, init);
    if (!admitted) {
      yield {
        type: 'notice',
        kind: 'send-waiting',
        text: 'The previous turn is still stopping. Your message will start when it ends.',
      };
      admitted = await turns.untilClear(send, null, SETTLE_WAIT_LIMIT_MS - SETTLE_DRAIN_TIMEOUT_MS);
    }
  } finally {
    if (!admitted) turns.withdraw(send);
  }
  if (admitted) return true;
  yield {
    type: 'error',
    error: new Error(
      `The previous turn did not stop within ${SETTLE_WAIT_LIMIT_MS / 1000} seconds, so your message was not sent. ` +
        'Send it again after that turn ends, or restart AFK and resume this session.',
    ),
  };
  return false;
}
