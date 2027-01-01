/**
 * Tests for model-fallback notice handling in processInlineEvent (#4940).
 *
 * Covers:
 *  - F1: dropped notice logs via console.error (always visible in production)
 *  - F2: undefined route is logged via debugLog, notice is not sent
 *  - F4: delivered notice is logged via debugLog
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockDebugLog = vi.hoisted(() => vi.fn());
vi.mock('../utils/debug.js', () => ({ debugLog: mockDebugLog }));

import { processInlineEvent } from './streaming.loop.js';
import { streamResponse } from './streaming.js';
import { formatCompactionNoticeText, type CompactionNotice } from '../agent/compaction-notice.js';
import type { IAgentSession, OutputEvent } from '../agent/types.js';
import type { StreamState } from './streaming.handlers.js';
import type { ContentRunState } from './streaming.loop.js';
import type { Context } from 'telegraf';

function makeState(): StreamState {
  return {
    accumulated: '',
    answerText: '',
    sentMessage: null,
    sawTerminalEvent: false,
    progressEntries: [],
  } as unknown as StreamState;
}

function makeRun(): ContentRunState {
  return { contentRunStartAccumulated: 0, contentRunStartAnswer: 0, inContentRun: false };
}

function makeCtx(chatId: number | undefined): Context {
  const sendMessage = vi.fn().mockResolvedValue({});
  return {
    chat: chatId !== undefined ? { id: chatId } : undefined,
    message: chatId !== undefined ? { chat: { id: chatId }, message_thread_id: undefined } : undefined,
    telegram: { sendMessage },
  } as unknown as Context;
}

const livePreview = () => 'preview';

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mockDebugLog.mockClear();
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('processInlineEvent — model-fallback notice', () => {
  it('F4: logs delivery when route resolves', async () => {
    const ctx = makeCtx(999);
    const event = { type: 'notice' as const, kind: 'model-fallback' as const, text: 'Switched to claude-haiku' };
    await processInlineEvent(event, makeState(), makeRun(), ctx, 999, livePreview);
    expect(mockDebugLog).toHaveBeenCalledWith(
      expect.stringContaining('model-fallback notice delivered'),
      expect.any(Number),
      expect.any(String),
      'Switched to claude-haiku',
    );
    // sendMessage must have been called with the correct chatId and notice text.
    const sendMessage = ctx.telegram.sendMessage as ReturnType<typeof vi.fn>;
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage.mock.calls[0]![0]).toBe(999);
    expect(sendMessage.mock.calls[0]![1]).toBe('Switched to claude-haiku');
  });

  it('F2: logs and skips send when routeFromCtx returns undefined', async () => {
    // ctx with no chat → routeFromCtx returns undefined
    const ctx = makeCtx(undefined);
    const event = { type: 'notice' as const, kind: 'model-fallback' as const, text: 'Switched to gpt-4o' };
    await processInlineEvent(event, makeState(), makeRun(), ctx, 0, livePreview);
    expect(mockDebugLog).toHaveBeenCalledWith(
      expect.stringContaining('routeFromCtx returned undefined'),
      expect.any(String),
    );
    // telegram.sendMessage must NOT have been called
    expect((ctx.telegram.sendMessage as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it('F1: logs via console.error when sendMessage rejects (dropped notice)', async () => {
    const ctx = makeCtx(777);
    const sendErr = new Error('network error');
    (ctx.telegram.sendMessage as ReturnType<typeof vi.fn>).mockRejectedValue(sendErr);
    const event = { type: 'notice' as const, kind: 'model-fallback' as const, text: 'Switched to fallback' };
    // Should not throw
    await expect(
      processInlineEvent(event, makeState(), makeRun(), ctx, 777, livePreview),
    ).resolves.toBe(false);
    // Failure is always visible in production (not gated on AFK_DEBUG).
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('send failed'),
      sendErr,
    );
    // The debug log should NOT be called for the failure (we use console.error).
    expect(mockDebugLog).not.toHaveBeenCalledWith(
      expect.stringContaining('send failed'),
      expect.anything(),
    );
  });

  it('returns false in all cases', async () => {
    const ctx = makeCtx(123);
    const event = { type: 'notice' as const, kind: 'model-fallback' as const, text: 'x' };
    const result = await processInlineEvent(event, makeState(), makeRun(), ctx, 123, livePreview);
    expect(result).toBe(false);
  });
});

const started = '<i>ℹ Compacting earlier turns…</i>';
const summarized = '<i>ℹ Earlier turns summarized · ~31k tokens freed · 6s</i>';
const thinking = 'Thinking…';
const outcomes = [
  ['summarized', summarized],
  ['tool-results-cleared', '<i>ℹ Cleared 3 old tool results · ~2 KB freed · 6s</i>'],
  ['failed', "<i>ℹ Couldn't summarize earlier turns</i>"],
  ['cancelled', thinking],
  ['unchanged', thinking],
] as const;

function compactionEvent(compaction: CompactionNotice): OutputEvent {
  return { type: 'notice', kind: 'compaction', text: formatCompactionNoticeText(compaction), compaction };
}

function previewTransport(chatType: 'private' | 'supergroup') {
  const reply = vi.fn().mockResolvedValue({ message_id: 7 });
  const sendMessage = vi.fn().mockResolvedValue({ message_id: 8 });
  const edits: string[] = [];
  const edit = vi.fn(async (_chatId: number, _messageId: number, _inlineId: undefined, text: string) => { edits.push(text); });
  const draft = vi.fn(async (_method: string, { text }: { text: string }) => { edits.push(text); });
  const deleteMessage = vi.fn().mockResolvedValue(true);
  const ctx = {
    chat: { id: 123, type: chatType }, reply,
    telegram: { sendMessage, editMessageText: edit, callApi: draft, deleteMessage },
  } as unknown as Context;
  return { ctx, reply, sendMessage, edits, edit, draft, deleteMessage };
}

const startNotice = compactionEvent({ phase: 'started', trigger: 'token_threshold', startedAt: 1 });
const endNotice = (outcome: (typeof outcomes)[number][0]) => compactionEvent({
  phase: 'ended', trigger: 'token_threshold', elapsedMs: 6000, outcome,
  ...(outcome === 'summarized' ? { tokensFreed: 31_000 } : {}),
  ...(outcome === 'tool-results-cleared' ? { toolResultsCleared: 3, bytesReclaimed: 2048 } : {}),
});

describe.each(['supergroup', 'private'] as const)('compaction preview in %s', (chatType) => {
  it.each(outcomes)('replaces the started line for %s, even inside the edit throttle', async (outcome, expected) => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const { ctx, edits, edit, draft, reply, sendMessage, deleteMessage } = previewTransport(chatType);
    const session = {
      sendMessageStream: async function* () {
        yield startNotice;
        expect(edits).toEqual([started]);
        yield endNotice(outcome);
        expect(edits).toEqual([started, expected]);
        yield { type: 'done' };
      },
    } as unknown as IAgentSession;

    await streamResponse(ctx, session, 'go', undefined, { cleanFinal: true });
    expect(sendMessage).not.toHaveBeenCalled();
    if (chatType === 'private') {
      expect(reply).not.toHaveBeenCalled();
      expect(draft).toHaveBeenCalledWith('sendMessageDraft', expect.objectContaining({ text: started, parse_mode: 'HTML' }));
      expect(edits[edits.length - 1]).toBe(thinking);
    } else {
      expect(reply).toHaveBeenCalledExactlyOnceWith(thinking, { parse_mode: 'HTML' });
      expect(edit).toHaveBeenNthCalledWith(2, 123, 7, undefined, expected, { parse_mode: 'HTML' });
      expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(123, 7);
    }
  });

  it.each(['error after ended', 'iterator throws after started'] as const)('cleans up on %s without publishing the notice', async (exit) => {
    const { ctx, edits, reply, sendMessage, deleteMessage } = previewTransport(chatType);
    const error = new Error('turn failed');
    const session = {
      sendMessageStream: async function* () {
        yield startNotice;
        if (exit === 'iterator throws after started') throw error;
        yield endNotice('failed');
        yield { type: 'error', error };
      },
    } as unknown as IAgentSession;

    await expect(streamResponse(ctx, session, 'go')).rejects.toThrow('turn failed');
    expect(edits[0]).toBe(started);
    expect(sendMessage).not.toHaveBeenCalled();
    if (chatType === 'private') {
      expect(reply).not.toHaveBeenCalled();
      expect(edits[edits.length - 1]).toBe(thinking);
    } else {
      expect(reply).toHaveBeenCalledOnce();
      expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(123, 7);
    }
  });

  it('delivers the answer without making either compaction line durable', async () => {
    const { ctx, edits, reply, sendMessage } = previewTransport(chatType);
    const session = {
      sendMessageStream: async function* () {
        yield startNotice;
        yield endNotice('summarized');
        yield { type: 'message', message: { role: 'assistant', content: 'Final answer' } };
        yield { type: 'done' };
      },
    } as unknown as IAgentSession;
    const onComplete = vi.fn();
    await streamResponse(ctx, session, 'go', undefined, { cleanFinal: true, onComplete });
    expect(edits.slice(0, 2)).toEqual([started, summarized]);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith('Final answer', undefined);
    if (chatType === 'private') {
      expect(reply).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(123, 'Final answer', { parse_mode: 'HTML' });
    } else {
      expect(sendMessage).not.toHaveBeenCalled();
      expect(reply.mock.calls.map(([text]) => text)).toEqual([thinking, 'Final answer']);
    }
  });
});
