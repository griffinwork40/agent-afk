/**
 * Telegram implementation of the surface-neutral `choose` interaction
 * (cli/slash/interaction.ts). Any shared slash command that declares the
 * `choose` capability works on Telegram through this class; it knows nothing
 * about the commands themselves.
 *
 * Invariant: every menu settles exactly once: by a tap, a cancel, a newer
 * message in the chat, expiry, or shutdown. The slash runner holds the chat's turn slot while a menu is open,
 * so a menu that never settled would leave the chat queueing messages forever.
 *
 * Invariant: `register` must run after the allowlist middleware and before the
 * bot launches, and its handler must not await the command. The command runs
 * detached (see bot.ts `runDetached`), so the poller stays free to deliver the
 * tap that resolves it.
 *
 * @module telegram/choice-menu
 */
import { randomBytes } from 'node:crypto';
import type { Context, Telegraf, Telegram } from 'telegraf';
import type { ChoiceRequest } from '../cli/slash/interaction.js';
import { escapeRegExp } from '../utils/regexp.js';
import { routeFromCtx, routeKey, sendOptions, type TelegramRoute } from './route.js';
import {
  CHOICE_CALLBACK_PREFIX, pageCount, parseChoiceCallback, renderChoicePage, renderSettled,
} from './choice-menu.render.js';

/** How long an unanswered menu may hold the chat. */
export const CHOICE_TIMEOUT_MS = 5 * 60_000;

type MenuTelegram = Pick<Telegram, 'sendMessage' | 'editMessageText'>;

export interface ChoiceTarget {
  telegram: MenuTelegram;
  route: TelegramRoute;
  /** Only this user may answer. Omitted: anyone in the (allowlisted) chat. */
  userId?: number;
}

interface OpenMenu {
  key: string;
  chatId: number;
  userId?: number;
  request: ChoiceRequest;
  page: number;
  telegram: MenuTelegram;
  messageId?: number;
  /** Final text, kept for a menu that settled before its message id was known. */
  settledHtml?: string;
  settle: (value: string | null, outcome: string) => void;
}

export class TelegramChoiceMenus {
  private readonly open = new Map<string, OpenMenu>();

  constructor(private readonly timeoutMs: number = CHOICE_TIMEOUT_MS) {}

  /** Install the single callback handler that serves every menu. */
  register(bot: Pick<Telegraf, 'action'>): void {
    bot.action(new RegExp(`^${escapeRegExp(CHOICE_CALLBACK_PREFIX)}`), (ctx) => this.onTap(ctx));
  }

  /**
   * Middleware, installed after the allowlist: Telegram-only commands (/new,
   * /cd, …) and session switches do not wait for the chat's turn slot, so close
   * the menu before they start tearing down the session it belongs to.
   */
  readonly closeOnCommand = (ctx: Context, next: () => Promise<void>): Promise<void> => {
    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : undefined;
    const data = ctx.callbackQuery && 'data' in ctx.callbackQuery ? ctx.callbackQuery.data : undefined;
    if (text?.startsWith('/') || data?.startsWith('afk:sw:')) {
      const route = routeFromCtx(ctx);
      if (route) this.dismiss(routeKey(route));
    }
    return next();
  };

  /**
   * Show `request` and wait for an answer. Resolves to an option value, or null
   * when cancelled, closed, expired, or shut down. Rejects when the menu cannot
   * be sent. The send is not awaited: a stalled Telegram call must not outlast
   * the timeout or hold back an answer that already arrived.
   */
  async choose(target: ChoiceTarget, request: ChoiceRequest): Promise<string | null> {
    if (request.options.length === 0) return null;
    const token = randomBytes(8).toString('hex');
    const { html, markup } = renderChoicePage(request, token, 0);
    return new Promise<string | null>((resolve, reject) => {
      const timer = setTimeout(() => menu.settle(null, 'Timed out. Nothing was selected.'), this.timeoutMs);
      timer.unref();
      const menu: OpenMenu = {
        key: routeKey(target.route),
        chatId: target.route.chatId,
        ...(target.userId !== undefined ? { userId: target.userId } : {}),
        request,
        page: 0,
        telegram: target.telegram,
        settle: (value, outcome) => {
          // The map entry is the settle-once guard.
          if (!this.open.delete(token)) return;
          clearTimeout(timer);
          menu.settledHtml = renderSettled(request, outcome);
          this.edit(menu, menu.settledHtml);
          resolve(value);
        },
      };
      // Registered before sending: a fast tap can arrive before the send resolves.
      this.open.set(token, menu);
      target.telegram.sendMessage(menu.chatId, html, {
        parse_mode: 'HTML', reply_markup: markup, ...sendOptions(target.route),
      }).then((sent) => {
        const settledBlind = menu.messageId === undefined && menu.settledHtml !== undefined;
        menu.messageId = sent.message_id;
        if (settledBlind) this.edit(menu, menu.settledHtml!);
      }, (err: unknown) => {
        if (!this.open.delete(token)) return;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** Close a chat's open menu because the user sent something else instead of answering. */
  dismiss(key: string): void {
    for (const menu of [...this.open.values()]) {
      if (menu.key === key) menu.settle(null, 'Closed: you sent a new message instead.');
    }
  }

  /** Cancel every open menu (bot shutdown). */
  cancelAll(): void {
    for (const menu of [...this.open.values()]) menu.settle(null, 'Cancelled: the bot is stopping.');
  }

  private async onTap(ctx: Context): Promise<void> {
    const query = ctx.callbackQuery;
    const parsed = parseChoiceCallback(query && 'data' in query ? query.data : undefined);
    const menu = parsed ? this.open.get(parsed.token) : undefined;
    if (!parsed || !menu || ctx.chat?.id !== menu.chatId) {
      await ctx.answerCbQuery('This menu is no longer active.').catch(() => {});
      // Best effort: menus from before a restart keep dead buttons otherwise.
      if (!menu) await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      return;
    }
    if (menu.userId !== undefined && ctx.from?.id !== menu.userId) {
      await ctx.answerCbQuery('Only the person who ran the command can answer.').catch(() => {});
      return;
    }
    // Not awaited: the answer must not lose a race to this acknowledgement.
    void ctx.answerCbQuery().catch(() => {});
    menu.messageId ??= query?.message?.message_id;

    const { action, token } = parsed;
    if (action.kind === 'cancel') {
      menu.settle(null, 'Cancelled.');
    } else if (action.kind === 'select') {
      const option = menu.request.options[action.index];
      if (option) menu.settle(option.value, `✓ ${option.label}`);
    } else if (action.page < pageCount(menu.request) && action.page !== menu.page) {
      menu.page = action.page;
      const { html, markup } = renderChoicePage(menu.request, token, action.page);
      this.edit(menu, html, markup);
    }
  }

  /** Cosmetic: a failed edit must never change or delay the answer. */
  private edit(menu: OpenMenu, html: string, markup?: ReturnType<typeof renderChoicePage>['markup']): void {
    if (menu.messageId === undefined) return;
    menu.telegram.editMessageText(menu.chatId, menu.messageId, undefined, html, {
      parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}),
    }).catch(() => {});
  }
}
