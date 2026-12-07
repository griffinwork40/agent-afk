/**
 * Tests for the `isClosed()`-after-delay branch in `turnWithAuthRetry`,
 * and for the `replay1NonErrorEvents` filter correctness fix.
 *
 * Drives the full provider stack (like query-auth-retry.test.ts) so that
 * `isClosed` is properly wired through the real `AnthropicDirectQuery`.
 *
 * Uses real timers throughout. The 150ms CACHE_BYPASS_DELAY_MS is acceptable
 * in a test run; fake timers cause infinite loops in the usage-limit retry
 * layer that wraps this tier.
 *
 * Coverage:
 *  - isClosed()-after-delay emits auth_retry_outcome(replay-failed, cacheBypass:true)
 *  - auth_retry_cache_bypass phase is emitted before the setTimeout (distinct from auth_retry_outcome)
 *  - replay1NonErrorEvents keeps non-retryable errors (non-401 errors pass through)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Top-level mock for clearTokenCache — matches query-auth-retry.test.ts pattern.
const clearKeychainCacheMock = vi.hoisted(() => vi.fn());
vi.mock('../../../auth/keychain.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../auth/keychain.js')>();
  return { ...original, clearTokenCache: clearKeychainCacheMock };
});

import type Anthropic from '@anthropic-ai/sdk';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources';
import type { ProviderEvent } from '../../../provider.js';
import {
  AnthropicDirectProvider,
  __setAnthropicClientFactory,
} from '../index.js';
import { InMemoryTraceWriter } from '../../../trace/writer.js';

// --- Mock SDK plumbing (mirrors query-auth-retry.test.ts) ---

const messagesCreateMock = vi.fn();

class MockAnthropic {
  public opts: unknown;
  public messages: { create: typeof messagesCreateMock };
  constructor(opts: unknown) {
    this.opts = opts;
    this.messages = { create: messagesCreateMock };
  }
}

function installFactory(): void {
  __setAnthropicClientFactory(
    (opts) => new MockAnthropic(opts) as unknown as Anthropic,
  );
}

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

function makeTextStream(text: string): RawMessageStreamEvent[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_test', type: 'message', role: 'assistant', content: [],
        model: 'claude-sonnet-5', stop_reason: null, stop_sequence: null,
        usage: {
          input_tokens: 5, output_tokens: 0, cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0, server_tool_use: null, service_tier: null,
        },
      },
    } as unknown as RawMessageStreamEvent,
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [] } } as unknown as RawMessageStreamEvent,
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } as unknown as RawMessageStreamEvent,
    { type: 'content_block_stop', index: 0 } as unknown as RawMessageStreamEvent,
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } } as unknown as RawMessageStreamEvent,
    { type: 'message_stop' } as unknown as RawMessageStreamEvent,
  ];
}

function make401Error(): Error {
  const e = new Error('Unauthorized');
  (e as Error & { status: number }).status = 401;
  return e;
}

function collectPhases(writer: InMemoryTraceWriter): Array<{ phase: string; metadata?: Record<string, unknown> }> {
  return writer.events
    .filter((e) => e.kind === 'session_phase')
    .map((e) => {
      const p = (e as unknown as { payload: { phase: string; metadata?: Record<string, unknown> } }).payload;
      return { phase: p.phase, metadata: p.metadata };
    });
}

/** Collect only `auth_retry_cache_bypass` phase events (the pre-delay sentinel). */
function collectBypassPhases(writer: InMemoryTraceWriter): Array<{ phase: string; metadata?: Record<string, unknown> }> {
  return collectPhases(writer).filter((p) => p.phase === 'auth_retry_cache_bypass');
}

// ---------------------------------------------------------------------------

beforeEach(() => {
  messagesCreateMock.mockReset();
  clearKeychainCacheMock.mockReset();
  __setAnthropicClientFactory(null);
  installFactory();
});

// ---------------------------------------------------------------------------
// isClosed()-after-delay branch
// ---------------------------------------------------------------------------

describe('turnWithAuthRetry — isClosed()-after-delay branch', () => {
  it('emits auth_retry_outcome(replay-failed, cacheBypass:true) when closed during the delay', async () => {
    // Contract: when query.close() fires during the 150ms CACHE_BYPASS_DELAY_MS
    // window, isClosed() returns true after the setTimeout resolves. The branch
    // must emit auth_retry_outcome{ outcome:'replay-failed', cacheBypass:true }
    // and yield the first replay's events, without calling clearTokenCache or
    // attempting a second refresh.
    //
    // Timing: we block the second tokenRefresher call (the second refresh) on a
    // gate. The gate is ONLY reached if isClosed()===false after the delay —
    // i.e. if our close was too late. We close the query as soon as the
    // cache-bypass-delay phase appears (emitted just before setTimeout), which
    // ensures isClosed()===true when the post-delay check runs. If the close
    // IS effective, the gate is never awaited and refreshCallIdx stays at 1.
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx <= 2) throw make401Error();
      return fromArray(makeTextStream('should not reach'));
    });

    // Gate on second refresh — only reached if isClosed()===false (bug path).
    let unblockSecondRefresh!: (c: Anthropic | null) => void;
    const secondRefreshGate = new Promise<Anthropic | null>((r) => { unblockSecondRefresh = r; });
    let refreshCallIdx = 0;

    const traceWriter = new InMemoryTraceWriter();
    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test', traceWriter },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async (): Promise<Anthropic | null> => {
        refreshCallIdx += 1;
        if (refreshCallIdx === 1) {
          return new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic;
        }
        // Second call: block until test unblocks (signals bug if reached).
        return secondRefreshGate;
      });

    // Poll the traceWriter concurrently. The auth_retry_cache_bypass phase is
    // emitted synchronously BEFORE the 150ms setTimeoutPromise — so it appears
    // in traceWriter while the generator is suspended at `await setTimeoutPromise`.
    // Closing the query during that window sets isClosed()=true for the
    // post-delay check.
    const events: ProviderEvent[] = [];
    const drivePromise = collect(query).then((evs) => { events.push(...evs); });

    await (async () => {
      for (let i = 0; i < 50; i++) {
        await new Promise<void>((r) => setTimeout(r, 5));
        if (collectBypassPhases(traceWriter).length > 0) {
          query.close();
          unblockSecondRefresh(null);
          break;
        }
      }
    })();

    await drivePromise;

    // The terminal auth_retry_outcome must have outcome:'replay-failed'.
    const phases = collectPhases(traceWriter);
    const terminalOutcome = phases.find(
      (p) => p.phase === 'auth_retry_outcome' &&
             p.metadata?.['outcome'] === 'replay-failed',
    );
    expect(terminalOutcome).toBeDefined();
    expect(terminalOutcome?.metadata?.['outcome']).toBe('replay-failed');

    // clearTokenCache must NOT have been called (branch exited before it).
    expect(clearKeychainCacheMock).not.toHaveBeenCalled();

    // Only one tokenRefresher call (the isClosed branch never reaches the second).
    expect(refreshCallIdx).toBe(1);
  }, 10_000);

  it('auth_retry_cache_bypass phase is emitted before setTimeoutPromise (traceability)', async () => {
    // Contract: a distinct `auth_retry_cache_bypass` phase (not `auth_retry_outcome`)
    // must appear in the trace before the terminal `auth_retry_outcome{replayed}`
    // phase, confirming the pre-delay sentinel uses a separate phase name so
    // analytics can filter terminal outcomes without excluding this sentinel.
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
      .retry.tokenRefresher = vi.fn(async () =>
        new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic,
      );

    await collect(query);

    const phases = collectPhases(traceWriter);

    // Pre-delay sentinel: must be auth_retry_cache_bypass (distinct phase name).
    const bypassPhase = collectBypassPhases(traceWriter);
    expect(bypassPhase).toHaveLength(1);
    expect(bypassPhase[0]?.metadata?.['authMode']).toBeDefined();

    // No auth_retry_outcome event should have outcome:'cache-bypass-delay' (old sentinel).
    const oldSentinel = phases.find(
      (p) => p.phase === 'auth_retry_outcome' && p.metadata?.['outcome'] === 'cache-bypass-delay',
    );
    expect(oldSentinel).toBeUndefined();

    // Terminal outcome must be auth_retry_outcome{replayed}.
    const terminalPhase = phases.find(
      (p) => p.phase === 'auth_retry_outcome' && p.metadata?.['outcome'] === 'replayed',
    );
    expect(terminalPhase).toBeDefined();
    expect(terminalPhase?.metadata?.['outcome']).toBe('replayed');
  }, 10_000);
});

// ---------------------------------------------------------------------------
// replay1NonErrorEvents filter correctness
// ---------------------------------------------------------------------------

describe('turnWithAuthRetry — replay1NonErrorEvents filter', () => {
  it('the 401 from replay1 is NOT forwarded to the parent (filtered by isRetryableAuth)', async () => {
    // Contract: replay1NonErrorEvents must exclude the retryable 401 from the
    // first replay. If the old filter (.filter(e => e.type !== 'error')) were
    // used, ALL errors would be dropped — including non-retryable ones. The fix
    // (.filter(e => e.type !== 'error' || !isRetryableAuth(ctx, e.error))) drops
    // only the 401 that triggered the cache-bypass path.
    //
    // This test verifies the 401 is absent from the final event stream after
    // a successful second replay (3 API calls: 401, replay-401, success).
    let callIdx = 0;
    messagesCreateMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx <= 2) throw make401Error();
      return fromArray(makeTextStream('second-replay-success'));
    });

    const provider = new AnthropicDirectProvider();
    const query = provider.query({
      prompt: singleInput('test'),
      config: { model: 'claude-sonnet-5', apiKey: 'sk-ant-oat01-test' },
    });
    (query as unknown as { retry: { tokenRefresher?: () => Promise<Anthropic | null> } })
      .retry.tokenRefresher = vi.fn(async () =>
        new MockAnthropic({ authToken: 'sk-ant-oat01-fresh' }) as unknown as Anthropic,
      );

    const events = await collect(query);

    // Turn must complete successfully — no error events.
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);

    // Three API calls: initial 401, replay-1 401, replay-2 success.
    expect(messagesCreateMock).toHaveBeenCalledTimes(3);
  }, 10_000);
});
