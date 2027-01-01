/**
 * /rewind on Telegram end-to-end: real TelegramBot, Telegraf middleware, slash
 * runner, shared /rewind handler and file-checkpoint restore on real files.
 * Only the Telegram API and the conversation half of the session are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, Telegraf } from 'telegraf';
import type { InlineKeyboardMarkup } from 'telegraf/types';
import { rmSyncRetry } from '../__test-utils__/rm-sync-retry.js';
import { beginCheckpointTurn, endCheckpointTurn } from '../agent/file-checkpoint/turn-lifecycle.js';
import { rewindFiles } from '../agent/file-checkpoint/rewind-files.js';
import type { IAgentSession } from '../agent/types.js';
import type { RewindFilesOptions } from '../agent/provider.js';
import { ensureTelegramSlashRegistry } from './slash-dispatch.telegram.js';
import { TelegramBot } from './bot.js';

const CHAT = 4242;
const SID = 'sid-rewind';
let tmp: string;
let stateDir: string;
let session: IAgentSession & { rewindConversation: ReturnType<typeof vi.fn> };
let bot: TelegramBot;
let inner: Telegraf<Context>;
let calls: Array<{ method: string; payload: Record<string, unknown> }>;

const file = (name: string): string => join(tmp, name);
const sent = (): Array<{ text: string; reply_markup?: InlineKeyboardMarkup }> =>
  calls.filter((c) => c.method === 'sendMessage').map((c) => c.payload as { text: string });
const from = { id: CHAT, is_bot: false, first_name: 'T' };
const chat = { id: CHAT, type: 'private', first_name: 'T' };
let updateId = 1;

async function send(text: string): Promise<void> {
  // Telegraf routes `bot.command` handlers (/new) by this entity, not by the text.
  const entities = text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }] : [];
  await inner.handleUpdate({ update_id: updateId++, message: { message_id: updateId, text, date: 0, chat, from, entities } } as never);
}
/** Wait for the newest menu whose title matches, then return its button data. */
async function menu(title: string): Promise<(label: string) => string> {
  const keyboard = await vi.waitUntil(() => sent().findLast((m) => m.text.includes(title))?.reply_markup, { timeout: 5000 });
  return (label) => {
    const button = keyboard.inline_keyboard.flat().find((b) => b.text.startsWith(label));
    if (!button || !('callback_data' in button)) throw new Error(`no button ${label}`);
    return button.callback_data;
  };
}
async function tap(data: string): Promise<void> {
  await inner.handleUpdate({
    update_id: updateId++,
    callback_query: { id: 'q', from, chat_instance: 'i', data, message: { message_id: 9, date: 0, chat } },
  } as never);
}
async function agentTurn(turnId: string, writes: Record<string, string>): Promise<void> {
  const registry = beginCheckpointTurn(SID, turnId, stateDir);
  for (const [name, content] of Object.entries(writes)) {
    await registry.snapshotFile(file(name));
    writeFileSync(file(name), content);
  }
  endCheckpointTurn(SID, registry, stateDir);
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'tg-rewind-'));
  stateDir = join(tmp, 'state');
  mkdirSync(stateDir);
  writeFileSync(file('a.txt'), 'original');
  await agentTurn('t1', { 'a.txt': 'edited' });
  await agentTurn('t2', { 'a.txt': 'edited again', 'new.txt': 'created' });
  session = {
    state: 'idle', sessionId: SID, close: vi.fn(async () => {}), abort: vi.fn(),
    getSessionMetadata: () => ({ slashCommands: [], skills: [] }),
    waitForInitialization: async () => ({ slashCommands: [], skills: [] }),
    listRewindTargets: () => [
      { turnIndex: 2, preview: 'second prompt', checkpointTurnId: 't2' },
      { turnIndex: 0, preview: 'first prompt', checkpointTurnId: 't1' },
    ],
    rewindFiles: (id: string, options?: RewindFilesOptions) =>
      rewindFiles({ sessionId: SID, enableFileCheckpointing: true, _stateDir: stateDir }, id, options),
    rewindConversation: vi.fn(async () => ({ rewound: true, reloadText: 'first <prompt>' })),
  } as unknown as typeof session;
  await ensureTelegramSlashRegistry();
  bot = new TelegramBot({
    botToken: 'tok', apiKey: 'key', verbose: false, dataDir: join(tmp, 'data'),
    allowedChatIds: new Set([CHAT]), createSession: async () => session,
  });
  inner = (bot as unknown as { bot: Telegraf<Context> }).bot;
  inner.botInfo = {
    id: 1, is_bot: true, first_name: 'T', username: 'afk_bot',
    can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
  };
  calls = [];
  vi.spyOn(Object.getPrototypeOf(inner.telegram) as object, 'callApi').mockImplementation((async (method: string, payload: Record<string, unknown>) => {
    calls.push({ method, payload });
    return { message_id: 9 };
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSyncRetry(tmp);
});

describe('/rewind on Telegram', () => {
  it('previews, confirms, restores files, rewinds the conversation and returns the prompt', async () => {
    await send('/rewind');
    await tap((await menu('Rewind to a message'))('first prompt'));
    await tap((await menu('What should be rewound?'))('Conversation and files'));
    const confirm = await menu('Restore files?');

    // The preview arrives before the question, and nothing has changed yet.
    const texts = sent().map((m) => m.text);
    const preview = texts.findIndex((t) => t.includes('Files to restore (2)'));
    expect(preview).toBeGreaterThan(-1);
    expect(preview).toBeLessThan(texts.findIndex((t) => t.includes('Restore files?')));
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('edited again');

    await tap(confirm('Restore these files'));
    await vi.waitUntil(() => sent().some((m) => m.text.includes('<pre>')), { timeout: 5000 });
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('original');
    expect(existsSync(file('new.txt'))).toBe(false);
    expect(session.rewindConversation).toHaveBeenCalledExactlyOnceWith(0);
    expect(sent().at(-1)?.text).toBe('<pre>first &lt;prompt&gt;</pre>');
    expect(sent().map((m) => m.text).join('\n')).toContain('Rewound 2 prompts');
  });

  it('changes nothing when the confirmation is cancelled', async () => {
    await send('/rewind files');
    await tap((await menu('Rewind to a message'))('first prompt'));
    const confirm = await menu('Restore files?');
    await tap(confirm('Cancel'));
    await vi.waitUntil(() => sent().some((m) => m.text.includes('nothing changed')), { timeout: 5000 });
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('edited again');
    expect(session.rewindConversation).not.toHaveBeenCalled();
  });

  it('ignores the answer when the chat moved to another session meanwhile', async () => {
    await send('/rewind files');
    await tap((await menu('Rewind to a message'))('first prompt'));
    const confirm = await menu('Restore files?');
    const manager = (bot as unknown as { sessionManager: { getSessionIfExists: () => unknown } }).sessionManager;
    vi.spyOn(manager, 'getSessionIfExists').mockReturnValue({});
    await tap(confirm('Restore these files'));
    await vi.waitUntil(() => sent().some((m) => m.text.includes('switched conversations')), { timeout: 5000 });
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('edited again');
  });

  it('does not overwrite a file that changed while the confirmation was open', async () => {
    await send('/rewind files');
    await tap((await menu('Rewind to a message'))('first prompt'));
    const confirm = await menu('Restore files?');
    writeFileSync(file('new.txt'), 'my own work');
    await tap(confirm('Restore these files'));
    await vi.waitUntil(() => sent().some((m) => m.text.includes('changed after the preview')), { timeout: 5000 });
    expect(readFileSync(file('new.txt'), 'utf8')).toBe('my own work');
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('original');
  });

  it('/new closes the menu before it touches the session', async () => {
    await send('/rewind files');
    await tap((await menu('Rewind to a message'))('first prompt'));
    const confirm = await menu('Restore files?');
    let closedBeforeTeardown = false;
    session.close = vi.fn(async () => {
      closedBeforeTeardown = calls.some((c) => c.method === 'editMessageText' && String(c.payload['text']).includes('Closed: you sent a new message'));
    });
    await send('/new');
    expect(session.close).toHaveBeenCalled();
    expect(closedBeforeTeardown).toBe(true);
    await tap(confirm('Restore these files'));
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('edited again');
  });

  it('does not open a menu when a newer message is already waiting', async () => {
    const handler = (bot as unknown as { messageHandler: { enqueueSlash: (...a: unknown[]) => unknown; drainQueue: (r: unknown) => Promise<void> } }).messageHandler;
    const processOne = vi.spyOn(handler as never, 'processOne' as never).mockResolvedValue(undefined as never);
    const ctx = { reply: async (text: string) => { calls.push({ method: 'sendMessage', payload: { text } }); }, sendChatAction: async () => true, telegram: inner.telegram, from, chat };
    handler.enqueueSlash({ chatId: CHAT }, ctx, '/rewind');
    (handler as unknown as { enqueueMessage: (...a: unknown[]) => unknown }).enqueueMessage({ chatId: CHAT }, ctx, 'never mind');
    await handler.drainQueue({ chatId: CHAT });
    await vi.waitUntil(() => processOne.mock.calls.length > 0, { timeout: 5000 });
    expect(sent().some((m) => m.text.includes('Rewind to a message'))).toBe(false);
    expect(sent().some((m) => m.text.includes('Nothing was selected'))).toBe(true);
  });

  it('a new message closes the menu, changes nothing, and is then processed', async () => {
    const handler = (bot as unknown as { messageHandler: object }).messageHandler;
    const processOne = vi.spyOn(handler as never, 'processOne' as never).mockResolvedValue(undefined as never);
    await send('/rewind files');
    await tap((await menu('Rewind to a message'))('first prompt'));
    await menu('Restore files?');
    await send('never mind, carry on');
    await vi.waitUntil(() => processOne.mock.calls.length > 0, { timeout: 5000 });
    expect(processOne.mock.calls[0]?.[2]).toContain('never mind, carry on');
    expect(readFileSync(file('a.txt'), 'utf8')).toBe('edited again');
  });

  it('frees the chat after a menu is dismissed', async () => {
    await send('/rewind');
    const targets = await menu('Rewind to a message');
    const handler = (bot as unknown as { messageHandler: { isClaimed: (k: string) => boolean } }).messageHandler;
    expect(handler.isClaimed(String(CHAT))).toBe(true);
    await tap(targets('Cancel'));
    await vi.waitUntil(() => !handler.isClaimed(String(CHAT)), { timeout: 5000 });
    expect(sent().some((m) => m.text.includes('done.'))).toBe(false);
  });
});
