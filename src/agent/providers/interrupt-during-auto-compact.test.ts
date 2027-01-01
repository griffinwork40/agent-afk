/**
 * #6142: an interrupt that lands while the provider auto-compacts must stop
 * the user turn that is waiting behind that compaction.
 *
 * Turn-boundary compaction runs when the consumer pulls again after a turn's
 * terminal, i.e. after the session has already pushed the next message. The
 * session forwards one interrupt per turn, so if the compaction swallows it
 * the turn runs to its natural end with nothing left to stop it.
 */
import type OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHookRegistry, type HookRegistry } from '../hooks.js';
import { QueryInputStream } from '../session/input-iterable.js';
import type { ProviderEvent, ProviderQuery } from '../provider.js';
import type { AgentConfig } from '../types/config-types.js';
import { COMPACT_SYSTEM_PROMPT } from './shared/compaction.js';
import { AnthropicDirectProvider } from './anthropic-direct/index.js';
import { __setOpenAIClientFactory, OpenAICompatibleQuery } from './openai-compatible/query.js';

/** Over the auto-compaction trigger of a 1M window, below the overflow guard. */
const HIGH_TOKENS = 850_000;

/** What the fake model API saw, and a signal for "the summary request is open". */
class FakeApi {
  readonly turnRequests: string[] = [];
  summaryOpen!: Promise<void>;
  private markOpen: () => void = () => {};
  constructor() { this.summaryOpen = new Promise((resolve) => { this.markOpen = resolve; }); }
  /** A summary request that ends only when it is aborted. */
  summary(signal: AbortSignal | undefined): Promise<never> {
    this.markOpen();
    return new Promise((_, reject) => {
      const abort = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }
}

type Setup = (api: FakeApi, input: QueryInputStream, hooks: HookRegistry) => ProviderQuery;

const HISTORY = ['first', 'second', 'third'].flatMap((text) => [
  { role: 'user' as const, content: [{ type: 'text' as const, text }] },
  { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'reply' }] },
]);

const anthropic: Setup = (api, input, hookRegistry) => {
  const create = async (body: { system?: unknown; messages: unknown[] }, opts?: { signal?: AbortSignal }) => {
    if (body.system === COMPACT_SYSTEM_PROMPT) return api.summary(opts?.signal);
    api.turnRequests.push(JSON.stringify(body.messages.at(-1)));
    return (async function* () {
      yield { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: HIGH_TOKENS, output_tokens: 1 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } };
      yield { type: 'message_stop' };
    })();
  };
  const provider = new AnthropicDirectProvider({ hookRegistry, clientFactory: (() => ({ messages: { create } })) as never });
  return provider.query({
    prompt: input.createIterable(),
    config: { model: 'sonnet_1m', apiKey: 'sk-ant-api03-test', autoCompact: true, hookRegistry, resumeMessages: HISTORY } as AgentConfig,
  });
};

const openai: Setup = (api, input, hookRegistry) => {
  const create = async (body: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
    if (body['instructions'] === COMPACT_SYSTEM_PROMPT) return api.summary(opts?.signal);
    api.turnRequests.push(JSON.stringify((body['input'] as unknown[]).at(-1)));
    return (async function* () {
      yield { type: 'response.output_text.delta', delta: 'answer' };
      yield { type: 'response.completed', response: { usage: { input_tokens: HIGH_TOKENS, output_tokens: 1, total_tokens: HIGH_TOKENS + 1 } } };
    })();
  };
  __setOpenAIClientFactory(() => ({ responses: { create } }) as unknown as OpenAI);
  return new OpenAICompatibleQuery({
    auth: { apiKey: 'test', source: 'config' }, useResponsesApi: true, model: 'gpt-5.5', synthesizedSessionId: 's',
    promptStream: input.createIterable(),
    config: { model: 'gpt-5.5', autoCompact: true, hookRegistry, resumeMessages: HISTORY } as AgentConfig,
  });
};

/** Pull one turn's events, up to and including its terminal. */
async function readTurn(it: AsyncIterator<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  while (true) {
    const next = await it.next();
    if (next.done) return events;
    events.push(next.value);
    if (next.value.type === 'turn.completed' || next.value.type === 'error') return events;
  }
}

describe.each([['anthropic-direct', anthropic], ['openai-compatible', openai]] as const)(
  '%s: interrupt during turn-boundary auto-compaction',
  (_name, setup) => {
    beforeEach(() => {
      vi.stubEnv('AFK_COMPACT_MODEL', undefined);
      vi.stubEnv('AFK_COMPACT_KEEP_LAST_TURNS', '2');
    });
    afterEach(() => {
      __setOpenAIClientFactory(null);
      vi.unstubAllEnvs();
    });

    async function interruptedTurn(during: 'summary' | 'hook') {
      const api = new FakeApi();
      const input = new QueryInputStream(() => undefined);
      const hooks = createHookRegistry();
      const query = setup(api, input, hooks);
      if (during === 'hook') hooks.register('PreCompact', async () => { await query.interrupt(); return {}; });
      const it = query[Symbol.asyncIterator]();
      input.pushUserMessage('one');
      expect((await readTurn(it)).at(-1)?.type).toBe('turn.completed');

      input.pushUserMessage('two');
      const second = readTurn(it);
      if (during === 'summary') {
        await api.summaryOpen;
        await query.interrupt();
      }
      return { api, input, it, query, events: await second };
    }

    it.each(['summary', 'hook'] as const)('ends the waiting turn (interrupted in the %s)', async (during) => {
      const { api, query, events } = await interruptedTurn(during);
      // A pass that started is announced; one stopped in its hook never started.
      const notices = during === 'hook' ? [] : [
        expect.objectContaining({ type: 'notice', compaction: expect.objectContaining({ phase: 'started' }) }),
        expect.objectContaining({ type: 'notice', compaction: expect.objectContaining({ phase: 'ended', outcome: 'cancelled' }) }),
      ];
      expect(events).toEqual([
        ...notices,
        expect.objectContaining({ type: 'turn.completed', usage: expect.objectContaining({ stopReason: 'interrupted' }) }),
      ]);
      expect(api.turnRequests).toHaveLength(1);
      query.close();
    });

    it('runs the message after the interrupted one', async () => {
      const { api, input, it: events, query } = await interruptedTurn('summary');
      input.pushUserMessage('three');
      expect((await readTurn(events)).some((e) => e.type === 'assistant.message')).toBe(true);
      expect(api.turnRequests).toHaveLength(2);
      expect(api.turnRequests[1]).toContain('three');
      query.close();
    });
  },
);
