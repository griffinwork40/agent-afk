/**
 * Pure rendering for Telegram choice menus: one page of a {@link ChoiceRequest}
 * as message HTML plus an inline keyboard, and the callback wire format.
 *
 * Wire format: `afk:ch:<token>:<action>` where action is an absolute option
 * index (`3`), a page to show (`p1`), or `x` to cancel. The option VALUE never
 * travels through Telegram, so it has no size limit and cannot be forged into
 * something the command did not offer.
 *
 * @module telegram/choice-menu.render
 */
import { Markup } from 'telegraf';
import type { InlineKeyboardMarkup } from 'telegraf/types';
import type { ChoiceRequest } from '../cli/slash/interaction.js';
import { truncateTelegramLabel } from '../utils/truncate-telegram-label.js';
import { escapeTelegramHtml } from './writer.telegram.js';

export const CHOICE_CALLBACK_PREFIX = 'afk:ch:';
/** Options per page. Telegram caps a keyboard at 100 buttons; 8 stays readable on a phone. */
export const CHOICES_PER_PAGE = 8;

/** Telegram's button-label byte budget (see utils/truncate-telegram-label.ts). */
const MAX_LABEL_BYTES = 64;
/** Escaped-HTML budgets. Title + 8 lines stays well under Telegram's 4096-char limit. */
const MAX_TITLE_CHARS = 400;
const MAX_LINE_CHARS = 400;

export type ChoiceAction =
  | { kind: 'select'; index: number }
  | { kind: 'page'; page: number }
  | { kind: 'cancel' };

const CALLBACK_RE = /^afk:ch:([a-f0-9]{16}):(?:(\d{1,6})|p(\d{1,6})|(x))$/;

export function buildChoiceCallback(token: string, action: ChoiceAction): string {
  const suffix = action.kind === 'select' ? String(action.index)
    : action.kind === 'page' ? `p${action.page}`
    : 'x';
  return `${CHOICE_CALLBACK_PREFIX}${token}:${suffix}`;
}

/** Null for anything that is not exactly the format above. */
export function parseChoiceCallback(data: string | undefined): { token: string; action: ChoiceAction } | null {
  const match = CALLBACK_RE.exec(data ?? '');
  const token = match?.[1];
  if (!match || token === undefined) return null;
  if (match[2] !== undefined) return { token, action: { kind: 'select', index: Number(match[2]) } };
  if (match[3] !== undefined) return { token, action: { kind: 'page', page: Number(match[3]) } };
  return { token, action: { kind: 'cancel' } };
}

/** Escape `raw`, shortening it so the ESCAPED text fits `max` without cutting an entity. */
export function escapeWithin(raw: string, max: number): string {
  const full = escapeTelegramHtml(raw);
  if (full.length <= max) return full;
  let out = '';
  for (const char of raw) {
    const next = escapeTelegramHtml(char);
    if (out.length + next.length > max - 1) break;
    out += next;
  }
  return `${out}…`;
}

export function pageCount(request: ChoiceRequest): number {
  return Math.max(1, Math.ceil(request.options.length / CHOICES_PER_PAGE));
}

export interface ChoicePage { html: string; markup: InlineKeyboardMarkup }

/**
 * Render one page. When any label on the page is too long for its button (or
 * has a description), the page's options are also listed in the message body
 * and buttons carry matching numbers, so nobody has to pick from cut-off text.
 */
export function renderChoicePage(request: ChoiceRequest, token: string, page: number): ChoicePage {
  const pages = pageCount(request);
  const start = page * CHOICES_PER_PAGE;
  const visible = request.options.slice(start, start + CHOICES_PER_PAGE);
  const numbered = visible.some((o) => o.description !== undefined || Buffer.byteLength(o.label, 'utf8') > MAX_LABEL_BYTES);

  const lines = [`<b>${escapeWithin(request.title, MAX_TITLE_CHARS)}</b>`];
  if (pages > 1) lines[0] += ` (${page + 1}/${pages})`;
  if (numbered) {
    lines.push('', ...visible.map((option, i) => {
      const text = option.description === undefined ? option.label : `${option.label}: ${option.description}`;
      return `${start + i + 1}. ${escapeWithin(text, MAX_LINE_CHARS)}`;
    }));
  }

  const button = (label: string, action: ChoiceAction) => Markup.button.callback(label, buildChoiceCallback(token, action));
  const rows = visible.map((option, i) => {
    const index = start + i;
    return [button(truncateTelegramLabel(numbered ? `${index + 1}. ${option.label}` : option.label), { kind: 'select', index })];
  });
  const nav = [
    ...(page > 0 ? [button('‹ Back', { kind: 'page', page: page - 1 })] : []),
    ...(page < pages - 1 ? [button('More ›', { kind: 'page', page: page + 1 })] : []),
  ];
  if (nav.length > 0) rows.push(nav);
  if (request.cancellable !== false) rows.push([button('Cancel', { kind: 'cancel' })]);
  return { html: lines.join('\n'), markup: Markup.inlineKeyboard(rows).reply_markup };
}

/** What the menu message becomes once it is settled; its buttons are removed. */
export function renderSettled(request: ChoiceRequest, outcome: string): string {
  return `<b>${escapeWithin(request.title, MAX_TITLE_CHARS)}</b>\n${escapeWithin(outcome, MAX_LINE_CHARS)}`;
}
