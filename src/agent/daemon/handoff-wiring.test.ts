import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  makeDaemonElicitationHandler,
  recoverPendingHandoffs,
  answerHandoff,
  cleanupHandoff,
} from './handoff-wiring.js';
import {
  writeHandoff,
  readHandoff,
  type HandoffRecord,
} from './handoff-store.js';
import { getTaskRecord } from './lease-store.js';
import type { ElicitationRequest } from '../types/sdk-types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRequest(overrides: Partial<ElicitationRequest> = {}): ElicitationRequest {
  return {
    serverName: 'agent',
    message: 'What is your name?',
    origin: 'agent',
    type: 'text',
    ...overrides,
  };
}

function notAborted(): AbortSignal {
  return new AbortController().signal;
}

function aborted(): AbortSignal {
  const ac = new AbortController();
  ac.abort();
  return ac.signal;
}

// Suppress operator notifications — we are testing the store, not the transport.
vi.mock('../operator-notify.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../operator-notify.js')>(),
  operatorNotify: vi.fn().mockResolvedValue(undefined),
}));

// Suppress Telegram handoff sends — tests that need to verify these use the spy.
vi.mock('../../telegram/handoff-answer.js', () => ({
  sendHandoffQuestion: vi.fn().mockResolvedValue(undefined),
  clearPendingTextHandoff: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Fixture: isolated temp directories per test
// ---------------------------------------------------------------------------

let handoffsDir: string;
let queueDir: string;

beforeEach(async () => {
  handoffsDir = await mkdtemp(join(tmpdir(), 'handoff-wiring-test-'));
  queueDir = await mkdtemp(join(tmpdir(), 'handoff-queue-test-'));
});

// ---------------------------------------------------------------------------
// makeDaemonElicitationHandler
// ---------------------------------------------------------------------------

describe('makeDaemonElicitationHandler', () => {
  it('writes a handoff record and returns decline', async () => {
    const handler = makeDaemonElicitationHandler({
      taskId: 'q-handler-test',
      originalCommand: '/test-cmd',
      queueDir,
      handoffsDir,
    });

    const result = await handler(makeRequest(), { signal: notAborted(), sessionId: 'sess-1' });

    expect(result.action).toBe('decline');

    // Verify the handoff record was written
    const record = await readHandoff('q-handler-test', handoffsDir);
    expect(record).not.toBeNull();
    expect(record?.status).toBe('pending');
    expect(record?.taskId).toBe('q-handler-test');
    expect(record?.sessionId).toBe('sess-1');
    expect(record?.originalCommand).toBe('/test-cmd');
    expect(record?.requestType).toBe('ask_question');
    expect(record?.question['message']).toBe('What is your name?');
    expect(record?.question['type']).toBe('text');
  });

  it('serializes choice request fields correctly', async () => {
    const handler = makeDaemonElicitationHandler({
      taskId: 'q-choice-test',
      originalCommand: '/pick',
      handoffsDir,
    });

    const request = makeRequest({
      type: 'choice',
      choices: ['A', 'B', 'C'],
      context: 'Pick one',
      allowCustom: true,
    });
    await handler(request, { signal: notAborted() });

    const record = await readHandoff('q-choice-test', handoffsDir);
    expect(record?.question['type']).toBe('choice');
    expect(record?.question['choices']).toEqual(['A', 'B', 'C']);
    expect(record?.question['context']).toBe('Pick one');
    expect(record?.question['allowCustom']).toBe(true);
  });

  it('returns decline immediately when signal is already aborted', async () => {
    const handler = makeDaemonElicitationHandler({
      taskId: 'q-aborted-test',
      originalCommand: '/test',
      handoffsDir,
    });

    const result = await handler(makeRequest(), { signal: aborted() });
    expect(result.action).toBe('decline');

    // No record should be written
    const record = await readHandoff('q-aborted-test', handoffsDir);
    expect(record).toBeNull();
  });

  it('sends confirm question with inline keyboard via pushIfConfigured', async () => {
    const { operatorNotify } = await import('../operator-notify.js');
    const mockPush = operatorNotify as ReturnType<typeof vi.fn>;
    mockPush.mockClear();

    const handler = makeDaemonElicitationHandler({
      taskId: 'q-confirm-kb',
      originalCommand: '/deploy',
      handoffsDir,
    });

    await handler(makeRequest({ type: 'confirm', message: 'Deploy?' }), { signal: notAborted() });

    expect(mockPush).toHaveBeenCalled();
    const [, opts] = mockPush.mock.calls[0]!;
    // Inline keyboard should have Yes/No buttons with afk:h: prefix
    expect(opts?.replyMarkup).toBeDefined();
    const kb = opts.replyMarkup.inline_keyboard;
    expect(kb).toHaveLength(1);
    expect(kb[0]).toHaveLength(2);
    expect(kb[0][0].text).toBe('Yes');
    const record = await readHandoff('q-confirm-kb', handoffsDir);
    expect(record?.questionId).toEqual(expect.any(String));
    expect(kb[0][0].callback_data).toBe(`afk:h:q:1:${record?.questionId}`);
    expect(kb[0][1].text).toBe('No');
    expect(kb[0][1].callback_data).toBe(`afk:h:q:0:${record?.questionId}`);
  });

  it('sends choice question with per-option buttons via pushIfConfigured', async () => {
    const { operatorNotify } = await import('../operator-notify.js');
    const mockPush = operatorNotify as ReturnType<typeof vi.fn>;
    mockPush.mockClear();

    const handler = makeDaemonElicitationHandler({
      taskId: 'q-choice-kb',
      originalCommand: '/pick',
      handoffsDir,
    });

    await handler(
      makeRequest({ type: 'choice', choices: ['Red', 'Blue'] }),
      { signal: notAborted() },
    );

    const [, opts] = mockPush.mock.calls[0]!;
    expect(opts?.replyMarkup).toBeDefined();
    const kb = opts.replyMarkup.inline_keyboard;
    expect(kb).toHaveLength(2);
    expect(kb[0][0].text).toBe('Red');
    expect(kb[1][0].text).toBe('Blue');
  });

  it('sends text question with ForceReply', async () => {
    const { operatorNotify } = await import('../operator-notify.js');
    const mockPush = operatorNotify as ReturnType<typeof vi.fn>;
    mockPush.mockClear();

    const handler = makeDaemonElicitationHandler({
      taskId: 'q-text-kb',
      originalCommand: '/ask',
      handoffsDir,
    });

    await handler(makeRequest({ type: 'text' }), { signal: notAborted() });

    const [, opts] = mockPush.mock.calls[0]!;
    expect(opts?.replyMarkup).toEqual({ force_reply: true });
  });

  it('uses empty string for sessionId when not provided', async () => {
    const handler = makeDaemonElicitationHandler({
      taskId: 'q-no-session',
      originalCommand: '/test',
      handoffsDir,
    });

    await handler(makeRequest(), { signal: notAborted() });

    const record = await readHandoff('q-no-session', handoffsDir);
    expect(record?.sessionId).toBe('');
  });
});

// ---------------------------------------------------------------------------
// recoverPendingHandoffs
// ---------------------------------------------------------------------------

describe('recoverPendingHandoffs', () => {
  it('returns zero counts when no handoffs exist', async () => {
    const result = await recoverPendingHandoffs(handoffsDir);
    expect(result.renotified).toBe(0);
    expect(result.expired).toBe(0);
  });

  it('re-notifies pending handoffs that are within TTL', async () => {
    const record: HandoffRecord = {
      taskId: 'q-recent',
      sessionId: 'sess-1',
      question: { message: 'Are you there?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(), // just created — well within TTL
      status: 'pending',
      originalCommand: '/hello',
    };
    await writeHandoff(record, handoffsDir);

    const result = await recoverPendingHandoffs(handoffsDir);
    expect(result.renotified).toBe(1);
    expect(result.expired).toBe(0);
  });

  it('expires handoffs older than 24 hours', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1_000); // 25 hours ago
    const record: HandoffRecord = {
      taskId: 'q-old',
      sessionId: 'sess-1',
      question: { message: 'Still there?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: old.toISOString(),
      status: 'pending',
      originalCommand: '/stale',
    };
    await writeHandoff(record, handoffsDir);

    const result = await recoverPendingHandoffs(handoffsDir);
    expect(result.renotified).toBe(0);
    expect(result.expired).toBe(1);

    // Verify the record was transitioned to 'expired'
    const updated = await readHandoff('q-old', handoffsDir);
    expect(updated?.status).toBe('expired');
  });

  it('skips non-pending records (answered, expired, cancelled)', async () => {
    const base = {
      sessionId: 'sess-1',
      question: { message: 'test' } as Record<string, unknown>,
      requestType: 'ask_question' as const,
      createdAt: new Date().toISOString(),
      originalCommand: '/test',
    };
    await writeHandoff({ ...base, taskId: 'q-answered', status: 'answered', answer: 'yes' }, handoffsDir);
    await writeHandoff({ ...base, taskId: 'q-expired', status: 'expired' }, handoffsDir);
    await writeHandoff({ ...base, taskId: 'q-cancelled', status: 'cancelled' }, handoffsDir);

    const result = await recoverPendingHandoffs(handoffsDir);
    expect(result.renotified).toBe(0);
    expect(result.expired).toBe(0);
  });

  it('re-sends confirm reminder with inline keyboard (no bot)', async () => {
    const { operatorNotify } = await import('../operator-notify.js');
    const mockPush = operatorNotify as ReturnType<typeof vi.fn>;
    mockPush.mockClear();

    const record: HandoffRecord = {
      taskId: 'q-recover-confirm',
      sessionId: 'sess-1',
      question: { message: 'Deploy now?', type: 'confirm' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/deploy',
    };
    await writeHandoff(record, handoffsDir);

    await recoverPendingHandoffs(handoffsDir);

    expect(mockPush).toHaveBeenCalledTimes(1);
    const [, opts] = mockPush.mock.calls[0]!;
    expect(opts?.replyMarkup).toBeDefined();
    const kb = opts.replyMarkup.inline_keyboard;
    expect(kb).toHaveLength(1);
    expect(kb[0][0].text).toBe('Yes');
    expect(kb[0][0].callback_data).toBeDefined();
    expect(kb[0][1].text).toBe('No');
    expect(kb[0][1].callback_data).toBeDefined();
  });

  it('re-sends choice reminder with per-option buttons (no bot)', async () => {
    const { operatorNotify } = await import('../operator-notify.js');
    const mockPush = operatorNotify as ReturnType<typeof vi.fn>;
    mockPush.mockClear();

    const record: HandoffRecord = {
      taskId: 'q-recover-choice',
      sessionId: 'sess-1',
      question: { message: 'Pick one', type: 'choice', choices: ['Alpha', 'Beta'] } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/pick',
    };
    await writeHandoff(record, handoffsDir);

    await recoverPendingHandoffs(handoffsDir);

    expect(mockPush).toHaveBeenCalledTimes(1);
    const [, opts] = mockPush.mock.calls[0]!;
    expect(opts?.replyMarkup).toBeDefined();
    const kb = opts.replyMarkup.inline_keyboard;
    expect(kb).toHaveLength(2);
    expect(kb[0][0].text).toBe('Alpha');
    expect(kb[0][0].callback_data).toBeDefined();
    expect(kb[1][0].text).toBe('Beta');
    expect(kb[1][0].callback_data).toBeDefined();
  });

  it('re-sends text reminder with ForceReply (no bot)', async () => {
    const { operatorNotify } = await import('../operator-notify.js');
    const mockPush = operatorNotify as ReturnType<typeof vi.fn>;
    mockPush.mockClear();

    const record: HandoffRecord = {
      taskId: 'q-recover-text',
      sessionId: 'sess-1',
      question: { message: 'What is your name?', type: 'text' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/ask',
    };
    await writeHandoff(record, handoffsDir);

    await recoverPendingHandoffs(handoffsDir);

    expect(mockPush).toHaveBeenCalledTimes(1);
    const [, opts] = mockPush.mock.calls[0]!;
    expect(opts?.replyMarkup).toEqual({ force_reply: true });
  });

  it('handles multiple pending handoffs', async () => {
    const base = {
      sessionId: 'sess-1',
      question: { message: 'test' } as Record<string, unknown>,
      requestType: 'ask_question' as const,
      createdAt: new Date().toISOString(),
      status: 'pending' as const,
      originalCommand: '/test',
    };
    await writeHandoff({ ...base, taskId: 'q-multi-1' }, handoffsDir);
    await writeHandoff({ ...base, taskId: 'q-multi-2' }, handoffsDir);

    const result = await recoverPendingHandoffs(handoffsDir);
    expect(result.renotified).toBe(2);
  });

  it('skips sendHandoffQuestion for never handoff even when bot and route are present', async () => {
    // Finding 2 from #5375: the `never` guard fires before the `bot && record.route`
    // branch, so delivery is correctly suppressed — verify the invariant.
    const { sendHandoffQuestion } = await import('../../telegram/handoff-answer.js');
    const mockSend = sendHandoffQuestion as ReturnType<typeof vi.fn>;
    mockSend.mockClear();

    const record: HandoffRecord = {
      taskId: 'q-never-with-route',
      sessionId: 'sess-never',
      question: { message: 'Should not be asked', type: 'confirm' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/never-test',
      notifyOn: 'never',
      route: { chatId: 12345 },
    };
    await writeHandoff(record, handoffsDir);

    const fakeBot = {} as import('telegraf').Telegraf;
    const result = await recoverPendingHandoffs(handoffsDir, queueDir, fakeBot);

    // notifyOn:'never' guard fires before bot && record.route branch — delivery suppressed.
    expect(result.renotified).toBe(0);
    expect(result.expired).toBe(0);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('clears lease waiting_human_input state when handoff expires', async () => {
    const taskId = 'q-expire-lease';
    const old = new Date(Date.now() - 25 * 60 * 60 * 1_000); // 25 hours ago

    // Write an expired handoff record.
    const record: HandoffRecord = {
      taskId,
      sessionId: 'sess-expire',
      question: { message: 'Are you still there?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: old.toISOString(),
      status: 'pending',
      originalCommand: '/expire-test',
    };
    await writeHandoff(record, handoffsDir);

    // Create the lease file in 'waiting_human_input' state.
    const leasedDir = join(queueDir, 'leased');
    mkdirSync(leasedDir, { recursive: true });
    const leaseRecord = {
      id: taskId,
      command: '/expire-test',
      state: 'waiting_human_input',
      attempts: 1,
      maxAttempts: 1,
      leaseExpiry: Date.now() - 1,
      createdAt: old.getTime(),
      updatedAt: old.getTime(),
    };
    writeFileSync(join(leasedDir, `${taskId}.json`), JSON.stringify(leaseRecord));

    // Run recovery with the queueDir threaded through.
    const result = await recoverPendingHandoffs(handoffsDir, queueDir);
    expect(result.expired).toBe(1);

    // Handoff must be marked expired.
    const updated = await readHandoff(taskId, handoffsDir);
    expect(updated?.status).toBe('expired');

    // Lease is now dead-lettered: the PR's expireHandoff calls reclaimSingleLease
    // on the restored lease (handoff-expiry.ts:151). The test lease has
    // attempts: 1 === maxAttempts: 1, so it's past the retry budget and gets
    // dead-lettered rather than re-enqueued. This is the correct new contract:
    // a crashed lease that has already burned through its attempts is removed,
    // not re-leased for another (doomed) run.
    const lease = getTaskRecord(taskId, queueDir);
    expect(lease).not.toBeNull();
    expect(lease?.state).toBe('dead-letter');
  });
});

// ---------------------------------------------------------------------------
// answerHandoff + cleanupHandoff
// ---------------------------------------------------------------------------

describe('answerHandoff', () => {
  it('records an answer and returns true (first writer wins)', async () => {
    const record: HandoffRecord = {
      taskId: 'q-answer-test',
      sessionId: 'sess-1',
      question: { message: 'Name?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/test',
    };
    await writeHandoff(record, handoffsDir);

    const won = await answerHandoff('q-answer-test', 'Alice', 'telegram', handoffsDir);
    expect(won).toBe(true);

    const updated = await readHandoff('q-answer-test', handoffsDir);
    expect(updated?.status).toBe('answered');
    expect(updated?.answer).toBe('Alice');
    expect(updated?.answerSource).toBe('telegram');
  });

  it('second writer loses (CAS)', async () => {
    const record: HandoffRecord = {
      taskId: 'q-cas-test',
      sessionId: 'sess-1',
      question: { message: 'Name?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/test',
    };
    await writeHandoff(record, handoffsDir);

    const won1 = await answerHandoff('q-cas-test', 'first', 'telegram', handoffsDir);
    const won2 = await answerHandoff('q-cas-test', 'second', 'web', handoffsDir);

    expect(won1).toBe(true);
    expect(won2).toBe(false);
  });

  it('persists responderIdentity when passed as 5th arg', async () => {
    const record: HandoffRecord = {
      taskId: 'q-responder-wiring',
      sessionId: 'sess-1',
      question: { message: 'Confirm?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/test',
    };
    await writeHandoff(record, handoffsDir);

    const won = await answerHandoff('q-responder-wiring', { value: true }, 'telegram', handoffsDir, '42:alice');
    expect(won).toBe(true);

    const updated = await readHandoff('q-responder-wiring', handoffsDir);
    expect(updated?.responderIdentity).toBe('42:alice');
    expect(updated?.answerSource).toBe('telegram');
  });

  it('persists responderIdentity as userId-only when username is absent', async () => {
    const record: HandoffRecord = {
      taskId: 'q-responder-nousername',
      sessionId: 'sess-1',
      question: { message: 'Proceed?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/test',
    };
    await writeHandoff(record, handoffsDir);

    const won = await answerHandoff('q-responder-nousername', { value: false }, 'telegram', handoffsDir, '99887766');
    expect(won).toBe(true);

    const updated = await readHandoff('q-responder-nousername', handoffsDir);
    expect(updated?.responderIdentity).toBe('99887766');
  });

  it('leaves responderIdentity undefined when not passed', async () => {
    const record: HandoffRecord = {
      taskId: 'q-responder-absent-wiring',
      sessionId: 'sess-1',
      question: { message: 'Skip?' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'pending',
      originalCommand: '/test',
    };
    await writeHandoff(record, handoffsDir);

    await answerHandoff('q-responder-absent-wiring', 'nope', 'repl', handoffsDir);

    const updated = await readHandoff('q-responder-absent-wiring', handoffsDir);
    expect(updated?.responderIdentity).toBeUndefined();
  });
});

describe('cleanupHandoff', () => {
  it('removes the handoff record', async () => {
    const record: HandoffRecord = {
      taskId: 'q-cleanup-test',
      sessionId: 'sess-1',
      question: { message: 'test' } as Record<string, unknown>,
      requestType: 'ask_question',
      createdAt: new Date().toISOString(),
      status: 'answered',
      originalCommand: '/test',
    };
    await writeHandoff(record, handoffsDir);

    await cleanupHandoff('q-cleanup-test', handoffsDir);
    const after = await readHandoff('q-cleanup-test', handoffsDir);
    expect(after).toBeNull();
  });

  it('is idempotent (does not throw on missing)', async () => {
    await expect(cleanupHandoff('q-never-existed', handoffsDir)).resolves.toBeUndefined();
  });
});
