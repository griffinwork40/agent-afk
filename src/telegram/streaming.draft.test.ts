/**
 * Tests for streaming.draft — sendOrEditDraft, finalizeDraft, DraftState lifecycle.
 *
 * Covers:
 * - Draft lifecycle: create (first call generates integer draft_id) → update → finalize
 * - Throttle gate: calls within DRAFT_THROTTLE_MS are skipped
 * - force=true bypasses the throttle
 * - 429 retry: honors retry_after, retries once, then silently gives up
 * - Group-chat fallback: streamResponse uses sendOrEdit (not callApi) for groups
 * - finalizeDraft: sends sendMessage replacing the draft, falls back to plain text
 * - finalizeDraft: multi-chunk path (text > 4096 chars splits into multiple sendMessage calls)
 * - MAX_DRAFT_RETRY_AFTER_MS: retry_after near and above cap is clamped correctly
 * - Abnormal-stream-end: streamResponse finalizes draft when no terminal event fires
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TelegramError } from 'telegraf';
import type { Context } from 'telegraf';
import {
  DRAFT_THROTTLE_MS,
  MAX_DRAFT_RETRY_AFTER_MS,
  makeDraftState,
  sendOrEditDraft,
  finalizeDraft,
  type DraftState,
} from './streaming.draft.js';

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal Context mock whose `telegram.callApi` and
 * `telegram.sendMessage` are vi.fn() spies.
 */
function makeCtx(): {
  ctx: Context;
  callApi: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
} {
  const callApi = vi.fn().mockResolvedValue({});
  const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });

  const ctx = {
    chat: { id: 100, type: 'private' as const },
    telegram: {
      callApi,
      sendMessage,
    },
  } as unknown as Context;

  return { ctx, callApi, sendMessage };
}

function make429(retryAfterSecs = 1): TelegramError {
  return new TelegramError({
    error_code: 429,
    description: `Too Many Requests: retry after ${retryAfterSecs}`,
    parameters: { retry_after: retryAfterSecs },
  });
}

// ---------------------------------------------------------------------------
// makeDraftState
// ---------------------------------------------------------------------------

describe('makeDraftState', () => {
  it('returns a zeroed DraftState', () => {
    const s = makeDraftState();
    expect(s.draftId).toBeNull();
    expect(s.lastDraftAt).toBe(0);
    expect(s.isDraftMode).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// sendOrEditDraft — first call generates draft_id
// ---------------------------------------------------------------------------

describe('sendOrEditDraft — first call', () => {
  it('generates an integer draftId and sets isDraftMode on the first call', async () => {
    const { ctx } = makeCtx();
    const state: DraftState = makeDraftState();
    await sendOrEditDraft(state, ctx, 100, 'Hello');
    expect(state.draftId).not.toBeNull();
    expect(typeof state.draftId).toBe('number');
    expect(state.draftId!).toBeGreaterThan(0);
    expect(state.isDraftMode).toBe(true);
  });

  it('calls callApi("sendMessageDraft") with the generated draft_id', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();
    await sendOrEditDraft(state, ctx, 100, 'Hello');
    expect(callApi).toHaveBeenCalledOnce();
    const [method, params] = callApi.mock.calls[0] as [string, Record<string, unknown>];
    expect(method).toBe('sendMessageDraft');
    expect(params['chat_id']).toBe(100);
    expect(params['draft_id']).toBe(state.draftId);
    expect(typeof params['text']).toBe('string');
  });

  it('updates lastDraftAt after a successful call', async () => {
    const { ctx } = makeCtx();
    const state: DraftState = makeDraftState();
    const before = Date.now();
    await sendOrEditDraft(state, ctx, 100, 'Hello');
    expect(state.lastDraftAt).toBeGreaterThanOrEqual(before);
  });
});

// ---------------------------------------------------------------------------
// sendOrEditDraft — reuses the same draft_id on subsequent calls
// ---------------------------------------------------------------------------

describe('sendOrEditDraft — stable draft_id across updates', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('reuses the same draft_id for every update in a turn', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    await sendOrEditDraft(state, ctx, 100, 'chunk 1');
    const firstId = state.draftId;

    // Advance past throttle so the second call goes through.
    await vi.advanceTimersByTimeAsync(DRAFT_THROTTLE_MS + 10);
    await sendOrEditDraft(state, ctx, 100, 'chunk 2');

    expect(callApi).toHaveBeenCalledTimes(2);
    const secondParams = callApi.mock.calls[1]![1] as Record<string, unknown>;
    expect(secondParams['draft_id']).toBe(firstId);
  });
});

// ---------------------------------------------------------------------------
// sendOrEditDraft — throttle gate
// ---------------------------------------------------------------------------

describe('sendOrEditDraft — throttle gate', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('skips a call when within DRAFT_THROTTLE_MS', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    await sendOrEditDraft(state, ctx, 100, 'first');
    // Immediately call again without advancing time.
    await sendOrEditDraft(state, ctx, 100, 'second');

    // Only the first call should have gone through.
    expect(callApi).toHaveBeenCalledOnce();
  });

  it('allows a call after DRAFT_THROTTLE_MS has elapsed', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    await sendOrEditDraft(state, ctx, 100, 'first');
    await vi.advanceTimersByTimeAsync(DRAFT_THROTTLE_MS + 10);
    await sendOrEditDraft(state, ctx, 100, 'second');

    expect(callApi).toHaveBeenCalledTimes(2);
  });

  it('bypasses the throttle when force=true', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    await sendOrEditDraft(state, ctx, 100, 'first');
    // Don't advance time — force should bypass the gate.
    await sendOrEditDraft(state, ctx, 100, 'forced', true);

    expect(callApi).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// sendOrEditDraft — 429 retry
// ---------------------------------------------------------------------------

describe('sendOrEditDraft — 429 retry', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('retries once after retry_after on a 429 and succeeds', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();
    let attempt = 0;

    callApi.mockImplementation(async () => {
      attempt++;
      if (attempt === 1) throw make429(1);
      return {};
    });

    const p = sendOrEditDraft(state, ctx, 100, 'text');
    await vi.advanceTimersByTimeAsync(1100);
    await p;

    expect(attempt).toBe(2);
    expect(state.lastDraftAt).toBeGreaterThan(0);
  }, 15_000);

  it('silently gives up after the retry also fails', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    callApi.mockRejectedValue(make429(1));

    const p = sendOrEditDraft(state, ctx, 100, 'text');
    await vi.advanceTimersByTimeAsync(1100);
    // Must not throw.
    await expect(p).resolves.toBeUndefined();
  }, 15_000);

  it('silently ignores non-429 errors', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    callApi.mockRejectedValue(new TelegramError({
      error_code: 400,
      description: 'Bad Request: chat not found',
    }));

    // Must not throw.
    await expect(sendOrEditDraft(state, ctx, 100, 'text')).resolves.toBeUndefined();
  });

  it('non-429 error on first call stamps lastDraftAt so the throttle gate blocks the next call', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    // First call fails with a non-429 error.
    callApi.mockRejectedValue(new TelegramError({
      error_code: 403,
      description: 'Forbidden: bot was blocked by the user',
    }));
    await sendOrEditDraft(state, ctx, 100, 'first');

    // lastDraftAt must be stamped (> 0) even though the call failed — the
    // throttle gate is keyed on lastDraftAt > 0, not isDraftMode.
    expect(state.lastDraftAt).toBeGreaterThan(0);

    // The next call (within DRAFT_THROTTLE_MS) must be suppressed by the gate.
    callApi.mockResolvedValue({});
    // Regenerate draftId since it was cleared by the error handler.
    // sendOrEditDraft re-generates it internally, so just call it again.
    await sendOrEditDraft(state, ctx, 100, 'second');

    // callApi was called only once (the first failing call); the second was throttled.
    expect(callApi).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// sendOrEditDraft — entity-parse fallback clears draftId (PR #5618 fix)
// ---------------------------------------------------------------------------
//
// After a successful plain-text retry on a 400 entity-parse error, draftId
// must be cleared so the next sendOrEditDraft call starts fresh instead of
// re-entering with the stale ID, rebuilding HTML, and hitting the same 400.

describe('sendOrEditDraft — entity-parse fallback clears draftId', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('clears draftId after a successful plain-text fallback', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    // First call succeeds to establish a draftId.
    await sendOrEditDraft(state, ctx, 100, 'first');
    expect(state.draftId).not.toBeNull();
    const originalDraftId = state.draftId;

    // Advance past the throttle window so the next call is not suppressed.
    await vi.advanceTimersByTimeAsync(DRAFT_THROTTLE_MS + 10);

    // Second call: callApi rejects with a 400 entity-parse error on the
    // first (HTML) attempt, then succeeds on the plain-text retry.
    let entityParseHit = false;
    callApi.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if ((params as { parse_mode?: string }).parse_mode === 'HTML') {
        entityParseHit = true;
        throw new TelegramError({
          error_code: 400,
          description: "can't parse entities: unclosed tag",
        });
      }
      // Plain-text retry (no parse_mode) succeeds.
      return {};
    });

    await sendOrEditDraft(state, ctx, 100, 'second');

    // The HTML attempt must have fired (triggering the entity-parse branch).
    expect(entityParseHit).toBe(true);
    // draftId must be cleared so the next call does not reuse the stale ID.
    expect(state.draftId).toBeNull();
    // Sanity: it was non-null before this call.
    expect(originalDraftId).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// sendOrEditDraft — 429 retry exhaustion throttle (PR #5328 regression guard)
// ---------------------------------------------------------------------------
//
// After both attempts (first + retry) exhaust on 429, lastDraftAt is stamped
// and isDraftMode stays false.  The throttle gate uses lastDraftAt > 0 (not
// isDraftMode) so the immediate next call is suppressed even though
// isDraftMode=false — preventing a burst against the 20/5 s rate-limit budget
// right after recovery.

describe('sendOrEditDraft — 429 retry exhaustion throttle', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('stamps lastDraftAt after retry exhaustion even though isDraftMode stays false', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    callApi.mockRejectedValue(make429(1));

    const p = sendOrEditDraft(state, ctx, 100, 'text');
    await vi.advanceTimersByTimeAsync(1100);
    await p;

    expect(state.isDraftMode).toBe(false);
    expect(state.lastDraftAt).toBeGreaterThan(0);
  }, 15_000);

  it('immediate subsequent call after retry exhaustion is suppressed (throttle gate fires on lastDraftAt, not isDraftMode)', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    // Both attempts fail → lastDraftAt stamped, isDraftMode=false.
    callApi.mockRejectedValue(make429(1));
    const p = sendOrEditDraft(state, ctx, 100, 'text');
    await vi.advanceTimersByTimeAsync(1100);
    await p;

    // callApi was called twice (first attempt + retry).
    const callsAfterExhaustion = callApi.mock.calls.length;
    expect(callsAfterExhaustion).toBe(2);
    expect(state.lastDraftAt).toBeGreaterThan(0);
    expect(state.isDraftMode).toBe(false);

    // Restore to success for the next call so we can observe suppression.
    callApi.mockResolvedValue({});

    // Immediate subsequent call — no time advance — must be suppressed.
    await sendOrEditDraft(state, ctx, 100, 'immediate-next');
    expect(callApi).toHaveBeenCalledTimes(callsAfterExhaustion); // no new call
  }, 15_000);

  it('call after DRAFT_THROTTLE_MS window following retry exhaustion is allowed', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    // Exhaust both attempts.
    callApi.mockRejectedValue(make429(1));
    const p = sendOrEditDraft(state, ctx, 100, 'text');
    await vi.advanceTimersByTimeAsync(1100);
    await p;
    const callsAfterExhaustion = callApi.mock.calls.length;

    // Restore to success.
    callApi.mockResolvedValue({});

    // Advance past throttle window and call again — must go through.
    await vi.advanceTimersByTimeAsync(DRAFT_THROTTLE_MS + 1);
    await sendOrEditDraft(state, ctx, 100, 'after-window');
    expect(callApi).toHaveBeenCalledTimes(callsAfterExhaustion + 1);
  }, 15_000);

  it('exact throttle boundary (elapsed === DRAFT_THROTTLE_MS) passes through', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    // First call succeeds → lastDraftAt set.
    await sendOrEditDraft(state, ctx, 100, 'first');
    expect(callApi).toHaveBeenCalledTimes(1);

    // Advance to exactly DRAFT_THROTTLE_MS: condition is `< DRAFT_THROTTLE_MS`,
    // which is false at equality, so the call passes through.
    await vi.advanceTimersByTimeAsync(DRAFT_THROTTLE_MS);
    await sendOrEditDraft(state, ctx, 100, 'boundary');
    expect(callApi).toHaveBeenCalledTimes(2);
  });

  it('1 ms inside throttle window is suppressed', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    await sendOrEditDraft(state, ctx, 100, 'first');
    await vi.advanceTimersByTimeAsync(DRAFT_THROTTLE_MS - 1);
    await sendOrEditDraft(state, ctx, 100, 'too-soon');
    expect(callApi).toHaveBeenCalledTimes(1); // second was throttled
  });

  it('fresh first call (lastDraftAt === 0, near epoch) is never throttled', async () => {
    const { ctx, callApi } = makeCtx();
    // Manually construct a state that looks like it was recently stamped but
    // is actually a brand-new turn (lastDraftAt === 0).
    const state: DraftState = { draftId: null, lastDraftAt: 0, isDraftMode: false };

    // A clock inside the throttle interval verifies the sentinel bypass.
    vi.setSystemTime(1);
    await sendOrEditDraft(state, ctx, 100, 'brand-new');
    expect(callApi).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// sendOrEditDraft — entity-parse fallback (callDraftApi 400 branch)
// ---------------------------------------------------------------------------
//
// When Bot API returns 400 "can't parse entities" on a sendMessageDraft call,
// callDraftApi retries the same draft update as plain text (no parse_mode) so
// the content reaches the user even when the HTML formatter emits a broken tag.
// The retry must use the raw markdown text, NOT the HTML string — otherwise
// literal `<b>`, `&amp;` etc. leak into the visible message.

describe('sendOrEditDraft — entity-parse fallback', () => {
  function makeEntityParseError(): TelegramError {
    return new TelegramError({
      error_code: 400,
      description: "can't parse entities: unclosed tag at byte offset 42",
    });
  }

  it('retries as plain text when the first call gets a 400 entity-parse error', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();
    let attempt = 0;

    callApi.mockImplementation(async () => {
      attempt++;
      if (attempt === 1) throw makeEntityParseError();
      return {};
    });

    await sendOrEditDraft(state, ctx, 100, 'Hello **world**');

    expect(attempt).toBe(2);
    // The retry call must have no parse_mode (plain text).
    const retryParams = callApi.mock.calls[1]![1] as Record<string, unknown>;
    expect(retryParams['parse_mode']).toBeUndefined();
    // State must reflect success.
    expect(state.isDraftMode).toBe(true);
    expect(state.lastDraftAt).toBeGreaterThan(0);
  });

  it('plain-text retry sends raw text, not HTML', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();
    const rawText = 'Hello **world** & <friends>';
    let attempt = 0;

    callApi.mockImplementation(async () => {
      attempt++;
      if (attempt === 1) throw makeEntityParseError();
      return {};
    });

    await sendOrEditDraft(state, ctx, 100, rawText);

    // The retry's text param must be the raw input, not the HTML-converted version.
    // Raw text must NOT contain HTML entities like &amp; or tags like <b>.
    const retryParams = callApi.mock.calls[1]![1] as Record<string, unknown>;
    const retryText = retryParams['text'] as string;
    expect(retryText).toBe(rawText);
    expect(retryText).not.toContain('&amp;');
    expect(retryText).not.toContain('<b>');
  });

  it('clears draftId when both HTML and plain-text attempts fail', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();

    callApi.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params['parse_mode'] === 'HTML') throw makeEntityParseError();
      // Plain-text retry also fails.
      throw new TelegramError({ error_code: 400, description: 'Bad Request: message is too long' });
    });

    // Must not throw — draft updates are cosmetic.
    await expect(sendOrEditDraft(state, ctx, 100, 'text')).resolves.toBeUndefined();
    expect(state.draftId).toBeNull();
    expect(state.isDraftMode).toBe(false);
    expect(state.lastDraftAt).toBeGreaterThan(0);
  });

  it('stamps lastDraftAt after successful plain-text fallback', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();
    let attempt = 0;

    callApi.mockImplementation(async () => {
      attempt++;
      if (attempt === 1) throw makeEntityParseError();
      return {};
    });

    const before = Date.now();
    await sendOrEditDraft(state, ctx, 100, 'text');
    expect(state.lastDraftAt).toBeGreaterThanOrEqual(before);
  });
});

// ---------------------------------------------------------------------------
// finalizeDraft
// ---------------------------------------------------------------------------

describe('finalizeDraft', () => {
  it('sends a sendMessage with HTML parse_mode to replace the draft', async () => {
    const { ctx, sendMessage } = makeCtx();
    const state: DraftState = { draftId: 42, lastDraftAt: Date.now(), isDraftMode: true };
    await finalizeDraft(state, ctx, 100, 'Final answer');
    expect(sendMessage).toHaveBeenCalledOnce();
    const [chatId, _text, extra] = sendMessage.mock.calls[0] as [number, string, { parse_mode?: string }];
    expect(chatId).toBe(100);
    expect(extra?.parse_mode).toBe('HTML');
  });

  it('clears isDraftMode and draftId after finalizing', async () => {
    const { ctx } = makeCtx();
    const state: DraftState = { draftId: 42, lastDraftAt: Date.now(), isDraftMode: true };
    await finalizeDraft(state, ctx, 100, 'Final answer');
    expect(state.isDraftMode).toBe(false);
    expect(state.draftId).toBeNull();
  });

  it('is a no-op when isDraftMode is false', async () => {
    const { ctx, sendMessage } = makeCtx();
    const state: DraftState = makeDraftState(); // isDraftMode = false
    await finalizeDraft(state, ctx, 100, 'text');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('falls back to plain text on a 400 entity-parse error', async () => {
    const { ctx, sendMessage } = makeCtx();
    const state: DraftState = { draftId: 42, lastDraftAt: Date.now(), isDraftMode: true };
    let attempt = 0;
    sendMessage.mockImplementation(async (_cid: number, _text: string, extra?: { parse_mode?: string }) => {
      attempt++;
      if (extra?.parse_mode === 'HTML') throw new TelegramError({ error_code: 400, description: "can't parse entities: unclosed tag" });
      return { message_id: 1 };
    });
    await finalizeDraft(state, ctx, 100, 'Final answer');
    expect(attempt).toBe(2);
    // Second call must have no parse_mode.
    const secondExtra = sendMessage.mock.calls[1]![2] as { parse_mode?: string } | undefined;
    expect(secondExtra?.parse_mode).toBeUndefined();
  });

  it('rethrows non-parse Telegram errors from finalizeDraft', async () => {
    const { ctx, sendMessage } = makeCtx();
    const state: DraftState = { draftId: 42, lastDraftAt: Date.now(), isDraftMode: true };
    const err = new TelegramError({ error_code: 403, description: 'Forbidden: bot was blocked by the user' });
    sendMessage.mockRejectedValue(err);
    await expect(finalizeDraft(state, ctx, 100, 'text')).rejects.toBe(err);
  });
});

// ---------------------------------------------------------------------------
// Group chat fallback: streamResponse uses editMessageText, not callApi
// ---------------------------------------------------------------------------

describe('streamResponse — group chat uses editMessageText fallback', () => {
  it('calls editMessageText (not callApi) in a group chat', async () => {
    const { streamResponse } = await import('./streaming.js');
    const callApi = vi.fn().mockResolvedValue({});
    const editMessageText = vi.fn().mockResolvedValue(true);
    const replies: string[] = [];

    const ctx = {
      chat: { id: 200, type: 'group' as const },
      reply: vi.fn(async (text: string) => {
        replies.push(text);
        return { message_id: replies.length, text, chat: { id: 200, type: 'group' as const }, date: 0 };
      }),
      telegram: { callApi, editMessageText, deleteMessage: vi.fn().mockResolvedValue(true) },
    } as unknown as Context;

    const session = {
      state: 'idle',
      sendMessage: vi.fn(),
      sendMessageStream: async function* () {
        yield { type: 'chunk' as const, chunk: { type: 'content' as const, content: 'Hi from group' } };
        yield { type: 'done' as const, metadata: undefined };
      },
      getOutputStream: vi.fn(),
      close: vi.fn(),
      waitForInitialization: vi.fn().mockResolvedValue({}),
      getSessionIdentity: vi.fn().mockReturnValue({}),
      getSessionMetadata: vi.fn().mockReturnValue({}),
      getQuery: vi.fn(),
      getLastResponseMetadata: vi.fn().mockReturnValue(null),
      interrupt: vi.fn(),
      setModel: vi.fn(),
      setPermissionMode: vi.fn(),
      supportedCommands: vi.fn().mockResolvedValue([]),
      supportedModels: vi.fn().mockResolvedValue([]),
      supportedAgents: vi.fn().mockResolvedValue([]),
      getContextUsage: vi.fn().mockResolvedValue({}),
      mcpServerStatus: vi.fn().mockResolvedValue([]),
      accountInfo: vi.fn().mockResolvedValue({}),
    } as unknown as import('../agent/types.js').IAgentSession;

    await streamResponse(ctx, session, 'hello group');

    // Group path: edit preview was used, draft callApi was NOT.
    expect(callApi).not.toHaveBeenCalledWith('sendMessageDraft', expect.anything());
    expect(editMessageText).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Private chat: streamResponse uses sendMessageDraft, not editMessageText
// ---------------------------------------------------------------------------

describe('streamResponse — private chat uses sendMessageDraft', () => {
  it('calls callApi("sendMessageDraft") and does NOT call editMessageText', async () => {
    const { streamResponse } = await import('./streaming.js');
    const callApi = vi.fn().mockResolvedValue({});
    const editMessageText = vi.fn().mockResolvedValue(true);
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 99 });

    const ctx = {
      chat: { id: 300, type: 'private' as const },
      reply: vi.fn().mockResolvedValue({ message_id: 1, text: '', chat: { id: 300 }, date: 0 }),
      telegram: { callApi, editMessageText, sendMessage, deleteMessage: vi.fn().mockResolvedValue(true) },
    } as unknown as Context;

    const session = {
      state: 'idle',
      sendMessage: vi.fn(),
      sendMessageStream: async function* () {
        yield { type: 'chunk' as const, chunk: { type: 'content' as const, content: 'Draft answer' } };
        yield { type: 'done' as const, metadata: undefined };
      },
      getOutputStream: vi.fn(),
      close: vi.fn(),
      waitForInitialization: vi.fn().mockResolvedValue({}),
      getSessionIdentity: vi.fn().mockReturnValue({}),
      getSessionMetadata: vi.fn().mockReturnValue({}),
      getQuery: vi.fn(),
      getLastResponseMetadata: vi.fn().mockReturnValue(null),
      interrupt: vi.fn(),
      setModel: vi.fn(),
      setPermissionMode: vi.fn(),
      supportedCommands: vi.fn().mockResolvedValue([]),
      supportedModels: vi.fn().mockResolvedValue([]),
      supportedAgents: vi.fn().mockResolvedValue([]),
      getContextUsage: vi.fn().mockResolvedValue({}),
      mcpServerStatus: vi.fn().mockResolvedValue([]),
      accountInfo: vi.fn().mockResolvedValue({}),
    } as unknown as import('../agent/types.js').IAgentSession;

    await streamResponse(ctx, session, 'hello private');

    // Private path: draft API was used.
    expect(callApi).toHaveBeenCalledWith('sendMessageDraft', expect.objectContaining({ chat_id: 300 }));
    // The in-place edit path must NOT have been used.
    expect(editMessageText).not.toHaveBeenCalled();
    // Finalize: a plain sendMessage was sent to replace the draft.
    expect(sendMessage).toHaveBeenCalledWith(300, expect.any(String), expect.objectContaining({ parse_mode: 'HTML' }));
    // No separate placeholder reply (ctx.reply is for groups).
    expect(ctx.reply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// finalizeDraft — multi-chunk path (text > 4096 chars)
// ---------------------------------------------------------------------------
//
// When the final answer exceeds Telegram's 4096-char limit, splitLongMessage
// returns multiple chunks and finalizeDraft must call sendMessage for each one.

describe('finalizeDraft — multi-chunk path', () => {
  it('calls sendMessage once per chunk when text exceeds 4096 chars', async () => {
    const { ctx, sendMessage } = makeCtx();
    const state: DraftState = { draftId: 42, lastDraftAt: Date.now(), isDraftMode: true };

    // Build a plain ASCII string that is definitely > 4096 chars so
    // splitLongMessage produces at least 2 chunks.
    const longText = 'A'.repeat(5000);

    await finalizeDraft(state, ctx, 100, longText);

    // Must have been called more than once (one call per chunk).
    expect(sendMessage.mock.calls.length).toBeGreaterThan(1);
    // Every call must target the correct chatId.
    for (const call of sendMessage.mock.calls) {
      expect(call[0]).toBe(100);
    }
    // State is cleared after finalization regardless of chunk count.
    expect(state.isDraftMode).toBe(false);
    expect(state.draftId).toBeNull();
  });

  it('falls back to plain text for every chunk on a 400 entity-parse error', async () => {
    const { ctx, sendMessage } = makeCtx();
    const state: DraftState = { draftId: 42, lastDraftAt: Date.now(), isDraftMode: true };

    const longText = 'B'.repeat(5000);
    let htmlAttempts = 0;

    sendMessage.mockImplementation(async (_cid: number, _text: string, extra?: { parse_mode?: string }) => {
      if (extra?.parse_mode === 'HTML') {
        htmlAttempts++;
        throw new TelegramError({ error_code: 400, description: "can't parse entities: unclosed tag" });
      }
      return { message_id: 1 };
    });

    await finalizeDraft(state, ctx, 100, longText);

    // The HTML path was attempted exactly once (the first chunk triggers the
    // fallback; the entire message is then re-sent as plain text chunks).
    expect(htmlAttempts).toBe(1);
    // Plain-text calls must have fired (at least one per chunk of longText).
    const plainCalls = sendMessage.mock.calls.filter(
      (c) => (c[2] as { parse_mode?: string } | undefined)?.parse_mode === undefined,
    );
    expect(plainCalls.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// MAX_DRAFT_RETRY_AFTER_MS — near-cap and over-cap clamping
// ---------------------------------------------------------------------------
//
// callDraftApi honors `retry_after` up to MAX_DRAFT_RETRY_AFTER_MS (30 s).
// A retry_after value at or above the cap must be clamped to the cap so the
// bot never sleeps longer than 30 s for a draft update.

describe('MAX_DRAFT_RETRY_AFTER_MS — retry_after clamping', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('MAX_DRAFT_RETRY_AFTER_MS is 30 000 ms', () => {
    expect(MAX_DRAFT_RETRY_AFTER_MS).toBe(30_000);
  });

  it('retry_after exactly at cap (30 s) is honored without exceeding the cap', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();
    let attempt = 0;

    callApi.mockImplementation(async () => {
      attempt++;
      if (attempt === 1) {
        // 429 with retry_after == cap (30 s).
        throw new TelegramError({
          error_code: 429,
          description: 'Too Many Requests: retry after 30',
          parameters: { retry_after: 30 },
        });
      }
      return {};
    });

    const p = sendOrEditDraft(state, ctx, 100, 'text');
    // Advance exactly MAX_DRAFT_RETRY_AFTER_MS — the retry must fire now.
    await vi.advanceTimersByTimeAsync(MAX_DRAFT_RETRY_AFTER_MS);
    await p;

    expect(attempt).toBe(2);
    expect(state.lastDraftAt).toBeGreaterThan(0);
  }, 60_000);

  it('retry_after above cap (e.g. 60 s) is clamped to MAX_DRAFT_RETRY_AFTER_MS', async () => {
    const { ctx, callApi } = makeCtx();
    const state: DraftState = makeDraftState();
    let attempt = 0;

    callApi.mockImplementation(async () => {
      attempt++;
      if (attempt === 1) {
        // 429 with retry_after well above cap.
        throw new TelegramError({
          error_code: 429,
          description: 'Too Many Requests: retry after 60',
          parameters: { retry_after: 60 },
        });
      }
      return {};
    });

    // If the sleep were 60 s the promise would still be pending at 30 s + 1 ms.
    // With clamping the retry fires at MAX_DRAFT_RETRY_AFTER_MS.
    const p = sendOrEditDraft(state, ctx, 100, 'text');
    await vi.advanceTimersByTimeAsync(MAX_DRAFT_RETRY_AFTER_MS + 1);
    await p;

    // Both attempts must have fired (the second one after the clamped sleep).
    expect(attempt).toBe(2);
    expect(state.lastDraftAt).toBeGreaterThan(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Abnormal-stream-end with draft mode
// ---------------------------------------------------------------------------
//
// When the stream ends without a terminal event (e.g. iterator exhausted with
// no `done` event) and isDraftMode is true, streamResponse must finalize the
// draft via sendMessage so the user receives the partial answer.

describe('streamResponse — abnormal-stream-end with draft mode', () => {
  it('finalizes the draft via sendMessage when the stream ends without a done event', async () => {
    const { streamResponse } = await import('./streaming.js');
    const callApi = vi.fn().mockResolvedValue({});
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 77 });

    const ctx = {
      chat: { id: 400, type: 'private' as const },
      reply: vi.fn().mockResolvedValue({ message_id: 1, text: '', chat: { id: 400 }, date: 0 }),
      telegram: {
        callApi,
        sendMessage,
        deleteMessage: vi.fn().mockResolvedValue(true),
      },
    } as unknown as Context;

    const session = {
      state: 'idle',
      sendMessage: vi.fn(),
      // Stream yields one content chunk then ends WITHOUT a `done` event —
      // simulating a truncated/abnormal stream end.
      sendMessageStream: async function* () {
        yield { type: 'chunk' as const, chunk: { type: 'content' as const, content: 'Partial answer' } };
        // Generator returns without yielding `done`.
      },
      getOutputStream: vi.fn(),
      close: vi.fn(),
      waitForInitialization: vi.fn().mockResolvedValue({}),
      getSessionIdentity: vi.fn().mockReturnValue({}),
      getSessionMetadata: vi.fn().mockReturnValue({}),
      getQuery: vi.fn(),
      getLastResponseMetadata: vi.fn().mockReturnValue(null),
      interrupt: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn(),
      setPermissionMode: vi.fn(),
      supportedCommands: vi.fn().mockResolvedValue([]),
      supportedModels: vi.fn().mockResolvedValue([]),
      supportedAgents: vi.fn().mockResolvedValue([]),
      getContextUsage: vi.fn().mockResolvedValue({}),
      mcpServerStatus: vi.fn().mockResolvedValue([]),
      accountInfo: vi.fn().mockResolvedValue({}),
    } as unknown as import('../agent/types.js').IAgentSession;

    await streamResponse(ctx, session, 'hello');

    // The draft was used (sendMessageDraft was called with our chatId).
    expect(callApi).toHaveBeenCalledWith('sendMessageDraft', expect.objectContaining({ chat_id: 400 }));

    // Despite no `done` event, the partial answer must have been finalized via
    // a plain sendMessage (the abnormal-exit path in runStreamLoop).
    expect(sendMessage).toHaveBeenCalledWith(
      400,
      expect.any(String),
      expect.objectContaining({ parse_mode: 'HTML' }),
    );
  });
});
