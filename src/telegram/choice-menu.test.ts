import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'telegraf';
import type { InlineKeyboardMarkup } from 'telegraf/types';
import type { ChoiceRequest } from '../cli/slash/interaction.js';
import { TelegramChoiceMenus, CHOICE_TIMEOUT_MS } from './choice-menu.js';
import { CHOICES_PER_PAGE, parseChoiceCallback, renderChoicePage } from './choice-menu.render.js';

const TOKEN = '0123456789abcdef';
const request = (n: number, extra: Partial<ChoiceRequest> = {}): ChoiceRequest => ({
  corrId: 'c', title: 'Pick', options: Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `Option ${i}` })), ...extra,
});
const labels = (m: InlineKeyboardMarkup): string[] => m.inline_keyboard.flat().map((b) => b.text);
const dataFor = (m: InlineKeyboardMarkup, text: string): string => {
  const button = m.inline_keyboard.flat().find((b) => b.text === text);
  if (!button || !('callback_data' in button)) throw new Error(`no button ${text}`);
  return button.callback_data;
};

function harness(timeoutMs?: number) {
  const menus = timeoutMs === undefined ? new TelegramChoiceMenus() : new TelegramChoiceMenus(timeoutMs);
  let onAction: ((ctx: Context) => Promise<void>) | undefined;
  menus.register({ action: (_re: unknown, fn: unknown) => { onAction = fn as typeof onAction; } } as never);
  const sendMessage = vi.fn(async (_c: unknown, _t: string, _o: { reply_markup: InlineKeyboardMarkup; message_thread_id?: number }) => ({ message_id: 77 }));
  const editMessageText = vi.fn(async (..._a: unknown[]) => true);
  const telegram = { sendMessage, editMessageText } as never;
  const keyboard = (): InlineKeyboardMarkup => sendMessage.mock.calls.at(-1)![2].reply_markup;
  async function tap(data: string, from = 1, chat = 5) {
    const ctx = {
      chat: { id: chat }, from: { id: from }, callbackQuery: { data, message: { message_id: 77 } },
      answerCbQuery: vi.fn(async () => true), editMessageReplyMarkup: vi.fn(async () => true),
    };
    await onAction!(ctx as unknown as Context);
    return ctx;
  }
  return { menus, telegram, sendMessage, editMessageText, keyboard, tap };
}

describe('renderChoicePage', () => {
  it('shows short options as plain buttons with a cancel row', () => {
    const { html, markup } = renderChoicePage(request(2), TOKEN, 0);
    expect(html).toBe('<b>Pick</b>');
    expect(labels(markup)).toEqual(['Option 0', 'Option 1', 'Cancel']);
  });

  it('pages long lists and numbers options by absolute position', () => {
    const long = request(20, { options: Array.from({ length: 20 }, (_, i) => ({ value: `v${i}`, label: `${i} ${'x'.repeat(80)}` })) });
    const { html, markup } = renderChoicePage(long, TOKEN, 1);
    expect(html).toContain('(2/3)');
    expect(html).toContain(`${CHOICES_PER_PAGE + 1}. 8 xxx`);
    expect(labels(markup)[0]).toMatch(/^9\. 8 x/);
    expect(labels(markup).slice(-3)).toEqual(['‹ Back', 'More ›', 'Cancel']);
    expect(parseChoiceCallback(dataFor(markup, labels(markup)[0]!))).toEqual({ token: TOKEN, action: { kind: 'select', index: 8 } });
  });

  it('stays inside Telegram limits for hostile labels', () => {
    const nasty = request(8, { title: '"'.repeat(5000), options: Array.from({ length: 8 }, (_, i) => ({ value: String(i), label: '<&"'.repeat(3000) })) });
    const { html, markup } = renderChoicePage(nasty, TOKEN, 0);
    expect(html.length).toBeLessThanOrEqual(4096);
    expect(html.replace(/&(amp|lt|gt|quot);/g, '')).not.toContain('&');
    for (const b of markup.inline_keyboard.flat()) {
      expect(Buffer.byteLength(b.text)).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength((b as { callback_data: string }).callback_data)).toBeLessThanOrEqual(64);
    }
  });

  it('omits Cancel when the request is not cancellable', () => {
    expect(labels(renderChoicePage(request(1, { cancellable: false }), TOKEN, 0).markup)).toEqual(['Option 0']);
  });

  it.each([undefined, '', 'afk:ch:', 'afk:ch:zz:1', `afk:ch:${TOKEN}:-1`, `afk:ch:${TOKEN}:1x`, `afk:m:${TOKEN}:1`])('rejects malformed callback %j', (data) => {
    expect(parseChoiceCallback(data)).toBeNull();
  });
});

describe('TelegramChoiceMenus', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('resolves to the tapped option value and removes the buttons', async () => {
    const h = harness();
    const answer = h.menus.choose({ telegram: h.telegram, route: { chatId: 5, threadId: 9 } }, request(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sendMessage.mock.calls[0]![2].message_thread_id).toBe(9);
    const data = dataFor(h.keyboard(), 'Option 1');
    await h.tap(data);
    expect(await answer).toBe('v1');
    expect(h.editMessageText).toHaveBeenLastCalledWith(5, 77, undefined, '<b>Pick</b>\n✓ Option 1', { parse_mode: 'HTML' });
    // A second tap on a settled menu does nothing.
    const again = await h.tap(data);
    expect(again.answerCbQuery).toHaveBeenCalledWith('This menu is no longer active.');
  });

  it('pages in place without settling', async () => {
    const h = harness();
    const answer = h.menus.choose({ telegram: h.telegram, route: { chatId: 5 } }, request(12));
    await vi.advanceTimersByTimeAsync(0);
    await h.tap(dataFor(h.keyboard(), 'More ›'));
    const paged = (h.editMessageText.mock.calls.at(-1)![4] as { reply_markup: InlineKeyboardMarkup }).reply_markup;
    await h.tap(dataFor(paged, 'Option 11'));
    expect(await answer).toBe('v11');
  });

  it('only accepts the requesting user, in the same chat', async () => {
    const h = harness();
    const settled = vi.fn();
    const answer = h.menus.choose({ telegram: h.telegram, route: { chatId: 5 }, userId: 1 }, request(1));
    void answer.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    const data = dataFor(h.keyboard(), 'Option 0');
    const stranger = await h.tap(data, 2);
    expect(stranger.answerCbQuery).toHaveBeenCalledWith('Only the person who ran the command can answer.');
    await h.tap(data, 1, 6);
    expect(settled).not.toHaveBeenCalled();
    await h.tap(data, 1);
    expect(await answer).toBe('v0');
  });

  it('resolves null on cancel, expiry and shutdown', async () => {
    const h = harness();
    const target = { telegram: h.telegram, route: { chatId: 5 } };
    const cancelled = h.menus.choose(target, request(1));
    await vi.advanceTimersByTimeAsync(0);
    await h.tap(dataFor(h.keyboard(), 'Cancel'));
    expect(await cancelled).toBeNull();

    const expired = h.menus.choose(target, request(1));
    await vi.advanceTimersByTimeAsync(CHOICE_TIMEOUT_MS);
    expect(await expired).toBeNull();

    const stopped = h.menus.choose(target, request(1));
    await vi.advanceTimersByTimeAsync(0);
    h.menus.cancelAll();
    expect(await stopped).toBeNull();
  });

  it('settles without waiting for a stalled send, then tidies the message up', async () => {
    const h = harness();
    let deliver!: (m: { message_id: number }) => void;
    h.sendMessage.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    const answer = h.menus.choose({ telegram: h.telegram, route: { chatId: 5 } }, request(1));
    h.menus.dismiss('5');
    expect(await answer).toBeNull();
    expect(h.editMessageText).not.toHaveBeenCalled();
    deliver({ message_id: 77 });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.editMessageText).toHaveBeenCalledOnce();
  });

  it('dismisses only the menus of the chat that sent something else', async () => {
    const h = harness();
    const settled = vi.fn();
    const topic = h.menus.choose({ telegram: h.telegram, route: { chatId: 5, threadId: 9 } }, request(1));
    void h.menus.choose({ telegram: h.telegram, route: { chatId: 5 } }, request(1)).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    h.menus.dismiss('5:9');
    expect(await topic).toBeNull();
    expect(settled).not.toHaveBeenCalled();
  });

  it('rejects when the menu cannot be sent, and ignores edit failures', async () => {
    const h = harness();
    h.sendMessage.mockRejectedValueOnce(new Error('blocked'));
    await expect(h.menus.choose({ telegram: h.telegram, route: { chatId: 5 } }, request(1))).rejects.toThrow('blocked');
    h.editMessageText.mockRejectedValue(new Error('429'));
    const answer = h.menus.choose({ telegram: h.telegram, route: { chatId: 5 } }, request(1));
    await vi.advanceTimersByTimeAsync(0);
    await h.tap(dataFor(h.keyboard(), 'Option 0'));
    expect(await answer).toBe('v0');
  });
});
