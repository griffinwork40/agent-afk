/**
 * Notices sent as their own Telegram message: model switches and the
 * "OS sandbox unavailable" warning.
 *
 * They stay outside the live preview because an assistant message replaces its
 * buffer, and cleanFinal deletes the preview entirely.
 *
 * @module telegram/streaming.notice
 */

import type { Context } from 'telegraf';
import { sandboxNoticeNotDelivered } from '../agent/_lib/sandbox-notice.js';
import type { OutputEvent } from '../agent/types.js';
import { debugLog } from '../utils/debug.js';
import { routeFromCtx, sendOptions } from './route.js';

type StandaloneNotice = Extract<OutputEvent, { type: 'notice' }> & { kind: 'model-fallback' | 'sandbox-unavailable' };

export function isStandaloneNotice(event: OutputEvent): event is StandaloneNotice {
  return event.type === 'notice' && (event.kind === 'model-fallback' || event.kind === 'sandbox-unavailable');
}

/**
 * Send one standalone notice. Never throws and never retries: a failed notice
 * must not break the turn. An undelivered sandbox warning is handed back, so a
 * later unconfined command warns again.
 */
export async function deliverStandaloneNotice(event: StandaloneNotice, ctx: Context): Promise<void> {
  const text = event.kind === 'sandbox-unavailable' ? `⚠️ ${event.text}` : event.text;
  try {
    // Explicit routing preserves the topic when this turn originated from a
    // callback query.
    const route = routeFromCtx(ctx);
    if (route) {
      await ctx.telegram.sendMessage(route.chatId, text, sendOptions(route));
      debugLog(`[telegram] ${event.kind} notice delivered to chatId`, route.chatId, '—', event.text);
      return;
    }
    debugLog(`[telegram] ${event.kind} notice: routeFromCtx returned undefined — notice not delivered`, event.text);
  } catch (err) {
    // Always log a failed notice — debugLog is gated on AFK_DEBUG and would
    // silently swallow this in production (#5017).
    console.error(`[telegram] ${event.kind} notice send failed:`, err); // console-ok
  }
  sandboxNoticeNotDelivered(event);
}
