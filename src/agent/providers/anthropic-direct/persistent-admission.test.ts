/**
 * #5762 R3: persistent limits gate a segment BEFORE its input enters history.
 * A refused initial prompt or Stop-hook nudge must not reach history, the
 * journal, rewind targets or the next request, and a request-less terminal
 * must not erase the previous turn's context occupancy. Partial usage must
 * never be priced as free.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { Usage } from '@anthropic-ai/sdk/resources';
import type { BeforeTurnEndFn, ProviderEvent, ProviderUsage } from '../../provider.js';
import type { JournalMessage, MessageJournal } from '../../journal/index.js';
import { AnthropicDirectProvider, __setAnthropicClientFactory } from './index.js';
import { fromArray, makeTextStream } from './loop.test-helpers.js';
import { toProviderUsage } from './usage.js';

vi.mock('../../awareness/workspace-source.js', () => ({
  gatherWorkspace: vi.fn(() => ({ branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null })),
}));

class FakeJournal implements MessageJournal {
  arr: JournalMessage[] = [];
  get length(): number { return this.arr.length; }
  append(_index: number, message: JournalMessage): void { this.arr.push(structuredClone(message)); }
  truncate(length: number): void { this.arr.length = length; }
  mark(): void {}
  forSubagent(): MessageJournal { return new FakeJournal(); }
  flush(): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
}

const createMock = vi.fn();
class MockAnthropic { messages = { create: createMock }; }

describe('anthropic-direct persistent admission', () => {
  beforeEach(() => {
    createMock.mockReset();
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });
  afterEach(() => { __setAnthropicClientFactory(null); });

  it.each(['initial', 'continuation'])('keeps rejected %s input out of history, journal and the next request', async (segment) => {
    const initial = segment === 'initial';
    createMock.mockImplementation(() => fromArray(makeTextStream(createMock.mock.calls.length === 1 && !initial ? 'first' : 'done')));
    async function* prompts() {
      yield { content: initial ? 'unsent' : 'accepted' };
      yield { content: 'next' };
    }
    const journal = new FakeJournal();
    const q = new AnthropicDirectProvider().query({
      prompt: prompts(),
      config: { model: 'claude-sonnet-4-6', apiKey: 'sk-ant-oat01-test', messageJournal: journal },
    });
    const state = (q as unknown as { state: { lastUsage: ProviderUsage | null; messages: unknown[] } }).state;
    state.lastUsage = { inputTokens: 12_000, outputTokens: 0, contextWindowTokens: 12_000, stopReason: 'end_turn' };
    const prior = await q.getContextUsage?.();
    let reject = initial;
    const seam = Object.assign(async () => { reject = true; return { continueWith: 'unsent' }; },
      { shouldStopRound: async () => reject }) as unknown as BeforeTurnEndFn;
    q.setBeforeTurnEnd?.(seam);

    const completed: ProviderUsage[] = [];
    for await (const ev of q as AsyncIterable<ProviderEvent>) {
      if (ev.type !== 'turn.completed') continue;
      completed.push(ev.usage);
      if (completed.length !== 1) continue;
      expect(q.listRewindTargets?.() ?? []).toHaveLength(initial ? 0 : 1);
      if (initial) {
        expect(await q.getContextUsage?.()).toEqual(prior);
        expect(ev.usage.inputTokens).toBeUndefined();
        expect(state.messages).toHaveLength(0);
      } else {
        // The assistant answer stays; the refused nudge never follows it.
        expect(state.messages.map((m) => (m as { role: string }).role)).toEqual(['user', 'assistant']);
      }
      q.setBeforeTurnEnd?.(undefined);
    }
    expect(completed).toHaveLength(2);
    expect(createMock).toHaveBeenCalledTimes(initial ? 1 : 2);
    expect(JSON.stringify([createMock.mock.calls, journal.arr, state.messages])).not.toContain('unsent');
  });
});

describe('anthropic-direct admission edge cases', () => {
  beforeEach(() => {
    createMock.mockReset();
    createMock.mockImplementation(() => fromArray(makeTextStream('done')));
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });
  afterEach(() => { __setAnthropicClientFactory(null); });

  async function runOnce(shouldStopRound: (cost: number | undefined, signal: AbortSignal) => Promise<boolean>, onQuery?: (q: { interrupt?: () => Promise<void> }) => void) {
    async function* prompts() { yield { content: 'go' }; yield { content: 'next' }; }
    const q = new AnthropicDirectProvider().query({
      prompt: prompts(),
      config: { model: 'claude-sonnet-4-6', apiKey: 'sk-ant-oat01-test' },
    });
    onQuery?.(q as never);
    const seam = Object.assign(async () => undefined, { shouldStopRound }) as unknown as BeforeTurnEndFn;
    q.setBeforeTurnEnd?.(seam);
    const terminals: ProviderEvent[] = [];
    for await (const ev of q as AsyncIterable<ProviderEvent>) {
      if (ev.type !== 'turn.completed' && ev.type !== 'error') continue;
      terminals.push(ev);
      q.setBeforeTurnEnd?.(undefined);
    }
    return { terminals, messages: (q as unknown as { state: { messages: unknown[] } }).state.messages };
  }

  it('a limit crossed after driver admission does not strand the admitted prompt', async () => {
    let calls = 0;
    // Admits once, then refuses every later check (deadline crossed).
    const { terminals } = await runOnce(async () => ++calls > 1);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(calls).toBe(1);
    expect(terminals.every((e) => e.type === 'turn.completed')).toBe(true);
  });

  it('an abort during admission reports an interrupt, not a limit stop', async () => {
    let query: { interrupt?: () => Promise<void> } = {};
    const { terminals, messages } = await runOnce(async () => { await query.interrupt?.(); return true; }, (q) => { query = q; });
    const first = terminals[0];
    expect(first?.type === 'turn.completed' && first.usage.stopReason).toBe('interrupted');
    expect(JSON.stringify(messages)).not.toContain('"go"');
  });

  it('a throwing limit check fails closed with an error and keeps the session alive', async () => {
    const { terminals, messages } = await runOnce(async () => { throw new Error('limit check broke'); });
    expect(terminals[0]?.type).toBe('error');
    expect(terminals).toHaveLength(2);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(messages)).not.toContain('"go"');
  });
});

describe('anthropic-direct partial usage pricing', () => {
  const model = 'claude-sonnet-4-6';
  it.each([
    ['missing output', { input_tokens: 10 }],
    ['missing input', { output_tokens: 10 }],
    ['negative input', { input_tokens: -1, output_tokens: 10 }],
  ])('leaves cost unset on %s', (_label, usage) => {
    const out = toProviderUsage(usage as unknown as Usage, 'end_turn', model);
    expect(out.totalCostUsd).toBeUndefined();
  });
  it('prices complete counts, including explicit zeros', () => {
    expect(toProviderUsage({ input_tokens: 0, output_tokens: 0 } as unknown as Usage, 'end_turn', model).totalCostUsd).toBe(0);
    expect(toProviderUsage({ input_tokens: 1000, output_tokens: 10 } as unknown as Usage, 'end_turn', model).totalCostUsd).toBeGreaterThan(0);
  });
});
