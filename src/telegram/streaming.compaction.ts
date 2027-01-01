import type { Context } from 'telegraf';
import {
  formatCompactionNoticeText, isReportableCompactionOutcome, type CompactionNotice,
} from '../agent/compaction-notice.js';
import type { StreamState } from './streaming.handlers.js';
import type { SendUpdateFn } from './streaming.loop.js';
import { sendOrEdit } from './streaming.sender.js';

const WAITING = 'Thinking…';

/** Paint directly into the existing group preview or private draft, never the delivery buffers. */
export async function showCompactionPreview(
  notice: CompactionNotice | undefined,
  state: StreamState,
  ctx: Context,
  chatId: number,
  sendUpdate: SendUpdateFn,
): Promise<void> {
  if (!notice || (!state.sentMessage && !state.draftState)) return;
  const visible = notice.phase === 'started' || isReportableCompactionOutcome(notice);
  if (!visible && state.compactionPreview === undefined) return;
  // The preview uses Telegram HTML, not MarkdownV2. The shared formatter's
  // controlled text is safe inside italic delimiters; a single ~, · and …
  // are literal here. Backslash-escaping them would show stray backslashes.
  state.compactionPreview = visible ? `_ℹ ${formatCompactionNoticeText(notice)}_` : WAITING;
  // A quick no-op/cancellation can end inside the normal edit throttle.
  await sendUpdate(state, ctx, chatId, state.compactionPreview, true);
}

/** A turn can exit before any answer displaces the status. Never publish it as a reply. */
export async function clearCompactionPreview(
  state: StreamState,
  ctx: Context,
  chatId: number,
  finalBody: string,
  sendUpdate?: SendUpdateFn,
): Promise<void> {
  const preview = state.compactionPreview;
  if (preview === undefined) return;
  if (state.sentMessage && state.lastRenderedText === preview) {
    if (finalBody.trim()) {
      await sendOrEdit(state, ctx, chatId, finalBody, true);
    } else {
      await ctx.telegram.deleteMessage(chatId, state.sentMessage.message_id);
      state.sentMessage = null;
    }
  }
  // Drafts expire on their own. If no reply was available to replace one,
  // restore the neutral placeholder without sending a durable message.
  if (state.draftState?.isDraftMode && (finalBody.trim() || preview !== WAITING)) {
    await sendUpdate?.(state, ctx, chatId, finalBody.trim() ? finalBody : WAITING, true);
  }
}
