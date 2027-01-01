/** Every surface that reads session events shows the "OS sandbox unavailable" warning. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'telegraf';
import { _resetSandboxNoticeForTests, reportSandboxUnavailable } from '../agent/_lib/sandbox-notice.js';
import { projectOutputEvent } from '../agent/session-ledger-project.js';
import { ledgerRecordToItem } from '../web-server/shared/ledger-adapter.js';
import { renderLedgerRecord } from '../telegram/watch.js';
import { processInlineEvent } from '../telegram/streaming.loop.js';
import { createTranslatorState, translateOutputEvent } from './commands/acp.translate.js';
import { wireSandboxNotices } from './commands/interactive/bootstrap-wiring.js';

const text = 'OS sandbox unavailable: reason. Filesystem isolation is NOT enforced.';
const event = { type: 'notice', kind: 'sandbox-unavailable', text } as const;

afterEach(() => { _resetSandboxNoticeForTests(); });

describe('sandbox warning on each surface', () => {
  it('REPL: printed through the completion writer until torn down', () => {
    const lines: string[] = [];
    const write = (line: string): void => { lines.push(line); };
    const stop = wireSandboxNotices({ fn: write, idleFn: write });
    reportSandboxUnavailable(text);
    expect(lines.join('').replace(/\s+/g, ' ')).toContain(text);
    stop();
    _resetSandboxNoticeForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    reportSandboxUnavailable(text);
    expect(lines).toHaveLength(1);
    warn.mockRestore();
  });

  it('web dashboard and Telegram /watch: recorded in the ledger with the full text', () => {
    const record = projectOutputEvent(event);
    expect(record).toEqual({ kind: 'sandbox_unavailable', text });
    expect(ledgerRecordToItem({ ...record! })).toMatchObject({ kind: 'notice', noticeKind: 'sandbox-unavailable', text });
    expect(renderLedgerRecord(record as Parameters<typeof renderLedgerRecord>[0])).toContain(text);
  });

  it('Telegram chat: sent as its own message, so the reply cannot replace it', async () => {
    const sendMessage = vi.fn().mockResolvedValue({});
    const ctx = { chat: { id: 7 }, message: { chat: { id: 7 } }, telegram: { sendMessage } } as unknown as Context;
    const state = { accumulated: '', answerText: '' } as unknown as Parameters<typeof processInlineEvent>[1];
    const contentRun = { contentRunStartAccumulated: 0, contentRunStartAnswer: 0, inContentRun: false };
    await processInlineEvent(event, state, contentRun, ctx, 7, () => '');
    expect(sendMessage.mock.calls[0]!.slice(0, 2)).toEqual([7, `⚠️ ${text}`]);
    expect(state.accumulated).toBe('');
  });

  it('ACP: sent as agent text and never used as the session title', () => {
    const updates = translateOutputEvent(event, createTranslatorState(), { cwd: process.cwd() });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ sessionUpdate: 'agent_message_chunk', content: { type: 'text' } });
    expect(JSON.stringify(updates)).toContain(text);
  });
});
