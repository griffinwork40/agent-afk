import type OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookBlockedError } from '../../../utils/errors.js';
import { createHookRegistry } from '../../hooks.js';
import type { JournalMessage } from '../../journal/index.js';
import type { ProviderEvent } from '../../provider.js';
import type { AgentConfig } from '../../types/config-types.js';
import { COMPACT_SYSTEM_PROMPT } from '../shared/compaction.js';
import { __setOpenAIClientFactory, OpenAICompatibleQuery } from './query.js';

// Hermetic catalog: API and OAuth have different windows for the same model.
vi.mock('./models-catalog.js', async (original) => ({
  ...(await original<typeof import('./models-catalog.js')>()),
  loadModelsCatalog: () => new Map([['gpt-6.3-astra', {
    slug: 'gpt-6.3-astra', context_window: 272_000, max_context_window: 872_000,
    effective_context_window_percent: 95,
  }]]),
}));

beforeEach(() => {
  vi.stubEnv('AFK_COMPACT_MODEL', undefined);
  vi.stubEnv('AFK_COMPACT_KEEP_LAST_TURNS', '2');
  vi.stubEnv('AFK_COMPACT_SHRINK_FRACTION', '0.7');
});
afterEach(() => {
  __setOpenAIClientFactory(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function setup(seed = 701_000, responseTokens = 100, config: Partial<AgentConfig> = {}) {
  const history: JournalMessage[] = ['first', 'second'].flatMap((text): JournalMessage[] => [
    { role: 'user', content: [{ type: 'text', text }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
  ]);
  const hookRegistry = createHookRegistry();
  const hook = vi.spyOn(hookRegistry, 'dispatch');
  const summarize = vi.fn(async () => 'SUMMARY');
  const requests: string[] = [];
  const create = vi.fn(async (args: Record<string, unknown>) => {
    const isSummary = args['instructions'] === COMPACT_SYSTEM_PROMPT;
    requests.push(isSummary ? 'summary' : 'turn');
    const text = isSummary ? await summarize() : 'answer';
    return (async function* () {
      yield { type: 'response.output_text.delta', delta: text };
      yield { type: 'response.completed', response: {
        usage: { input_tokens: responseTokens, output_tokens: 1, total_tokens: responseTokens + 1 },
      } };
    })();
  });
  __setOpenAIClientFactory(() => ({ responses: { create } }) as unknown as OpenAI);
  const model = 'gpt-6.3-astra';
  const query = new OpenAICompatibleQuery({
    auth: { apiKey: 'test', source: 'chatgpt-oauth' }, model, synthesizedSessionId: 'session',
    promptStream: (async function* () { yield { content: 'PENDING' }; })(),
    config: {
      model, autoCompact: true, hookRegistry, resumeMessages: history,
      resumeHistory: [{ user: 'second', assistant: 'reply', inputTokens: seed }], ...config,
    } as AgentConfig,
  });
  const collect = async () => {
    const events: ProviderEvent[] = [];
    for await (const event of query) events.push(event);
    expect(query.abort.isIdle()).toBe(true);
    return events;
  };
  return { query, collect, requests, create, hook, summarize };
}

describe('live OpenAI auto-compaction budget', () => {
  // OAuth threshold = 828400 × 0.96 − 128000 = 667264. A smaller output
  // reservation leaves enough headroom for the ordinary 90% threshold.
  it.each([
    [667_262, undefined, false],
    [667_264, undefined, true],
    [668_000, 8_000, false],
    [668_000, 300_000, true],
  ] as const)('uses %i input and %s configured output', async (input, maxOutputTokens, expected) => {
    const { query, collect, requests } = setup(100, input, { maxOutputTokens });
    expect((await query.getContextUsage()).maxTokens).toBe(828_400);
    expect(await collect()).toContainEqual(expect.objectContaining({ type: 'turn.completed' }));
    expect(requests).toEqual(expected ? ['turn', 'summary'] : ['turn']);
  });

  it('recomputes after setModel instead of retaining the initial threshold', async () => {
    const { query, collect, requests } = setup(100, 790_000);
    await query.setModel('gpt-5.5'); // 1M, threshold 832k
    await collect();
    expect(requests).toEqual(['turn']);
  });

  it('uses the current API-key budget after an auth change', async () => {
    const { query, collect, requests } = setup(100, 140_000);
    query.rebuildClient({ apiKey: 'test', source: 'config' });
    expect((await query.getContextUsage()).maxTokens).toBe(272_000);
    await collect();
    expect(requests).toEqual(['turn', 'summary']);
  });

  it('does not move ordinary threshold compaction ahead of a safe request', async () => {
    const { collect, requests } = setup(700_400);
    await collect();
    expect(requests).toEqual(['turn']);
  });
});

describe('existing context overflow', () => {
  it('compacts history once before appending the input, even if fresh usage is high', async () => {
    const { query, collect, requests, hook, create, summarize } = setup(700_401, 680_000);
    const afterCompact = vi.spyOn(query.journal, 'afterCompact');
    let atSummary = '';
    summarize.mockImplementationOnce(async () => {
      atSummary = JSON.stringify(query.priorTurns);
      return 'SUMMARY';
    });
    const events = await collect();
    expect(events.at(-1)?.type).toBe('turn.completed');
    expect(hook).toHaveBeenCalledExactlyOnceWith(
      { event: 'PreCompact', sessionId: 'session', trigger: 'auto' }, expect.any(AbortSignal),
    );
    expect(requests).toEqual(['summary', 'turn']);
    expect(atSummary).not.toContain('PENDING');
    expect(JSON.stringify(create.mock.calls[1]?.[0])).toMatch(/SUMMARY.*PENDING/);
    expect(afterCompact).toHaveBeenCalledOnce();
    expect(query.lastUsage?.contextWindowTokens).toBe(680_001);
  });

  it('uses the OAuth window for adaptive keep-window shrinkage too', async () => {
    vi.stubEnv('AFK_COMPACT_SHRINK_FRACTION', '0.9');
    const { collect, requests, hook } = setup(); // 701k/828.4k < .9; API window would shrink
    const events = await collect();
    expect(hook).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
    expect(events.at(-1)?.type).toBe('error');
  });

  it.each(['disabled', 'invalid', 'blocked', 'failed', 'too short'])('retains the guard when %s', async (mode) => {
    const { query, collect, hook, summarize, requests } = setup(701_000, 100, {
      autoCompact: mode === 'invalid' ? { threshold: 1 } : mode !== 'disabled',
    });
    if (mode === 'blocked') hook.mockRejectedValueOnce(new HookBlockedError('blocked', 'PreCompact'));
    if (mode === 'failed') summarize.mockRejectedValueOnce(new Error('cannot summarize'));
    if (mode === 'too short') query.priorTurns.splice(0, 2);
    const before = structuredClone(query.priorTurns);
    const events = await collect();
    expect(events.at(-1)).toMatchObject({ type: 'error', error: expect.objectContaining({ message: expect.stringMatching(/Context-window overflow/) }) });
    expect(requests).toEqual(mode === 'failed' ? ['summary'] : []);
    expect(hook).toHaveBeenCalledTimes(['disabled', 'invalid'].includes(mode) ? 0 : 1);
    expect(query.priorTurns).toEqual(before);
    expect(query.lastUsage?.inputTokens).toBe(701_000);
  });

  it.each(['pending', 'hook', 'summarize', 'close'])('does not send cancelled input (%s)', async (phase) => {
    const { query, collect, hook, requests, summarize } = setup();
    const before = structuredClone(query.priorTurns);
    if (phase === 'pending') await query.interrupt();
    if (phase === 'hook' || phase === 'close') hook.mockImplementationOnce(async (_, signal) => {
      if (phase === 'close') query.close();
      else await query.interrupt();
      signal?.throwIfAborted();
      return {};
    });
    if (phase === 'summarize') summarize.mockImplementationOnce(async () => {
      await query.interrupt();
      return 'CANCELLED';
    });
    const events = await collect();
    expect(requests).toEqual(phase === 'summarize' ? ['summary'] : []);
    expect(query.priorTurns).toEqual(before);
    expect(query.lastUsage?.inputTokens).toBe(701_000);
    if (phase !== 'close') expect(events.at(-1)?.type).toBe('turn.completed');
  });
});
