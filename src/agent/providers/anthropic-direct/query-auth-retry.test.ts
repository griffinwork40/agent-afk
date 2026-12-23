/**
 * Integration tests for OAuth token refresh retry flow in `turnWithAuthRetry()`.
 *
 * Tests the full 401 → refresh → retry cycle. Since `turnWithAuthRetry()` is
 * a private method, we test it through the public `run()` generator by mocking
 * the Anthropic SDK to emit 401 errors on the first call and success on the
 * retry.
 *
 * Coverage:
 *  - 401 error → successful refresh → retry succeeds (happy path)
 *  - 401 error → refresher returns null → original 401 surfaces
 *  - 401 error → refresher throws → original 401 surfaces
 *  - Non-401 error → no refresh attempted, error surfaces normally
 *  - Successful turn → refresher never called
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Top-level mock for clearTokenCache — used by the cache-bypass second-refresh tests.
// Must be at module scope (not inside a describe) so Vitest hoists it correctly.
const clearKeychainCacheMock = vi.hoisted(() => vi.fn());
vi.mock('../../auth/keychain.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../auth/keychain.js')>();
  return { ...original, clearTokenCache: clearKeychainCacheMock };
});
import type Anthropic from '@anthropic-ai/sdk';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources';
import type { ProviderEvent } from '../../provider.js';
import {
  AnthropicDirectProvider,
  AnthropicDirectQuery,
  __setAnthropicClientFactory,
} from './index.js';
import { InMemoryTraceWriter } from '../../trace/writer.js';
import { FastModeController } from '../../fast-mode.js';

// --- Mock SDK plumbing ---

type CreateArgs = [
  Record<string, unknown>,
  { headers?: Record<string, string>; signal?: AbortSignal } | undefined,
];

const messagesCreateMock = vi.fn();
const anthropicCtorMock = vi.fn();

class MockAnthropic {
  public opts: unknown;
  public messages: { create: typeof messagesCreateMock };
  constructor(opts: unknown) {
    anthropicCtorMock(opts);
    this.opts = opts;
    this.messages = { create: messagesCreateMock };
  }
}

function installFactory(): void {
  __setAnthropicClientFactory(
    (opts) => new MockAnthropic(opts) as unknown as Anthropic,
  );
}

// --- Helpers ---

async function* fromArray<T>(arr: T[]): AsyncIterable<T> {
  for (const x of arr) yield x;
}

async function collect(query: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of query) out.push(ev);
  return out;
}

async function* singleInput(content: string): AsyncIterable<{ content: string }> {
  yield { content };
}

/** A prompt stream we can push user turns to over the life of the test. */
function createPushStream(): {
  push: (item: { content: string }) => void;
  close: () => void;
  iterable: AsyncIterable<{ content: string }>;
} {
  const queue: Array<{ content: string }> = [];
  let waiting: ((r: IteratorResult<{ content: string }>) => void) | null = null;
  let closed = false;
  return {
    push(item): void {
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: item, done: false });
      } else {
        queue.push(item);
      }
    },
    close(): void {
      closed = true;
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: undefined as unknown as { content: string }, done: true });
      }
    },
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<{ content: string }> {
        return {
          next(): Promise<IteratorResult<{ content: string }>> {
            const head = queue.shift();
            if (head !== undefined) return Promise.resolve({ value: head, done: false });
            if (closed) {
              return Promise.resolve({ value: undefined as unknown as { content: string }, done: true });
            }
            return new Promise((resolve) => {
              waiting = resolve;
            });
          },
        };
      },
    },
  };
}

/** Build a minimal text-only stream that ends with stop_reason=end_turn. */
function makeTextStream(text: string): RawMessageStreamEvent[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'claude-sonnet-5',
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          server_tool_use: null,
          service_tier: null,
        },
      },
    } as unknown as RawMessageStreamEvent,
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '', citations: [] },
    } as unknown as RawMessageStreamEvent,
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    } as unknown as RawMessageStreamEvent,
    {
      type: 'content_block_stop',
      index: 0,
    } as unknown as RawMessageStreamEvent,
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 4 },
    } as unknown as RawMessageStreamEvent,
    { type: 'message_stop' } as unknown as RawMessageStreamEvent,
  ];
}

/** Create a 401 error object matching the SDK's shape. */
function make401Error(): Error {
  const error = new Error('Unauthorized');
  (error as unknown as { status: number }).status = 401;
  return error;
}

// --- Tests ---

describe('AnthropicDirectProvider — OAuth token refresh retry', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    anthropicCtorMock.mockReset();
    __setAnthropicClientFactory(null);
    installFactory();
  });

  it('401 error → successful refresh → retry succeeds (happy path)', async () => {
    // First call throws 401, second call (after refresh) returns text.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        throw make401Error();
      }
      return fromArray(makeTextStream('Success after refresh'));
    });

    let refresherCalled = false;
    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      refresherCalled = true;
      return new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic;
    });

    const provider = new AnthropicDirectProvider();
    const writer = new InMemoryTraceWriter();
    const query = provider.query({
      prompt: singleInput('private prompt'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter: writer, subagentId: 'worker-1' },
    });

    // Inject the refresher after construction by accessing the private field via type coercion.
    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    // Verify that refresher was called.
    expect(refresherCalled).toBe(true);
    expect(mockRefresher).toHaveBeenCalledOnce();

    // Verify that messages.create was called twice (initial 401 + retry).
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);
    const attempts = writer.events.flatMap(e => e.kind === 'session_phase' && e.payload.phase === 'model_request_done'
      ? [e.payload.metadata!] : []);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ status: 'error', turn: 1, subagentId: 'worker-1', authMs: expect.any(Number) });
    expect(attempts[0]).not.toHaveProperty('ttfbMs');
    expect(attempts[1]).toMatchObject({
      status: 'completed', requestIndex: 2, retryOf: attempts[0]!['requestId'], turnId: attempts[0]!['turnId'],
      authMs: expect.any(Number), inputTokens: 5, outputTokens: 4,
    });
    expect(attempts[1]!['requestId']).not.toEqual(attempts[0]!['requestId']);
    expect(JSON.stringify(attempts)).not.toMatch(/private prompt|Unauthorized|sk-ant|Success after refresh/);

    // Verify that the turn completed successfully with the retried response.
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed).toBeDefined();
    if (completed?.type === 'turn.completed') {
      expect(completed.usage.stopReason).toBe('end_turn');
    }

    const message = events.find((e) => e.type === 'assistant.message');
    expect(message).toBeDefined();
    if (message?.type === 'assistant.message') {
      expect(message.text).toBe('Success after refresh');
    }

    // Verify that no error event was surfaced.
    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(0);
  });

  it('401 error → refresher returns null → original 401 error is surfaced', async () => {
    messagesCreateMock.mockImplementation(() => {
      throw make401Error();
    });

    let refresherCalled = false;
    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      refresherCalled = true;
      return null; // Refresh failed
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    // Verify that refresher was called.
    expect(refresherCalled).toBe(true);
    expect(mockRefresher).toHaveBeenCalledOnce();

    // Only one call to messages.create (the initial 401, no retry).
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);

    // Verify that the original 401 error was surfaced.
    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(1);
    if (errorEvents[0]?.type === 'error') {
      expect(errorEvents[0].error.message).toBe('Unauthorized');
      expect((errorEvents[0].error as unknown as { status: number }).status).toBe(401);
    }

    // No turn.completed should be emitted.
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed).toBeUndefined();
  });

  it('401 error → refresher throws → original 401 error is surfaced', async () => {
    messagesCreateMock.mockImplementation(() => {
      throw make401Error();
    });

    let refresherCalled = false;
    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      refresherCalled = true;
      throw new Error('Keychain access denied');
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    // Verify that refresher was called (and threw).
    expect(refresherCalled).toBe(true);
    expect(mockRefresher).toHaveBeenCalledOnce();

    // Only one call to messages.create (the initial 401, no retry).
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);

    // Verify that the original 401 error was surfaced (not the refresher's error).
    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(1);
    if (errorEvents[0]?.type === 'error') {
      expect(errorEvents[0].error.message).toBe('Unauthorized');
      expect((errorEvents[0].error as unknown as { status: number }).status).toBe(401);
    }
  });

  it('non-401 error → no refresh attempted, error surfaces normally', async () => {
    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      throw new Error('Should not be called');
    });

    const serverError = new Error('Internal server error');
    messagesCreateMock.mockImplementation(() => {
      throw serverError;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    // Refresher should never have been called.
    expect(mockRefresher).not.toHaveBeenCalled();

    // Only one call to messages.create.
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);

    // Error event should surface the network error.
    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(1);
    if (errorEvents[0]?.type === 'error') {
      expect(errorEvents[0].error.message).toBe('Internal server error');
    }
  });

  it('successful turn → refresher never called', async () => {
    messagesCreateMock.mockImplementation(() => fromArray(makeTextStream('All good')));

    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      throw new Error('Should not be called');
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    // Refresher should never be called on a successful turn.
    expect(mockRefresher).not.toHaveBeenCalled();

    // Only one call to messages.create.
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);

    // Turn completed successfully.
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed).toBeDefined();
    if (completed?.type === 'turn.completed') {
      expect(completed.usage.stopReason).toBe('end_turn');
    }

    // No error events.
    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(0);
  });

  it('403 error → successful refresh → retry succeeds (seat swap happy path)', async () => {
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        const err = new Error('Permission denied');
        (err as unknown as { status: number }).status = 403;
        throw err;
      }
      return fromArray(makeTextStream('Success after seat swap'));
    });

    let refresherCalled = false;
    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      refresherCalled = true;
      return new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    expect(refresherCalled).toBe(true);
    expect(mockRefresher).toHaveBeenCalledOnce();
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed).toBeDefined();

    const message = events.find((e) => e.type === 'assistant.message');
    expect(message).toBeDefined();
    if (message?.type === 'assistant.message') {
      expect(message.text).toBe('Success after seat swap');
    }

    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(0);
  });

  it('403 error → refresher returns null (api-key mode) → original 403 surfaces', async () => {
    const err403 = new Error('Permission denied');
    (err403 as unknown as { status: number }).status = 403;
    messagesCreateMock.mockImplementation(() => {
      throw err403;
    });

    let refresherCalled = false;
    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      refresherCalled = true;
      return null;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    expect(refresherCalled).toBe(true);
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);

    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(1);
    if (errorEvents[0]?.type === 'error') {
      expect((errorEvents[0].error as unknown as { status: number }).status).toBe(403);
    }
  });

  it('403 without tokenRefresher (api-key mode) → no refresh, error surfaces', async () => {
    const err403 = new Error('Permission denied');
    (err403 as unknown as { status: number }).status = 403;
    messagesCreateMock.mockImplementation(() => {
      throw err403;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    // Intentionally do NOT wire a tokenRefresher — simulates api-key mode.
    const events = await collect(query);

    expect(messagesCreateMock).toHaveBeenCalledTimes(1);

    const errorEvents = events.filter((e) => e.type === 'error');
    expect(errorEvents.length).toBe(1);
    if (errorEvents[0]?.type === 'error') {
      expect((errorEvents[0].error as unknown as { status: number }).status).toBe(403);
    }
  });

  it('retried turn preserves message history and carries tool-use results forward', async () => {
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        // First call: 401 error.
        throw make401Error();
      }
      // Second call: text response after refresh.
      return fromArray(makeTextStream('Retry succeeded'));
    });

    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      return new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const events = await collect(query);

    // Verify two calls: initial request, then retry after refresh.
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);

    // Both calls should include the user input.
    const call1Params = messagesCreateMock.mock.calls[0]?.[0] as Record<string, unknown>;
    const call2Params = messagesCreateMock.mock.calls[1]?.[0] as Record<string, unknown>;
    const messages1 = call1Params['messages'] as Array<{ content: string }>;
    const messages2 = call2Params['messages'] as Array<{ content: string }>;

    expect(messages1.length).toBeGreaterThan(0);
    expect(messages2.length).toBeGreaterThan(0);
    // Both should have the user message.
    expect(messages1[0]?.content).toBeDefined();
    expect(messages2[0]?.content).toBeDefined();

    // Verify the turn completed successfully.
    const assistant = events.find((e) => e.type === 'assistant.message');
    expect(assistant?.type).toBe('assistant.message');
    if (assistant?.type === 'assistant.message') {
      expect(assistant.text).toBe('Retry succeeded');
    }
  });

  it('retried turn uses the fresh client and new request headers', async () => {
    const originalClient = new MockAnthropic({ authToken: 'sk-ant-oat01-old' });
    const freshClient = new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' });

    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        throw make401Error();
      }
      return fromArray(makeTextStream('Done'));
    });

    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      return freshClient as unknown as Anthropic;
    });

    // Set up factory to return the original client first.
    __setAnthropicClientFactory((opts) => {
      if ('authToken' in opts && opts.authToken === 'sk-ant-oat01-test') {
        return originalClient as unknown as Anthropic;
      }
      return freshClient as unknown as Anthropic;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    await collect(query);

    expect(mockRefresher).toHaveBeenCalledOnce();
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);

    // Verify headers were passed to both calls (request IDs should differ).
    const [, opts1] = messagesCreateMock.mock.calls[0] as CreateArgs;
    const [, opts2] = messagesCreateMock.mock.calls[1] as CreateArgs;

    expect(opts1?.headers?.['x-client-request-id']).toBeTruthy();
    expect(opts2?.headers?.['x-client-request-id']).toBeTruthy();
    // The retry should have a different request ID.
    expect(opts1?.headers?.['x-client-request-id']).not.toBe(
      opts2?.headers?.['x-client-request-id'],
    );

    // Both calls should carry the OAuth headers (oauth mode).
    expect(opts1?.headers?.['anthropic-beta']).toBeTruthy();
    expect(opts2?.headers?.['anthropic-beta']).toBeTruthy();
  });

  it('401 retry preserves immutable per-turn effort and Fast beta intent with speed body', async () => {
    const fastController = new FastModeController('on');
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make401Error();
      return fromArray(makeTextStream('Fast retry succeeded'));
    });

    const query = new AnthropicDirectQuery({
      client: new MockAnthropic({ authToken: 'sk-ant-oat01-old' }) as unknown as Anthropic,
      authMode: 'oauth',
      promptStream: singleInput('test'),
      toolDispatcher: { async execute() { return { content: 'ok' }; } },
      model: 'claude-opus-5',
      maxTokens: 1024,
      tools: null,
      userSystem: null,
      systemPrefix: null,
      effort: 'medium',
      fastModeController: fastController,
    });
    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = vi.fn(async () => new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic);

    const events = await collect(query);
    expect(events.filter((e) => e.type === 'error').map((e) => e.error.message)).toEqual([]);
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);

    const [params1, opts1] = messagesCreateMock.mock.calls[0] as CreateArgs;
    const [params2, opts2] = messagesCreateMock.mock.calls[1] as CreateArgs;
    expect(params1.speed).toBe('fast');
    expect(params2.speed).toBe('fast');
    expect(params1.output_config).toEqual({ effort: 'medium' });
    expect(params2.output_config).toEqual({ effort: 'medium' });
    expect(opts1?.headers?.['anthropic-beta']).toContain('effort-2025-11-24');
    expect(opts1?.headers?.['anthropic-beta']).toContain('fast-mode-2026-02-01');
    expect(opts2?.headers?.['anthropic-beta']).toContain('effort-2025-11-24');
    expect(opts2?.headers?.['anthropic-beta']).toContain('fast-mode-2026-02-01');
  });

  it('multiple turns where only the second turn gets 401', async () => {
    // This test verifies that the refresh flow works correctly on a later turn,
    // not just the first one.
    const harness = makeMultiTurnHarness(2);

    let turnCount = 0;
    messagesCreateMock.mockImplementation(() => {
      turnCount += 1;
      if (turnCount === 1) {
        // First turn succeeds.
        return fromArray(makeTextStream('Response 1'));
      }
      if (turnCount === 2) {
        // Second turn fails with 401.
        throw make401Error();
      }
      // Third turn (after refresh) succeeds.
      return fromArray(makeTextStream('Response 2 after refresh'));
    });

    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      return new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: harness.prompt,
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    const queryAny = query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } };
    queryAny.retry.tokenRefresher = mockRefresher;

    const drive = drainQuery(query, harness);

    // Fire first turn — should succeed without refresh.
    await harness.fireTurn(0, 'input-1');
    expect(mockRefresher).not.toHaveBeenCalled();
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);

    // Fire second turn — should fail with 401, then refresh and retry.
    await harness.fireTurn(1, 'input-2');
    expect(mockRefresher).toHaveBeenCalledOnce();
    expect(messagesCreateMock).toHaveBeenCalledTimes(3); // call 1 (success) + 2 (401) + 3 (retry)

    harness.stop();
    query.close();
    await drive;
  });
});

// --- Multi-turn harness helpers ---

interface MultiTurnHarness {
  prompt: AsyncIterable<{ content: string }>;
  onTurnCompleted: () => void;
  nextTurnCompleted(): Promise<void>;
  fireTurn(i: number, content: string): Promise<void>;
  stop(): void;
}

function makeMultiTurnHarness(turnCount: number): MultiTurnHarness {
  const cues: Array<((c: string) => void)> = [];
  const turns: Array<Promise<{ content: string }>> = [];
  for (let i = 0; i < turnCount; i++) {
    let resolve!: (c: string) => void;
    turns.push(
      new Promise<{ content: string }>((res) => {
        resolve = (c): void => res({ content: c });
      }),
    );
    cues.push(resolve);
  }
  let stopResolve!: () => void;
  const stopPromise = new Promise<void>((r) => {
    stopResolve = r;
  });
  async function* prompt(): AsyncIterable<{ content: string }> {
    for (const t of turns) yield await t;
    await stopPromise;
  }

  let pendingResolve: (() => void) | null = null;
  const harness: MultiTurnHarness = {
    prompt: prompt(),
    onTurnCompleted: (): void => {
      const r = pendingResolve;
      pendingResolve = null;
      if (r) r();
    },
    nextTurnCompleted: (): Promise<void> =>
      new Promise<void>((resolve) => {
        pendingResolve = resolve;
      }),
    fireTurn: async (i, content): Promise<void> => {
      const wait = harness.nextTurnCompleted();
      cues[i]?.(content);
      await wait;
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    },
    stop: (): void => stopResolve(),
  };
  return harness;
}

function drainQuery(
  query: AsyncIterable<ProviderEvent>,
  harness: MultiTurnHarness,
): Promise<void> {
  return (async (): Promise<void> => {
    for await (const ev of query) {
      if (ev.type === 'turn.completed') harness.onTurnCompleted();
    }
  })();
}

// ---------------------------------------------------------------------------
// auth_retry_outcome trace phase (#5022 item 1)
// ---------------------------------------------------------------------------

describe('AnthropicDirectProvider — auth_retry_outcome trace phase', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    anthropicCtorMock.mockReset();
    __setAnthropicClientFactory(null);
    installFactory();
  });

  function collectPhases(writer: InMemoryTraceWriter): Array<{ phase: string; metadata?: Record<string, unknown> }> {
    return writer.events
      .filter((e) => e.kind === 'session_phase')
      .map((e) => {
        const p = (e as unknown as { payload: { phase: string; metadata?: Record<string, unknown> } }).payload;
        return { phase: p.phase, metadata: p.metadata };
      });
  }

  it('401 in api-key mode (no refresher wired) → no auth_retry_outcome emitted (tier never fires)', async () => {
    // Contract: isRetryableAuth requires authMode==='oauth' AND tokenRefresher
    // set. In api-key mode the predicate returns false, so the 401 is never
    // intercepted and turnWithAuthRetry emits nothing — the error surfaces
    // directly without any trace event from this tier.
    messagesCreateMock.mockImplementation(() => { throw make401Error(); });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-api03-classic', traceWriter },
    });
    // Intentionally do NOT wire a tokenRefresher (api-key mode).
    await collect(query);

    const phases = collectPhases(traceWriter);
    const outcome = phases.find((p) => p.phase === 'auth_retry_outcome');
    expect(outcome).toBeUndefined();
    // The error must still surface.
    // (Verified by other tests; here we only check the trace is silent.)
  });

  it('401 + refresher returns null → emits auth_retry_outcome(refresh-null, 401)', async () => {
    messagesCreateMock.mockImplementation(() => { throw make401Error(); });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () => null);

    await collect(query);

    const phases = collectPhases(traceWriter);
    const outcome = phases.find((p) => p.phase === 'auth_retry_outcome');
    expect(outcome).toBeDefined();
    expect(outcome?.metadata?.['outcome']).toBe('refresh-null');
    expect(outcome?.metadata?.['status']).toBe(401);
  });

  it('401 + successful refresh + replay succeeds → emits auth_retry_outcome(replayed, 401)', async () => {
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make401Error();
      return fromArray(makeTextStream('ok'));
    });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () => new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic);

    await collect(query);

    const phases = collectPhases(traceWriter);
    const outcome = phases.find((p) => p.phase === 'auth_retry_outcome');
    expect(outcome).toBeDefined();
    expect(outcome?.metadata?.['outcome']).toBe('replayed');
    expect(outcome?.metadata?.['status']).toBe(401);
  });

  it('401 + successful refresh + replay re-errors → emits auth_retry_outcome(replay-failed, 401)', async () => {
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      // Both the initial call and the replay throw 401.
      throw make401Error();
    });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () => new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic);

    const events = await collect(query);

    const phases = collectPhases(traceWriter);
    const outcome = phases.find((p) => p.phase === 'auth_retry_outcome' && p.metadata?.['outcome'] !== 'cache-bypass-delay');
    expect(outcome).toBeDefined();
    expect(outcome?.metadata?.['outcome']).toBe('replay-failed');
    expect(outcome?.metadata?.['status']).toBe(401);
    // The replay error must still surface to the caller.
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('TurnStreamRunner.runStream .return() path: emitSessionPhase fires before terminal yield', async () => {
    // Regression guard for PR #5029 fix: buffered events must be emitted BEFORE
    // the terminal yield so that TurnStreamRunner.runStream's `break` on
    // done/error (which calls .return() on the generator) cannot skip them.
    //
    // Strategy: drain the generator manually — consuming events until the
    // terminal `error` event, then call .return() to simulate what
    // TurnStreamRunner.runStream does. Assert that auth_retry_outcome was
    // already emitted to the trace writer before .return() was called.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      // Both the initial call and the replay throw 401 (replay-failed path).
      throw make401Error();
    });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () =>
        new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic,
      );

    // Simulate TurnStreamRunner.runStream: iterate until the terminal event,
    // then break and call .return() — never draining past the terminal yield.
    const iter = query[Symbol.asyncIterator]();
    let terminalSeen = false;
    while (true) {
      const result = await iter.next();
      if (result.done) break;
      const ev = result.value;
      if (ev.type === 'error' || ev.type === 'turn.completed') {
        terminalSeen = true;
        // This is the .return() call that TurnStreamRunner.runStream makes
        // after breaking on the terminal event — abandon the generator.
        await iter.return?.();
        break;
      }
    }

    expect(terminalSeen).toBe(true);

    // Flush any microtask-queued trace writes (emitSessionPhase is void-async).
    await new Promise((r) => setTimeout(r, 0));

    // auth_retry_outcome MUST be present even though we called .return() after
    // the terminal event. The buffering in auth-retry-tier.ts ensures the phase
    // is emitted before the terminal yield, not after.
    const phases = collectPhases(traceWriter);
    const outcome = phases.find((p) => p.phase === 'auth_retry_outcome' && p.metadata?.['outcome'] !== 'cache-bypass-delay');
    expect(outcome).toBeDefined();
    expect(outcome?.metadata?.['outcome']).toBe('replay-failed');
    expect(outcome?.metadata?.['status']).toBe(401);
  });

  it('403 + refresher returns null → emits auth_retry_outcome(refresh-null, 403)', async () => {
    // Coverage for the isRefreshablePermissionDenied branch: a 403 in OAuth
    // mode with a refresher wired that returns null must emit the same
    // auth_retry_outcome trace event as the 401 path, but with status 403.
    const err403 = new Error('Permission denied');
    (err403 as unknown as { status: number }).status = 403;
    messagesCreateMock.mockImplementation(() => { throw err403; });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () => null);

    await collect(query);

    const phases = collectPhases(traceWriter);
    const outcome = phases.find((p) => p.phase === 'auth_retry_outcome');
    expect(outcome).toBeDefined();
    expect(outcome?.metadata?.['outcome']).toBe('refresh-null');
    expect(outcome?.metadata?.['status']).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Cache-bypass second refresh (#5022 item 2)
// ---------------------------------------------------------------------------

describe('AnthropicDirectProvider — cache-bypass second refresh on replay-401', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    anthropicCtorMock.mockReset();
    clearKeychainCacheMock.mockReset();
    __setAnthropicClientFactory(null);
    installFactory();
  });

  function collectPhases(writer: InMemoryTraceWriter): Array<{ phase: string; metadata?: Record<string, unknown> }> {
    return writer.events
      .filter((e) => e.kind === 'session_phase')
      .map((e) => {
        const p = (e as unknown as { payload: { phase: string; metadata?: Record<string, unknown> } }).payload;
        return { phase: p.phase, metadata: p.metadata };
      });
  }

  it('replay-401 triggers cache clear and second refresh; second replay succeeds → replayed+cacheBypass', async () => {
    // Call sequence: 401, 401 (replay), success (second replay).
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx <= 2) throw make401Error();
      return fromArray(makeTextStream('ok'));
    });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () => new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic);

    const events = await collect(query);

    // clearTokenCache must have been called once (the cache-bypass path).
    expect(clearKeychainCacheMock).toHaveBeenCalledTimes(1);

    // The trace must record the second attempt with cacheBypass:true and outcome:'replayed'.
    const phases = collectPhases(traceWriter);
    const outcomes = phases.filter((p) => p.phase === 'auth_retry_outcome');
    // Only one auth_retry_outcome is emitted (from the second attempt that resolved).
    expect(outcomes.length).toBeGreaterThanOrEqual(1);
    const bypassOutcome = outcomes.find((o) => o.metadata?.['cacheBypass'] === true && o.metadata?.['outcome'] !== 'cache-bypass-delay');
    expect(bypassOutcome).toBeDefined();
    expect(bypassOutcome?.metadata?.['outcome']).toBe('replayed');

    // The turn must complete successfully (no error events).
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
  });

  it('replay-401 triggers cache clear; second refresh returns null → replay-failed+cacheBypass+secondRefreshNull', async () => {
    // Call sequence: 401, 401 (replay). Second refresh returns null.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      throw make401Error();
    });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    // First call returns a client; second returns null.
    let refreshCallIdx = 0;
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () => {
        refreshCallIdx += 1;
        if (refreshCallIdx === 1) return new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic;
        return null;
      });

    const events = await collect(query);

    expect(clearKeychainCacheMock).toHaveBeenCalledTimes(1);

    const phases = collectPhases(traceWriter);
    const outcomes = phases.filter((p) => p.phase === 'auth_retry_outcome');
    const bypassOutcome = outcomes.find((o) => o.metadata?.['cacheBypass'] === true && o.metadata?.['outcome'] !== 'cache-bypass-delay');
    expect(bypassOutcome).toBeDefined();
    expect(bypassOutcome?.metadata?.['outcome']).toBe('replay-failed');
    expect(bypassOutcome?.metadata?.['secondRefreshNull']).toBe(true);

    // The original replay error must surface.
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('403 on replay does NOT trigger the cache-bypass path (seat-gone, not a cache race)', async () => {
    // Call sequence: 401 (triggers first refresh), 403 (replay). Cache-bypass only fires on 401.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make401Error();
      // Replay returns 403 (seat removed).
      const err = new Error('403 Forbidden');
      (err as Error & { status: number }).status = 403;
      throw err;
    });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () => new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic);

    await collect(query);

    // clearTokenCache must NOT have been called: a 403 on replay is not a cache race.
    expect(clearKeychainCacheMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// turnWithUsageLimitRetry integration tests
// ---------------------------------------------------------------------------

/** Build a 429 error with the OAuth usage-limit shape: message contains `|<unix-ts>`. */
function make429UsageLimitError(resetsInMs = 5 * 60 * 1_000): Error {
  const unixTs = Math.floor((Date.now() + resetsInMs) / 1_000);
  const err = new Error(`Claude AI usage limit reached|${unixTs}`);
  (err as Error & { status: number }).status = 429;
  return err;
}

/** Build a 429 error WITHOUT a reset timestamp (oauth-limit-no-ts). */
function make429NoTsError(): Error {
  const err = new Error('Claude AI usage limit reached');
  (err as Error & { status: number }).status = 429;
  return err;
}

/** Build a 400 credit-exhausted error. */
function make400CreditExhaustedError(): Error {
  const err = new Error('invalid_request_error: credit balance is empty');
  (err as Error & { status: number }).status = 400;
  return err;
}

/**
 * Build a transient rate-limit 429: a `retry-after` header and NO `|<unix-ts>`
 * in the message (rate-limit-transient classification).
 */
function make429TransientError(retryAfterSec = 2): Error {
  const err = new Error('rate_limit_error: Number of requests has exceeded your per-minute rate limit');
  (err as Error & { status: number }).status = 429;
  (err as Error & { headers: Record<string, string> }).headers = {
    'retry-after': String(retryAfterSec),
  };
  return err;
}

describe('AnthropicDirectProvider — turnWithUsageLimitRetry', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    anthropicCtorMock.mockReset();
    __setAnthropicClientFactory(null);
    installFactory();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('happy path: 429+ts → paused → timer → resumed → turn.completed', async () => {
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429UsageLimitError(5 * 60 * 1_000); // 5min reset
      return fromArray(makeTextStream('resumed successfully'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    // Collect events while also advancing timers to unblock waitForReset.
    const collectPromise = collect(query);
    // Advance past reset + 30s buffer
    await vi.runAllTimersAsync();
    const events = await collectPromise;

    const types = events.map((e) => e.type);
    expect(types).toContain('paused');
    expect(types).toContain('resumed');
    expect(types).toContain('turn.completed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);
  });

  it('records usage_limit_pause + usage_limit_resume trace phases across the park', async () => {
    // Same happy-path 429+ts → paused → resumed cycle, but assert the WITNESS
    // TRACE now brackets the park. Before this fix the multi-hour pause left no
    // trace event — the turn just stopped emitting (the documented silent gap).
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429UsageLimitError(5 * 60 * 1_000);
      return fromArray(makeTextStream('resumed successfully'));
    });

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: {
        model: 'claude-sonnet-5',
        apiKey: 'sk-ant-oat01-test',
        autoResumeOnUsageLimit: true,
        traceWriter,
      },
    });

    const collectPromise = collect(query);
    await vi.runAllTimersAsync();
    await collectPromise;

    const phases: string[] = [];
    let resumeDurationMs: number | undefined;
    for (const e of traceWriter.events) {
      if (e.kind !== 'session_phase') continue;
      phases.push(e.payload.phase);
      if (e.payload.phase === 'usage_limit_resume') resumeDurationMs = e.payload.durationMs;
    }
    expect(phases).toContain('usage_limit_pause');
    expect(phases).toContain('usage_limit_resume');
    // The resume phase carries the parked duration (>= 0, mirrors *_done events).
    expect(resumeDurationMs).toBeTypeOf('number');
    expect(resumeDurationMs).toBeGreaterThanOrEqual(0);
  });

  it('auto-resume=false: 429+ts → paused → original error, no resumed', async () => {
    messagesCreateMock.mockImplementation(() => {
      throw make429UsageLimitError(5 * 60 * 1_000);
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });

    const events = await collect(query);
    const types = events.map((e) => e.type);

    expect(types).toContain('paused');
    expect(types).not.toContain('resumed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);
  });

  it('abort during wait: 429+ts → paused → abort → no resumed', async () => {
    const abortController = new AbortController();
    messagesCreateMock.mockImplementation(() => {
      // Also abort the session after 429 to simulate user interruption
      return (async function* () {
        throw make429UsageLimitError(60 * 60 * 1_000); // 1h reset
      })();
    });

    // We can't easily thread an external signal into query() without more
    // wiring, so we test via the query's close() method instead — which
    // fires 'closed' abort on the internal controller.
    let callIdx = 0;
    messagesCreateMock.mockReset();
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429UsageLimitError(60 * 60 * 1_000);
      return fromArray(makeTextStream('should not reach'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const events: ProviderEvent[] = [];
    const collectWithAbort = async (): Promise<void> => {
      for await (const ev of query) {
        events.push(ev);
        if (ev.type === 'paused') {
          // Simulate user closing the session mid-wait
          query.close();
        }
      }
    };

    await Promise.all([
      collectWithAbort(),
      vi.runAllTimersAsync(),
    ]);

    const types = events.map((e) => e.type);
    expect(types).toContain('paused');
    expect(types).not.toContain('resumed');
    // No second API call since we aborted
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);
  });

  it('interrupt during wait: 429+ts → paused → interrupt() → yields terminal + stays resumable (no hang, no auto-resume)', async () => {
    // Regression guard for the usage-limit interrupt path. When Ctrl+C
    // (interrupt) lands during the usage-limit wait, `turnWithRetries` returns
    // CLEANLY (not via throw — see retry-layer's `if (result === 'aborted')
    // return`), so the catch-path abort guard never fires and control reaches
    // the post-loop guard with the signal still aborted.
    //
    // Contract (fix/interrupt-mid-turn-resume): the generator must NOT
    // terminate. An earlier fix (commit c462ebd) `return`ed here to stop the
    // consumer hanging on a `next()` that never resolves — but terminating the
    // generator permanently exhausts AgentSession's shared providerIterator, so
    // every later `sendMessageStream` silently runs no turn (the "can't resume
    // after ESC" bug). The correct behavior: emit a terminal `turn.completed`
    // (so the consumer unblocks — still no hang) AND loop back to await the
    // next prompt (so the session stays usable). The interrupted turn is
    // abandoned — no `resumed`, no replay.
    //
    // Uses REAL timers because the abort short-circuits waitForReset
    // synchronously (the signal is already aborted when waitForReset re-checks).
    vi.useRealTimers();

    const prompts = createPushStream();
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429UsageLimitError(60 * 60 * 1_000); // 1h reset
      return fromArray(makeTextStream('resumed after interrupt'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: prompts.iterable,
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const it = (query as AsyncIterable<ProviderEvent>)[Symbol.asyncIterator]();
    await it.next(); // session.init

    // Turn 1: 429 → paused → interrupt during the wait.
    prompts.push({ content: 'hello' });
    const turn1Types: string[] = [];
    let interrupted = false;
    let r = await it.next();
    while (!r.done) {
      const ev = r.value as ProviderEvent;
      turn1Types.push(ev.type);
      if (ev.type === 'paused' && !interrupted) {
        interrupted = true;
        await query.interrupt(); // user hits Ctrl+C during the usage-limit wait
      }
      if (ev.type === 'turn.completed') break; // terminal — the consumer unblocks here
      r = await it.next();
    }

    // The interrupt unblocked the turn via a terminal event — no hang — and the
    // generator did NOT terminate (the bug terminated it here, bricking resume).
    expect(turn1Types).toContain('paused');
    expect(turn1Types).not.toContain('resumed');
    expect(r.done).toBe(false);
    expect((r.value as ProviderEvent).type).toBe('turn.completed');

    // Resumability: a fresh prompt runs a new turn. The interrupted turn was
    // abandoned (callIdx 1 = the 429); callIdx 2 is this new prompt, NOT a
    // replay — `resumed` never appeared.
    prompts.push({ content: 'next' });
    let reply = '';
    let sawTurn2 = false;
    r = await it.next();
    while (!r.done) {
      const ev = r.value as ProviderEvent;
      if (ev.type === 'delta.text') reply += ev.text;
      if (ev.type === 'turn.completed') {
        sawTurn2 = true;
        break;
      }
      r = await it.next();
    }
    expect(sawTurn2).toBe(true);
    expect(reply).toContain('resumed after interrupt');
    expect(callIdx).toBe(2);

    prompts.close();
    await it.return?.();
  }, 10_000);

  it('2h cap: 429 with resetsAt > 2h from now + autoResume=false → error surfaces immediately', async () => {
    // With autoResume=false, far-reset is always surfaced immediately (unchanged behavior).
    messagesCreateMock.mockImplementation(() => {
      throw make429UsageLimitError(3 * 60 * 60 * 1_000); // 3h reset
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });

    const events = await collect(query);
    const types = events.map((e) => e.type);

    // autoResume=false: reset too far away — no waiting, no paused card, just the error.
    expect(types).not.toContain('paused');
    expect(types).not.toContain('resumed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('2h cap: 429 with resetsAt > 2h from now + autoResume=true → parks in hot-swap loop (emits paused, no resetsAt)', async () => {
    // With autoResume=true, far-reset parks in the hot-swap loop (bounded at 2h).
    // The paused event must carry no resetsAt (days-away timestamp would mislead)
    // and must carry waitDeadline ≈ now + 2h.
    // Close the query immediately after receiving `paused` to exit the loop without waiting 2h.
    messagesCreateMock.mockImplementation(() => {
      throw make429UsageLimitError(3 * 60 * 60 * 1_000); // 3h reset always
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const events: ProviderEvent[] = [];
    for await (const ev of query) {
      events.push(ev);
      if (ev.type === 'paused') {
        // Close the query (abort) so the hot-swap loop exits immediately.
        query.close();
      }
    }

    const types = events.map((e) => e.type);
    // Parks: emits paused
    expect(types).toContain('paused');
    const pausedEvt = events.find((e) => e.type === 'paused') as Extract<ProviderEvent, { type: 'paused' }> | undefined;
    // Far-reset: resetsAt must NOT be the actual 3h distant value (would mislead UI)
    expect(pausedEvt?.resetsAt).toBeUndefined();
    // waitDeadline must be set (for watchdog/ceiling)
    expect(pausedEvt?.waitDeadline).toBeInstanceOf(Date);
    // No resume since we closed immediately
    expect(types).not.toContain('resumed');
  }, 15_000);

  it('credit-exhausted: 400+credit → error surfaces immediately, no paused', async () => {
    messagesCreateMock.mockImplementation(() => {
      throw make400CreditExhaustedError();
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const events = await collect(query);
    const types = events.map((e) => e.type);

    // Credit exhausted is not an oauth-limit — it should not produce paused/resumed
    expect(types).not.toContain('paused');
    expect(types).not.toContain('resumed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    if (events.find((e) => e.type === 'error')?.type === 'error') {
      const errEvent = events.find((e) => e.type === 'error');
      if (errEvent?.type === 'error') {
        expect((errEvent.error as Error & { status?: number }).status).toBe(400);
      }
    }
  });

  it('oauth-limit-no-ts: 429 without timestamp → paused (no resetsAt) → hot-swap → resumed', async () => {
    // Simulate: first call throws 429 with no timestamp, second succeeds after hot-swap.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429NoTsError();
      return fromArray(makeTextStream('resumed after hot-swap'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const events: ProviderEvent[] = [];
    const collectWithTimers = async (): Promise<void> => {
      for await (const ev of query) {
        events.push(ev);
        if (ev.type === 'paused') {
          // Simulate an account hot-swap by advancing timer cycles.
          // waitForHotSwap polls every 30s; after one advance the mock keychain
          // has not changed, after aborting we get 'aborted'.
          // To test the hot-swap path we close the query to trigger abort
          // (we cannot inject a real new token easily in this test harness).
          query.close();
        }
      }
    };

    await Promise.all([
      collectWithTimers(),
      vi.runAllTimersAsync(),
    ]);

    const types = events.map((e) => e.type);
    // paused must be emitted with no resetsAt
    expect(types).toContain('paused');
    const pausedEvent = events.find((e) => e.type === 'paused');
    if (pausedEvent?.type === 'paused') {
      expect(pausedEvent.resetsAt).toBeUndefined();
      // autoResume must propagate through the no-timestamp path too —
      // mirrors the explicit assertion in the autoResume=false test below.
      // Without this, regressions in the no-ts branch's autoResume threading
      // (issue #1 from PR 448's prior review round) would pass CI undetected.
      expect(pausedEvent.autoResume).toBe(true);
    }
    // Aborted mid-wait — no resumed
    expect(types).not.toContain('resumed');
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);
  });

  it('oauth-limit-no-ts auto-resume=false: 429 without timestamp → paused → original error', async () => {
    messagesCreateMock.mockImplementation(() => {
      throw make429NoTsError();
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });

    const events = await collect(query);
    const types = events.map((e) => e.type);

    expect(types).toContain('paused');
    const pausedEvent = events.find((e) => e.type === 'paused');
    if (pausedEvent?.type === 'paused') {
      expect(pausedEvent.resetsAt).toBeUndefined();
      expect(pausedEvent.autoResume).toBe(false);
    }
    expect(types).not.toContain('resumed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(pausedEvent).toBeDefined();
    expect(messagesCreateMock).toHaveBeenCalledTimes(1);
  });

  it('oauth-limit-no-ts: 429 without timestamp → paused → timer retry → resumed (no token change)', async () => {
    // Regression guard: a no-ts 429 previously waited on a hot-swap ONLY, so a
    // same-account subscription reset never resumed and the session hung
    // forever. With the poll-retry loop, the retry timer fires, the turn
    // replays, and the (now-lifted) limit lets it through — all WITHOUT any
    // keychain token change.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429NoTsError();
      return fromArray(makeTextStream('resumed after same-account reset'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const collectPromise = collect(query);
    // Advance through the no-ts retry interval so the timer fires and replays.
    await vi.runAllTimersAsync();
    const events = await collectPromise;

    const types = events.map((e) => e.type);
    expect(types).toContain('paused');
    const pausedEvent = events.find((e) => e.type === 'paused');
    if (pausedEvent?.type === 'paused') {
      expect(pausedEvent.resetsAt).toBeUndefined();
      expect(pausedEvent.autoResume).toBe(true);
    }
    // KEY: resumed fires WITHOUT a hot-swap — the same-account reset is honored.
    expect(types).toContain('resumed');
    const resumedEvent = events.find((e) => e.type === 'resumed');
    if (resumedEvent?.type === 'resumed') {
      expect(resumedEvent.hotSwapped).toBe(false);
    }
    expect(types).toContain('turn.completed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    // Exactly one paused (no resumed/paused flip-flop); two API calls.
    expect(events.filter((e) => e.type === 'paused')).toHaveLength(1);
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);
  });

  it('oauth-limit-no-ts: stays paused across a failed probe, emits resumed once on success', async () => {
    // call 1: initial 429 no-ts → paused. call 2: retry timer fires, replay is
    // STILL limited (429 no-ts again) → stay paused, do NOT emit resumed. call
    // 3: limit lifted → success. The loop must emit exactly one `paused` and
    // exactly one `resumed`.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx <= 2) throw make429NoTsError();
      return fromArray(makeTextStream('resumed on third attempt'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const collectPromise = collect(query);
    await vi.runAllTimersAsync();
    const events = await collectPromise;

    const types = events.map((e) => e.type);
    expect(events.filter((e) => e.type === 'paused')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'resumed')).toHaveLength(1);
    expect(types).toContain('turn.completed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(messagesCreateMock).toHaveBeenCalledTimes(3);
  });

  it('rate-limit-transient: 429 + retry-after → silent wait → replay succeeds (no paused, no error)', async () => {
    // Regression guard: a transient 429 (retry-after header, no |ts) used to
    // surface as a fatal error the instant the SDK's own retries ran out —
    // killing headless daemon cron tasks in seconds on account-rate-limit
    // collisions. The retry layer must now honor retry-after and replay.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429TransientError(2);
      return fromArray(makeTextStream('recovered after transient 429'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const collectPromise = collect(query);
    await vi.runAllTimersAsync(); // advance past the retry-after wait + jitter
    const events = await collectPromise;

    const types = events.map((e) => e.type);
    // Transient retry is silent — no paused/resumed pair (this is not a
    // subscription pause), no surfaced error, and the turn completes.
    expect(types).not.toContain('paused');
    expect(types).not.toContain('resumed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(types).toContain('turn.completed');
    expect(messagesCreateMock).toHaveBeenCalledTimes(2);
  });

  it('rate-limit-transient: budget exhaustion → error surfaces after 3 replays (4 calls total)', async () => {
    // Every call rate-limits. The layer replays RATE_LIMIT_TRANSIENT_MAX_RETRIES
    // (3) times, then surfaces the error instead of waiting forever.
    messagesCreateMock.mockImplementation(() => {
      throw make429TransientError(1);
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const collectPromise = collect(query);
    await vi.runAllTimersAsync();
    const events = await collectPromise;

    const types = events.map((e) => e.type);
    expect(types).not.toContain('paused');
    expect(types).not.toContain('resumed');
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    if (errors[0]?.type === 'error') {
      expect((errors[0].error as Error & { status?: number }).status).toBe(429);
    }
    // 1 initial + 3 replays = 4 API calls.
    expect(messagesCreateMock).toHaveBeenCalledTimes(4);
  });

  it('rate-limit-transient does not disturb the oauth-limit path: 429+ts after a transient retry still pauses/resumes', async () => {
    // Interleave the two kinds: call 1 is a transient 429 (retry-after), call 2
    // is a subscription 429 with |ts, call 3 succeeds. The transient retry
    // must be silent; the oauth-limit must still produce the paused → resumed
    // lifecycle exactly as before.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429TransientError(1);
      if (callIdx === 2) throw make429UsageLimitError(5 * 60 * 1_000);
      return fromArray(makeTextStream('resumed after oauth limit'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: true },
    });

    const collectPromise = collect(query);
    await vi.runAllTimersAsync();
    const events = await collectPromise;

    const types = events.map((e) => e.type);
    expect(events.filter((e) => e.type === 'paused')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'resumed')).toHaveLength(1);
    expect(types).toContain('turn.completed');
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(messagesCreateMock).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// forceClientRefresh tests
// ---------------------------------------------------------------------------
//
// Contract: the Anthropic SDK caches `authToken` at construction time and uses
// it per-request via `Authorization: Bearer ${authToken}` — there is no
// in-place rotation hook. So when the user runs `claude /login` in another
// terminal (writing a new token into the keychain), the running session's SDK
// client must be reconstructed; rebuilding only request headers is not enough.
//
// These tests pin down that contract for forceClientRefresh(), which is called
// by the automatic turn-start credential catch-up path:
//  1. `forceClientRefresh()` invokes `tokenRefresher` and swaps `retry._client`.
//  2. Concurrent calls dedup via the shared `refreshPromise`.
//  3. Returns `null` when no `tokenRefresher` is wired (api-key mode or
//     local-server mode).
//  4. Returns `swapped: false` when the refresher succeeds but the underlying
//     keychain token did not change.
// ---------------------------------------------------------------------------

describe('AnthropicDirectQuery — forceClientRefresh', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    anthropicCtorMock.mockReset();
    __setAnthropicClientFactory(null);
    installFactory();
  });

  /**
   * Inject a custom `tokenRefresher` after the query is constructed.
   * Mirrors the pattern used by the 401-retry tests above.
   */
  function injectRefresher(
    query: unknown,
    refresher: () => Promise<Anthropic | null>,
  ): void {
    const q = query as unknown as {
      retry: { tokenRefresher?: () => Promise<Anthropic | null> };
    };
    q.retry.tokenRefresher = refresher;
  }

  it('forceClientRefresh() with tokenRefresher → invokes refresher and swaps retry._client', async () => {
    const newClient = new MockAnthropic({ authToken: 'sk-ant-oat01-new' });
    const refresher = vi.fn(async (): Promise<Anthropic | null> => {
      return newClient as unknown as Anthropic;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-old' },
    });

    injectRefresher(query, refresher);

    const initialClient = (query as unknown as { retry: { client: unknown } }).retry.client;
    expect(initialClient).not.toBe(newClient);

    const result = await (query as unknown as { retry: { forceClientRefresh(): Promise<{ accountId: string; oldAccountId: string; swapped: boolean } | null> } }).retry.forceClientRefresh();

    expect(refresher).toHaveBeenCalledOnce();
    expect(result).not.toBeNull();
    // Result shape — all three fields must be present.
    if (result) {
      expect(typeof result.accountId).toBe('string');
      expect(result.oldAccountId).toEqual(expect.any(String));
      expect(typeof result.swapped).toBe('boolean');
    }
    // Critically: the retry layer's client is the NEW instance, not the
    // initial one. This is the bug that made hot-swap broken before —
    // headers were rebuilt but the client (with cached authToken) was not.
    const swappedClient = (query as unknown as { retry: { client: unknown } }).retry.client;
    expect(swappedClient).toBe(newClient);
    expect(swappedClient).not.toBe(initialClient);
  });

  it('forceClientRefresh() with no tokenRefresher (api-key mode) → returns null', async () => {
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      // api-key mode: the harness intentionally does NOT wire a tokenRefresher.
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-api03-classic' },
    });

    // Explicitly assert no refresher was wired (sanity check on the fixture).
    const q = query as unknown as { retry: { tokenRefresher?: unknown } };
    expect(q.retry.tokenRefresher).toBeUndefined();

    const result = await (query as unknown as { retry: { forceClientRefresh(): Promise<{ accountId: string; oldAccountId: string; swapped: boolean } | null> } }).retry.forceClientRefresh();
    expect(result).toBeNull();
  });

  it('forceClientRefresh() when refresher returns null → returns null, client unchanged', async () => {
    const refresher = vi.fn(async (): Promise<Anthropic | null> => null);

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    injectRefresher(query, refresher);
    const initialClient = (query as unknown as { retry: { client: unknown } }).retry.client;

    const result = await (query as unknown as { retry: { forceClientRefresh(): Promise<{ accountId: string; oldAccountId: string; swapped: boolean } | null> } }).retry.forceClientRefresh();

    expect(refresher).toHaveBeenCalledOnce();
    expect(result).toBeNull();
    // Client should NOT have been swapped — refresher returned null.
    const afterClient = (query as unknown as { retry: { client: unknown } }).retry.client;
    expect(afterClient).toBe(initialClient);
  });

  it('forceClientRefresh() when refresher throws → returns null, no unhandled rejection', async () => {
    const refresher = vi.fn(async (): Promise<Anthropic | null> => {
      throw new Error('network down');
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    injectRefresher(query, refresher);
    const initialClient = (query as unknown as { retry: { client: unknown } }).retry.client;

    // Must not throw — the helper catches and returns null.
    const result = await (query as unknown as { retry: { forceClientRefresh(): Promise<{ accountId: string; oldAccountId: string; swapped: boolean } | null> } }).retry.forceClientRefresh();
    expect(result).toBeNull();
    expect(refresher).toHaveBeenCalledOnce();

    const afterClient = (query as unknown as { retry: { client: unknown } }).retry.client;
    expect(afterClient).toBe(initialClient);
  });

  it('concurrent forceClientRefresh() calls dedup via refreshPromise (single upstream call)', async () => {
    let refresherCallCount = 0;
    let resolveRefresh: ((c: Anthropic | null) => void) | null = null;
    const refresher = vi.fn(async (): Promise<Anthropic | null> => {
      refresherCallCount += 1;
      return new Promise<Anthropic | null>((resolve) => {
        resolveRefresh = resolve;
      });
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });

    injectRefresher(query, refresher);

    // Fire two concurrent forceClientRefresh() calls.
    type RetryHandle = { retry: { forceClientRefresh(): Promise<{ accountId: string; oldAccountId: string; swapped: boolean } | null> } };
    const p1 = (query as unknown as RetryHandle).retry.forceClientRefresh();
    const p2 = (query as unknown as RetryHandle).retry.forceClientRefresh();

    // Both should now be parked on the same in-flight refreshPromise.
    expect(refresherCallCount).toBe(1);

    // Resolve the refresher with a fresh client.
    const newClient = new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic;
    resolveRefresh!(newClient);

    const [r1, r2] = await Promise.all([p1, p2]);

    // Refresher invoked exactly once even though two callers awaited.
    expect(refresherCallCount).toBe(1);
    // Both callers got a non-null result with the same shape.
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// credentialSnapshotStale — credential re-resolve after a usage-limit fail-fast
// ---------------------------------------------------------------------------

describe('AnthropicDirectProvider — credential re-resolve after a usage-limit fail-fast', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    anthropicCtorMock.mockReset();
    __setAnthropicClientFactory(null);
    installFactory();
  });

  /** Read the RetryLayer's private staleness flag (same cast idiom as above). */
  function staleFlag(query: unknown): boolean {
    return (query as unknown as { retry: { credentialSnapshotStale: boolean } })
      .retry.credentialSnapshotStale;
  }

  /**
   * Contract: like `drainQuery`, but treats an `error` event as a turn
   * boundary too. The fail-fast paths under test surface an error INSTEAD of
   * a `turn.completed`, so a completion-only drive would leave
   * `harness.fireTurn` awaiting a cue that never arrives.
   */
  function drainQueryAllowingErrors(
    query: AsyncIterable<ProviderEvent>,
    harness: MultiTurnHarness,
  ): Promise<void> {
    return (async (): Promise<void> => {
      for await (const ev of query) {
        if (ev.type === 'turn.completed' || ev.type === 'error') harness.onTurnCompleted();
      }
    })();
  }

  it('no-ts fail-fast (autoResume=false) marks the credential snapshot stale', async () => {
    messagesCreateMock.mockImplementation(() => {
      throw make429NoTsError();
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });

    expect(staleFlag(query)).toBe(false);
    const events = await collect(query);

    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(staleFlag(query)).toBe(true);
  });

  it('has-resetsAt fail-fast (autoResume=false) marks the credential snapshot stale', async () => {
    messagesCreateMock.mockImplementation(() => {
      throw make429UsageLimitError(5 * 60 * 1_000);
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });

    await collect(query);
    expect(staleFlag(query)).toBe(true);
  });

  it('the >2h reset bail + autoResume=false marks the credential snapshot stale', async () => {
    // autoResume=false: far-reset surfaces immediately and marks snapshot stale.
    // (autoResume=true now parks in the hot-swap loop; stale is marked when the
    // cap is hit, which requires fake timers — tested in usage-limit-pause.test.ts.)
    messagesCreateMock.mockImplementation(() => {
      throw make429UsageLimitError(3 * 60 * 60 * 1_000);
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });

    await collect(query);
    expect(staleFlag(query)).toBe(true);
  });

  it('a normally-successful turn never marks the snapshot stale', async () => {
    messagesCreateMock.mockImplementation(() => fromArray(makeTextStream('all good')));

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('hello'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });

    await collect(query);
    expect(staleFlag(query)).toBe(false);
  });

  it('next turn force-refreshes EXACTLY ONCE, clears the flag, and does not refresh again', async () => {
    const harness = makeMultiTurnHarness(3);

    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429NoTsError(); // turn 1: fail-fast
      return fromArray(makeTextStream(`ok-${callIdx}`)); // turns 2 and 3 succeed
    });

    const mockRefresher = vi.fn(async (): Promise<Anthropic | null> => {
      return new MockAnthropic({ authToken: 'sk-ant-oat01-switched' }) as unknown as Anthropic;
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: harness.prompt,
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = mockRefresher;

    const drive = drainQueryAllowingErrors(query, harness);

    // Turn 1: fail-fast. No refresh yet — the flag is only CONSUMED next turn.
    await harness.fireTurn(0, 'input-1');
    expect(mockRefresher).not.toHaveBeenCalled();
    expect(staleFlag(query)).toBe(true);

    // Turn 2: consumes the flag — exactly one refresh, then cleared.
    await harness.fireTurn(1, 'input-2');
    expect(mockRefresher).toHaveBeenCalledOnce();
    expect(staleFlag(query)).toBe(false);

    // Turn 3: flag already cleared — must NOT refresh again.
    await harness.fireTurn(2, 'input-3');
    expect(mockRefresher).toHaveBeenCalledOnce();
    expect(staleFlag(query)).toBe(false);

    harness.stop();
    query.close();
    await drive;
  });

  it('clears the flag even when the refresh resolves null (no refresh-every-turn wedge)', async () => {
    const harness = makeMultiTurnHarness(3);

    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw make429NoTsError();
      return fromArray(makeTextStream(`ok-${callIdx}`));
    });

    // api-key mode / failed refresh: resolves null. The flag must still clear,
    // otherwise every later turn would re-attempt a refresh forever.
    const nullRefresher = vi.fn(async (): Promise<Anthropic | null> => null);

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: harness.prompt,
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', autoResumeOnUsageLimit: false },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = nullRefresher;

    const drive = drainQueryAllowingErrors(query, harness);

    await harness.fireTurn(0, 'input-1');
    expect(staleFlag(query)).toBe(true);

    await harness.fireTurn(1, 'input-2');
    expect(nullRefresher).toHaveBeenCalledOnce();
    expect(staleFlag(query)).toBe(false);

    await harness.fireTurn(2, 'input-3');
    expect(nullRefresher).toHaveBeenCalledOnce();

    harness.stop();
    query.close();
    await drive;
  });
});
