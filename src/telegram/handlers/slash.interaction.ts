/**
 * Binds one Telegram slash-command run to the chat's choice menus: supplies the
 * `choose` capability and renders a `prefill` result.
 *
 * Invariant: output the command wrote before asking is delivered BEFORE the
 * menu. TelegramWriter buffers until the command ends, so without this a user
 * would be asked "Restore files?" without having seen which files. If that
 * output cannot be delivered, the question is not asked and the command fails.
 *
 * @module telegram/handlers/slash.interaction
 */
import type { Context } from 'telegraf';
import type { Choose } from '../../cli/slash/interaction.js';
import type { TelegramChoiceMenus } from '../choice-menu.js';
import type { TelegramRoute } from '../route.js';
import { renderPreformatted, type TelegramWriter } from '../writer.telegram.js';

export interface SlashInteractionDeps {
  ctx: Context;
  route: TelegramRoute;
  writer: TelegramWriter;
  menus: TelegramChoiceMenus;
  sendHtml: (chunks: string[]) => Promise<void>;
  /** False once the chat has moved to another session (/new, /cd, /sessions). */
  isSessionCurrent: () => boolean;
  /** True when newer messages are already waiting behind this command. */
  isSuperseded: () => boolean;
}

export interface SlashInteraction {
  choose: Choose;
  /** True while a menu is open: the bot is waiting, so it must not show "typing…". */
  isWaiting: () => boolean;
  /** True once any menu was shown: the menu itself already answered the user. */
  hasAsked: () => boolean;
}

function switched(writer: TelegramWriter): null {
  writer.asWriterInterface().warn('This chat switched conversations, so nothing was selected.');
  return null;
}

export function createSlashInteraction(deps: SlashInteractionDeps): SlashInteraction {
  let waiting = false;
  let asked = false;
  return {
    isWaiting: () => waiting,
    hasAsked: () => asked,
    choose: async (request) => {
      await deps.sendHtml(deps.writer.takeHtmlChunks());
      // A message that arrived before the menu opened closes it just as one that
      // arrives afterwards does (TelegramChoiceMenus.dismiss).
      if (deps.isSuperseded()) {
        deps.writer.asWriterInterface().info('Nothing was selected: you sent a new message instead.');
        return null;
      }
      if (!deps.isSessionCurrent()) return switched(deps.writer);
      waiting = true;
      asked = true;
      try {
        const userId = deps.ctx.from?.id;
        const value = await deps.menus.choose(
          { telegram: deps.ctx.telegram, route: deps.route, ...(userId !== undefined ? { userId } : {}) },
          request,
        );
        // Telegram-only commands do not wait for the turn slot, so the session
        // this command captured may be gone by the time the user taps.
        return value !== null && !deps.isSessionCurrent() ? switched(deps.writer) : value;
      } finally {
        waiting = false;
      }
    },
  };
}

/**
 * Telegram bots cannot fill the user's input box, so a `prefill` result is sent
 * back as a preformatted message the user can copy, edit and send.
 *
 * The text is not filtered: providers already removed framework context, and a
 * second heuristic pass would eat instructions like `[task: …]`. Only the exact
 * group attribution the bot itself added for this sender is dropped.
 */
export function prefillChunks(result: unknown, ownPrefix = ''): string[] {
  if (typeof result !== 'object' || result === null) return [];
  const { kind, message } = result as { kind?: unknown; message?: unknown };
  if (kind !== 'prefill' || typeof message !== 'string') return [];
  const typed = message.startsWith(ownPrefix) ? message.slice(ownPrefix.length) : message;
  return typed.trim() === '' ? [] : renderPreformatted(typed);
}
