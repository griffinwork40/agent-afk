/**
 * Telegram budget-warning callback factory.
 *
 * Returns `warnBudget` and `notifyBudgetAbort` callbacks that push a
 * deduplicated notice to the originating Telegram chat/topic when the session
 * spend first crosses 80% or 100% of `maxBudgetUsd`.
 *
 * Design constraints:
 *   - A failed notification MUST NOT throw, bypass, or delay budget enforcement.
 *     Both callbacks are fire-and-forget (`void push(...).catch(noop)`).
 *   - Deduplication is the caller's job: the per-turn and the subagent budget
 *     gates share one check (`agent/session/budget-gate.ts`) that calls
 *     `warnBudget` once per session and `notifyBudgetAbort` once per breach.
 *   - Only called when `maxBudgetUsd` is configured; callers gate on that.
 *   - Requires `TELEGRAM_BOT_TOKEN` to be set at runtime; silently skips when
 *     the token is absent (matches `pushIfConfigured` semantics).
 *
 * @module telegram/budget-warn
 */

import { push } from './push.js';
import { sendOptions } from './route.js';
import { env } from '../config/env.js';

/** Shared fetch override — injection point for unit tests. */
export type BudgetWarnDeps = {
  fetchImpl?: typeof fetch;
};

/**
 * Build the 80%-warning and 100%-abort notification callbacks for a Telegram
 * session. Both route to `chatId` / `threadId` (the message's originating
 * location) and never throw.
 *
 * @param chatId     Telegram chat id of the originating conversation.
 * @param threadId   Telegram topic thread id; omit for non-topic chats.
 * @param deps       Optional injection seams (fetch override for tests).
 */
export function makeTelegramBudgetWarnCallbacks(
  chatId: number,
  threadId: number | undefined,
  deps: BudgetWarnDeps = {},
): {
  warnBudget: (runningCostUsd: number, maxBudgetUsd: number) => void;
  notifyBudgetAbort: (runningCostUsd: number, maxBudgetUsd: number) => void;
} {
  // General (topic id 1) must be addressed by omitting the thread id.
  const { message_thread_id: messageThreadId } = sendOptions({
    chatId,
    ...(threadId !== undefined ? { threadId } : {}),
  });

  /**
   * Fire-and-forget push; swallows all errors so a notification failure can
   * never delay or bypass the enforcement path.
   */
  function sendNotice(text: string): void {
    const token = env.TELEGRAM_BOT_TOKEN;
    if (!token) return; // unconfigured — silent no-op
    void push({
      token,
      chatId,
      text,
      ...(messageThreadId !== undefined ? { messageThreadId } : {}),
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    }).catch(() => {
      // Intentional swallow: a notification failure must not surface as an
      // unhandled rejection or delay budget enforcement.
    });
  }

  return {
    /**
     * Called once when running cost first crosses 80% of the ceiling.
     */
    warnBudget(runningCostUsd: number, maxBudgetUsd: number): void {
      const pct = Math.round((runningCostUsd / maxBudgetUsd) * 100);
      sendNotice(
        `\u26a0\ufe0f Budget warning: $${runningCostUsd.toFixed(4)} of $${maxBudgetUsd.toFixed(4)} used (${pct}%). Session will abort at 100%.`,
      );
    },

    /**
     * Called once when running cost crosses 100% of the ceiling, immediately
     * before the session aborts.
     */
    notifyBudgetAbort(runningCostUsd: number, maxBudgetUsd: number): void {
      const pct = Math.round((runningCostUsd / maxBudgetUsd) * 100);
      sendNotice(
        `\ud83d\uded1 Budget ceiling reached: $${runningCostUsd.toFixed(4)} of $${maxBudgetUsd.toFixed(4)} used (${pct}%). Session aborted.`,
      );
    },
  };
}
