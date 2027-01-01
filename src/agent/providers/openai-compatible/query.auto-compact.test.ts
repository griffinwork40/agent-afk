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

/** A `responseTokens` list drives one user turn per entry. */
function setup(seed = 701_000, responseTokens: number | number[] = 100, config: Partial<AgentConfig> = {}) {
  const history: JournalMessage[] = ['first', 'second'].flatMap((text): JournalMessage[] => [
    { role: 'user', content: [{ type: 'text', text }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
  ]);
  const hookRegistry = createHookRegistry();
  const hook = vi.spyOn(hookRegistry, 'dispatch');
  const summarize = vi.fn(async () => 'SUMMARY');
  const requests: string[] = [];
  const turnTokens = [responseTokens].flat();
  const prompts = turnTokens.map(() => ({ content: 'PENDING' }));
  const create = vi.fn(async (args: Record<string, unknown>) => {
    const isSummary = args['instructions'] === COMPACT_SYSTEM_PROMPT;
    requests.push(isSummary ? 'summary' : 'turn');
    const text = isSummary ? await summarize() : 'answer';
    const inputTokens = isSummary ? 100 : turnTokens.shift() ?? 100;
    return (async function* () {
      yield { type: 'response.output_text.delta', delta: text };
      yield { type: 'response.completed', response: {
        usage: { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1 },
      } };
    })();
  });
  __setOpenAIClientFactory(() => ({ responses: { create } }) as unknown as OpenAI);
  const model = 'gpt-6.3-astra';
  const query = new OpenAICompatibleQuery({
    auth: { apiKey: 'test', source: 'chatgpt-oauth' }, model, synthesizedSessionId: 'session',
    promptStream: (async function* () { yield* prompts; })(),
    config: {
      model, autoCompact: true, hookRegistry, resumeMessages: history,
      resumeHistory: [{ user: 'second', assistant: 'reply', inputTokens: seed }], ...config,
    } as AgentConfig,
  });
  const collect = async (onEvent?: (event: ProviderEvent) => Promise<void> | void) => {
    const events: ProviderEvent[] = [];
    for await (const event of query) {
      events.push(event);
      await onEvent?.(event);
    }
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

  // #5799 item 1: aborted recovery must carry contextWindowTokens so the REPL
  // footer records the real occupancy rather than a false {0,0,0} turn.
  it('aborted recovery carries contextWindowTokens on the synthetic turn.completed', async () => {
    // Use a large responseTokens value so the first real turn populates
    // lastUsage.contextWindowTokens before the overflow is detected.
    const { query, collect, hook } = setup(701_000, 680_000);
    // Abort during the hook so recovery is aborted and the synthetic
    // turn.completed path is exercised.
    let capturedCtxTokens: number | undefined;
    hook.mockImplementationOnce(async (_, signal) => {
      // Capture what lastUsage.contextWindowTokens is at abort time.
      capturedCtxTokens = query.lastUsage?.contextWindowTokens;
      await query.interrupt();
      signal?.throwIfAborted();
      return {};
    });
    const events = await collect();
    const done = events.find((e): e is Extract<ProviderEvent, { type: 'turn.completed' }> =>
      e.type === 'turn.completed');
    expect(done).toBeDefined();
    // The synthetic event's contextWindowTokens must match what lastUsage had
    // at abort time (not a false zero / undefined).
    expect(done?.usage.contextWindowTokens).toBe(capturedCtxTokens);
  });

  // Demonstrate that the seed-only path (no real turn yet) carries undefined
  // contextWindowTokens — which is preferable to a false 0.
  it('aborted recovery with seed-only lastUsage emits contextWindowTokens matching lastUsage', async () => {
    const { query, collect, hook } = setup(701_000, 100);
    hook.mockImplementationOnce(async (_, signal) => {
      await query.interrupt();
      signal?.throwIfAborted();
      return {};
    });
    const events = await collect();
    const done = events.find((e): e is Extract<ProviderEvent, { type: 'turn.completed' }> =>
      e.type === 'turn.completed');
    expect(done).toBeDefined();
    // The synthetic usage.contextWindowTokens must equal what lastUsage held —
    // for a seed-only resume that is undefined, not a false 0.
    expect(done?.usage.contextWindowTokens).toBe(query.lastUsage?.contextWindowTokens);
  });
});

describe('getContextUsage — isAutoCompactEnabled reflects per-model safe cap (#5799 item 3)', () => {
  // Setup a session at a usage level BELOW the hook/overflow threshold so
  // getContextUsage can be called without triggering a compaction.
  function setupCapTest(config: Partial<AgentConfig> = {}) {
    const history: JournalMessage[] = ['a', 'b'].flatMap((text): JournalMessage[] => [
      { role: 'user', content: [{ type: 'text', text }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    ]);
    __setOpenAIClientFactory(() => ({ responses: { create: vi.fn() } }) as unknown as import('openai').default);
    const model = 'gpt-6.3-astra';
    const query = new OpenAICompatibleQuery({
      auth: { apiKey: 'test', source: 'config' }, model, synthesizedSessionId: 'sess',
      promptStream: (async function* () { /* no turns */ })(),
      config: { model, autoCompact: true, resumeMessages: history, ...config } as AgentConfig,
    });
    return query;
  }

  it('returns true when autoCompact is enabled for the model', async () => {
    const query = setupCapTest();
    const usage = await query.getContextUsage();
    expect(usage.isAutoCompactEnabled).toBe(true);
  });

  it('returns false when autoCompact is disabled', async () => {
    const query = setupCapTest({ autoCompact: false });
    const usage = await query.getContextUsage();
    expect(usage.isAutoCompactEnabled).toBe(false);
  });

  it('uses the OAuth subscription window when auth is chatgpt-oauth', async () => {
    __setOpenAIClientFactory(() => ({ responses: { create: vi.fn() } }) as unknown as import('openai').default);
    const model = 'gpt-6.3-astra';
    const history: JournalMessage[] = ['a'].flatMap((text): JournalMessage[] => [
      { role: 'user', content: [{ type: 'text', text }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    ]);
    const query = new OpenAICompatibleQuery({
      auth: { apiKey: 'test', source: 'chatgpt-oauth' }, model, synthesizedSessionId: 'sess',
      promptStream: (async function* () { /* no turns */ })(),
      config: { model, autoCompact: true, resumeMessages: history } as AgentConfig,
    });
    const usage = await query.getContextUsage();
    // chatgpt-oauth uses a wider window (828k) — the flag should still be true.
    expect(usage.isAutoCompactEnabled).toBe(true);
  });
});

const compactions = (events: ProviderEvent[]) =>
  events.flatMap((e) => (e.type === 'notice' && e.kind === 'compaction' ? [e] : []));
const phaseOf = (event: ProviderEvent) =>
  event.type === 'notice' ? event.compaction?.phase : undefined;

describe('compaction notices', () => {
  beforeEach(() => {
    vi.stubEnv('AFK_MICROCOMPACT_TOOL_RESULT_BYTES', undefined);
    vi.stubEnv('AFK_MICROCOMPACT_KEEP_LAST', undefined);
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
  });
  afterEach(() => { vi.useRealTimers(); });

  type Fixture = ReturnType<typeof setup>;
  /** Make the summary take 6s on the mocked clock, then settle as `settle` does. */
  const slowly = (settle: () => string | Promise<string>) => async () => {
    vi.setSystemTime(Date.now() + 6_000);
    return settle();
  };
  const tooShort = () => {
    vi.stubEnv('AFK_COMPACT_KEEP_LAST_TURNS', '9');
    vi.stubEnv('AFK_COMPACT_SHRINK_FRACTION', '0.99');
  };
  const addToolResults = ({ query }: Fixture) => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    query.priorTurns.push(
      { role: 'assistant', content: null, tool_calls: ids.map((id) => ({
        id, type: 'function', function: { name: 'read_file', arguments: '{}' },
      })) },
      ...ids.map((id) => ({ role: 'tool' as const, tool_call_id: id, content: 'x'.repeat(5_000) })),
      { role: 'assistant', content: 'read them' },
    );
  };

  const cases: Array<[string, (f: Fixture) => void, Record<string, unknown>]> = [
    ['summary', (f) => { f.summarize.mockImplementationOnce(slowly(() => 'SUMMARY')); },
      { outcome: 'summarized', elapsedMs: 6_000 }],
    ['tool results only', (f) => { tooShort(); addToolResults(f); },
      { outcome: 'tool-results-cleared', toolResultsCleared: 2, bytesReclaimed: expect.any(Number), elapsedMs: 0 }],
    ['benign no-op', tooShort, { outcome: 'unchanged', reason: 'history-too-short', elapsedMs: 0 }],
    ['abort', (f) => {
      f.summarize.mockImplementationOnce(slowly(async () => { await f.query.interrupt(); return 'CANCELLED'; }));
    }, { outcome: 'cancelled', reason: 'aborted', elapsedMs: 6_000 }],
    ['failure', (f) => {
      f.summarize.mockImplementationOnce(slowly(() => { throw new Error('cannot summarize'); }));
    }, { outcome: 'failed', reason: expect.stringContaining('cannot summarize'), elapsedMs: 6_000 }],
    // The clear must not hide that the summary failed (#6214).
    ['failure with clearable tool results', (f) => {
      addToolResults(f);
      f.summarize.mockImplementationOnce(slowly(() => { throw new Error('cannot summarize'); }));
    }, {
      outcome: 'tool-results-cleared', toolResultsCleared: 2, bytesReclaimed: expect.any(Number),
      summaryFailed: true, reason: expect.stringContaining('cannot summarize'), elapsedMs: 6_000,
    }],
    ['throw', (f) => {
      vi.spyOn(f.query.journal, 'afterCompact').mockImplementationOnce(() => { throw new Error('journal broke'); });
    }, { outcome: 'failed', reason: 'journal broke', elapsedMs: 0 }],
  ];
  // What the stream does after the notices is the unchanged return-value handling.
  // Clearing two 5 KB results is just enough to fit the turn (#962 guard).
  const terminalAfterPreTurn: Record<string, string> = {
    summary: 'turn.completed', 'tool results only': 'turn.completed', 'benign no-op': 'error',
    abort: 'turn.completed', failure: 'error', 'failure with clearable tool results': 'turn.completed', throw: 'error',
  };

  it.each(cases)('announces pre-turn overflow recovery before the turn (%s)', async (name, arrange, ended) => {
    const f = setup();
    arrange(f);
    const events = await f.collect();
    expect(compactions(events).map((e) => e.compaction)).toEqual([
      { phase: 'started', trigger: 'token_threshold', startedAt: 1_000_000 },
      expect.objectContaining({ phase: 'ended', trigger: 'token_threshold', ...ended }),
    ]);
    expect(compactions(events).every((e) => e.sessionId === 'session')).toBe(true);
    expect(events.slice(0, 3).map((e) => e.type)).toEqual(['session.init', 'notice', 'notice']);
    expect(events.at(-1)?.type).toBe(terminalAfterPreTurn[name]);
    const sent = ['summary', 'tool results only', 'failure with clearable tool results'].includes(name);
    expect(f.requests.includes('turn')).toBe(sent);
    expect(f.query.lastUsage?.inputTokens).toBe(sent ? 100 : 701_000);
  });

  it.each(cases)('announces the pass after a turn (%s)', async (name, arrange, ended) => {
    const f = setup(100, 680_000);
    arrange(f);
    const events = await f.collect();
    const types = events.map((e) => e.type);
    expect(compactions(events).map((e) => e.compaction)).toEqual([
      expect.objectContaining({ phase: 'started' }),
      expect.objectContaining({ phase: 'ended', trigger: 'token_threshold', ...ended }),
    ]);
    expect(types.indexOf('notice')).toBeGreaterThan(types.indexOf('turn.completed'));
    expect(types.at(-1)).toBe(name === 'throw' ? 'error' : 'notice');
    if (name === 'summary') expect(f.query.lastUsage).toBeNull();
    else expect(f.query.lastUsage?.inputTokens).toBe(680_000);
  });

  it.each([
    ['below the threshold', () => setup(100, 600_000)],
    ['disabled', () => setup(701_000, 100, { autoCompact: false })],
    ['blocked by the hook', () => {
      const f = setup();
      f.hook.mockRejectedValueOnce(new HookBlockedError('blocked', 'PreCompact'));
      return f;
    }],
  ])('emits nothing when %s', async (_name, make) => {
    expect(compactions(await make().collect())).toEqual([]);
  });

  it('emits nothing for a turn in cooldown', async () => {
    const { collect, requests, summarize } = setup(100, [100_000, 500_000, 500_000], { autoCompact: { threshold: 0.5 } });
    summarize.mockRejectedValue(new Error('cannot summarize'));
    const events = await collect();
    expect(requests).toEqual(['turn', 'turn', 'summary', 'turn']);
    expect(compactions(events)).toHaveLength(2);
  });

  it.each(['started', 'ended'])('an interrupt while the consumer holds the %s notice cancels the pending input', async (phase) => {
    const { query, collect, requests } = setup();
    const events = await collect(async (event) => {
      if (phaseOf(event) === phase) await query.interrupt();
    });
    expect(compactions(events)).toHaveLength(2);
    expect(compactions(events)[1]?.compaction).toMatchObject({ outcome: phase === 'started' ? 'cancelled' : 'summarized' });
    expect(events.at(-1)?.type).toBe('turn.completed');
    expect(requests).toEqual(phase === 'started' ? [] : ['summary']);
    expect(JSON.stringify(query.priorTurns)).not.toContain('PENDING');
  });
});
