/**
 * Standalone notices on a synthetic wake-idle turn. Real MessageHandler,
 * streamResponse and AgentSession; only the model provider and the bot's
 * Telegram client are fakes, so nothing is ever sent to Telegram.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context, Telegraf } from 'telegraf';

vi.mock('../push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../push.js')>()),
  pushIfConfigured: vi.fn(async () => []),
  pushMarkdown: vi.fn(async () => []),
}));
vi.mock('../../agent/routing-telemetry.js', () => ({ appendRoutingDecision: vi.fn(async () => {}) }));

import { rootSession } from '../../agent/_lib/__test-utils__/root-session.js';
import { _resetSandboxNoticeForTests, reportSandboxUnavailable } from '../../agent/_lib/sandbox-notice.js';
import { useTmpAfkHome } from '../../agent/journal/__test-utils__/helpers.js';
import type { AgentSession } from '../../agent/session/agent-session.js';
import { runTurn } from '../../agent/session/__test-utils__/model-fallback-wire.js';
import type { IAgentSession, OutputEvent } from '../../agent/types.js';
import { waitFor } from '../../__test-utils__/wait-for.js';
import type { SessionManager } from '../session-manager.js';
import { deliverStandaloneNotice, isStandaloneNotice } from '../streaming.notice.js';
import { MessageHandler } from './message.js';

useTmpAfkHome();

const route = { chatId: -7000, threadId: 42 };
const WARNING = '⚠️ W';

let closers: Array<() => Promise<unknown>>;
let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  closers = [];
  _resetSandboxNoticeForTests();
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const close of closers) await close();
  vi.restoreAllMocks();
});

/** A handler for one session; `wake` runs one synthetic turn to completion. */
function harness(session: IAgentSession) {
  const sendMessage = vi.fn(async (_chatId: number, _text: string, _options?: object): Promise<object> => ({ message_id: 1 }));
  const recordTelegramTurn = vi.fn();
  const log = vi.fn();
  const turnErrors = (): unknown[] => log.mock.calls.filter((call) => call[0] === 'Message handling error:').map((call) => String(call[1]));
  const getSession = vi.fn(async () => session);
  const sessionManager = {
    getSession,
    getSessionIfExists: () => session,
    getSessionId: () => 'root-session',
    recordTelegramTurn,
  } as unknown as SessionManager;
  const bot = { telegram: { sendMessage } } as unknown as Telegraf;
  const handler = new MessageHandler(bot, sessionManager, new Set<number>(), log);
  let turns = 0;
  return {
    sendMessage,
    notices: (text: string) => sendMessage.mock.calls.filter((call) => call[1] === text),
    /** Runs exactly one turn; fails if it threw instead of reaching `done` with the answer. */
    wake: async () => {
      turns += 1;
      // A wake is ignored until the previous turn has released its slot.
      await waitFor(() => {
        if (getSession.mock.calls.length < turns) handler.wakeIdleSession(route);
        expect(getSession).toHaveBeenCalledTimes(turns);
      });
      await waitFor(() => expect(recordTelegramTurn.mock.calls.length + turnErrors().length).toBe(turns));
      expect(turnErrors()).toEqual([]);
      expect(recordTelegramTurn.mock.calls[turns - 1]![2]).toBe('ok');
      await waitFor(() => expect(session.state).toBe('idle'));
    },
  };
}

function unconfinedSession(): AgentSession {
  const session = rootSession(() => reportSandboxUnavailable('W'));
  closers.push(() => session.close());
  return session;
}

describe('notices on a synthetic wake-idle turn', () => {
  it('delivers the sandbox warning to the right chat and topic, once, and completes the turn', async () => {
    const h = harness(unconfinedSession());
    await h.wake();
    expect(h.notices(WARNING)).toEqual([[route.chatId, WARNING, { message_thread_id: 42 }]]);
    await h.wake();
    expect(h.notices(WARNING)).toHaveLength(1);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('429'))],
    ['throws synchronously', () => { throw new Error('broken client'); }],
  ])('a send that %s leaves the turn intact; the next unconfined command warns again, once', async (_name, fail) => {
    const h = harness(unconfinedSession());
    let failures = 1;
    h.sendMessage.mockImplementation((_chat, text) =>
      text === WARNING && failures-- > 0 ? fail() : Promise.resolve({ message_id: 1 }));
    await h.wake();
    expect(h.notices(WARNING)).toHaveLength(1);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('sandbox-unavailable notice send failed'), expect.any(Error));
    await h.wake();
    expect(h.notices(WARNING)).toHaveLength(2);
    await h.wake();
    expect(h.notices(WARNING)).toHaveLength(2);
  });

  it('a warning with no route does not count as shown', async () => {
    const session = unconfinedSession();
    const warning = async () => (await runTurn(session, 'go')).find(isStandaloneNotice);
    await deliverStandaloneNotice((await warning())!, {} as Context);
    expect((await warning())?.text).toBe('W');
    expect(await warning()).toBeUndefined();
  });

  it('delivers the model-fallback notice the same way', async () => {
    const session = {
      state: 'idle',
      getInputStreamRef: () => undefined,
      sendMessageStream: async function* (): AsyncGenerator<OutputEvent> {
        yield { type: 'notice', kind: 'model-fallback', text: 'Switched' };
        yield { type: 'message', message: { role: 'assistant', content: 'ok' } } as OutputEvent;
        yield { type: 'done' } as OutputEvent;
      },
    } as unknown as IAgentSession;
    const h = harness(session);
    await h.wake();
    expect(h.notices('Switched')).toEqual([[route.chatId, 'Switched', { message_thread_id: 42 }]]);
  });
});
