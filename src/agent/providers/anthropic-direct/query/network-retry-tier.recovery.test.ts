/**
 * Network-retry tier: SDK connection-error routing and per-sequence budgets.
 *
 * Coverage:
 *   - The SDK's `APIConnectionTimeoutError` ("Request to … timed out") parks the
 *     turn, including when fast-mode annotation wraps it in a plain Error.
 *   - `APIUserAbortError` (what the SDK throws when our request signal fires)
 *     is never treated as a network blip.
 *   - A timeout that arrives after the turn signal aborted is not replayed.
 *   - Recover-then-blip: model progress after a pause resets the budget, so a
 *     second blip later in the same turn gets a fresh pause, not exhaustion.
 *   - Bookkeeping events (`notice`) do not count as progress.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { ProviderEvent } from '../../../provider.js';
import type { RunTurnInput } from '../types.js';

const runTurnMock = vi.hoisted(() => vi.fn());
vi.mock('../loop.js', () => ({ runTurn: runTurnMock }));
vi.mock('../../../auth/keychain.js', () => ({
  loadClaudeCodeOauthToken: () => 'tok',
  parseAccountIdentifier: () => 'acct',
}));
vi.mock('../auth.js', () => ({ buildRequestHeaders: () => ({ 'x-req': 'new' }) }));
vi.mock('../../../trace/emit.js', () => ({ emitSessionPhase: vi.fn().mockResolvedValue(undefined) }));

const { RetryLayer } = await import('./retry-layer.js');
const { NETWORK_RETRY_MAX_WAIT_MS } = await import('./retry-constants.js');

// Stand-ins for the SDK classes: the classifiers key on constructor name, and
// the SDK leaves `name` as 'Error', so plain subclasses with these names match.
class APIConnectionTimeoutError extends Error {}
class APIUserAbortError extends Error {}

const cleanDone: ProviderEvent = { type: 'turn.completed', usage: { stopReason: 'end_turn' }, sessionId: 's1' };
const text = (t: string): ProviderEvent => ({ type: 'delta.text', text: t, sessionId: 's1' });
const timeoutEvent = (): ProviderEvent => ({
  type: 'error',
  error: new APIConnectionTimeoutError('Request to api.anthropic.com timed out'),
});

/** One scripted attempt: events, with an optional fake-time gap before an index. */
interface Attempt {
  events: ProviderEvent[];
  gapBefore?: { index: number; ms: number };
}

function scriptAttempts(...attempts: Attempt[]): void {
  let i = 0;
  runTurnMock.mockImplementation(() => {
    const attempt = attempts[Math.min(i, attempts.length - 1)] ?? { events: [] };
    i++;
    return (async function* () {
      for (const [idx, e] of attempt.events.entries()) {
        if (attempt.gapBefore?.index === idx) {
          await new Promise((r) => setTimeout(r, attempt.gapBefore!.ms));
        }
        yield e;
      }
    })();
  });
}

function makeLayer() {
  return new RetryLayer({
    client: {} as unknown as Anthropic,
    authMode: 'api-key',
    initSessionId: 's1',
    autoResumeOnUsageLimit: true,
    surface: 'cli',
  });
}

function makeInput(signal: AbortSignal): RunTurnInput {
  return {
    client: {} as never,
    messages: [{ role: 'user', content: 'hi' }],
    system: null,
    tools: null,
    toolDispatcher: {} as never,
    model: 'claude-test',
    maxTokens: 1024,
    headers: {},
    signal,
    ctx: { sessionId: 's1' } as never,
  };
}

async function run(signal: AbortSignal, advanceMs: number): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  const done = (async () => {
    for await (const e of makeLayer().turnWithRetries(makeInput(signal), () => false)) out.push(e);
  })();
  await vi.advanceTimersByTimeAsync(advanceMs);
  await done;
  return out;
}

const pausedCount = (events: ProviderEvent[]) =>
  events.filter((e) => e.type === 'paused' && e.reason === 'network').length;

beforeEach(() => {
  runTurnMock.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('network-retry tier — SDK connection errors', () => {
  it('parks and replays on APIConnectionTimeoutError', async () => {
    scriptAttempts({ events: [timeoutEvent()] }, { events: [cleanDone] });
    const events = await run(new AbortController().signal, 10_000);
    expect(runTurnMock).toHaveBeenCalledTimes(2);
    expect(pausedCount(events)).toBe(1);
    expect(events.some((e) => e.type === 'resumed')).toBe(true);
    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('parks on a fast-mode-wrapped timeout (original on the cause chain)', async () => {
    const inner = new APIConnectionTimeoutError('Request to api.anthropic.com timed out');
    const wrapped = new Error('[fast mode] Request to api.anthropic.com timed out', { cause: inner });
    scriptAttempts({ events: [{ type: 'error', error: wrapped }] }, { events: [cleanDone] });
    const events = await run(new AbortController().signal, 10_000);
    expect(pausedCount(events)).toBe(1);
    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('does not treat APIUserAbortError as a network blip', async () => {
    scriptAttempts({ events: [{ type: 'error', error: new APIUserAbortError('Request was aborted.') }] });
    const events = await run(new AbortController().signal, 10_000);
    expect(runTurnMock).toHaveBeenCalledTimes(1);
    expect(pausedCount(events)).toBe(0);
    expect(events.at(-1)?.type).toBe('error');
  });

  it('does not replay a timeout once the turn signal has aborted', async () => {
    const ac = new AbortController();
    ac.abort('interrupted');
    scriptAttempts({ events: [timeoutEvent()] }, { events: [cleanDone] });
    const events = await run(ac.signal, 10_000);
    expect(runTurnMock).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'resumed')).toBe(false);
    expect(events.at(-1)?.type).toBe('error');
  });
});

describe('network-retry tier — per-sequence budget', () => {
  const longGap = NETWORK_RETRY_MAX_WAIT_MS + 100_000;
  // A message-classified error, so this isolates the budget reset from the
  // timeout routing above.
  const dnsEvent = (): ProviderEvent => ({
    type: 'error',
    error: Object.assign(new Error('getaddrinfo ENOTFOUND api.anthropic.com'), { code: 'ENOTFOUND' }),
  });

  it('gives a second blip a fresh budget after the replay made progress', async () => {
    // Attempt 1 blips. The replay streams text, works past the whole wait
    // budget, then blips again. Attempt 3 finishes.
    scriptAttempts(
      { events: [dnsEvent()] },
      { events: [text('working'), dnsEvent()], gapBefore: { index: 1, ms: longGap } },
      { events: [cleanDone] },
    );
    const events = await run(new AbortController().signal, longGap + 60_000);
    expect(runTurnMock).toHaveBeenCalledTimes(3);
    expect(pausedCount(events)).toBe(2);
    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('does not reset the budget on bookkeeping events', async () => {
    const notice: ProviderEvent = { type: 'notice', text: 'compacting', kind: 'compaction', sessionId: 's1' };
    scriptAttempts(
      { events: [dnsEvent()] },
      { events: [notice, dnsEvent()], gapBefore: { index: 1, ms: longGap } },
      { events: [cleanDone] },
    );
    const events = await run(new AbortController().signal, longGap + 60_000);
    expect(runTurnMock).toHaveBeenCalledTimes(2);
    expect(pausedCount(events)).toBe(1);
    expect(events.at(-1)?.type).toBe('error');
  });
});
