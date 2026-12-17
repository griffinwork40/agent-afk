import { afterEach, describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import { TraceEventSchema } from '../../trace/events.js';
import { InMemoryTraceWriter } from '../../trace/writer.js';
import { createHookRegistry } from '../../hooks.js';
import { SessionToolDispatcher } from '../../tools/dispatcher.js';
import { assembleChildConfig } from '../../subagent/fork-child-config.js';
import type { AgentConfig } from '../../types.js';
import { runTurn } from '../anthropic-direct/loop.js';
import { makeTracingFetch } from '../anthropic-direct/tracing-fetch.js';
import type { RunTurnInput } from '../anthropic-direct/types.js';
import { collect, ctx, fromArray, makeClient, makeDispatcher, makeTextStream, makeToolUseStream } from '../anthropic-direct/loop.test-helpers.js';
import { __setOpenAIClientFactory, __setRetryBaseDelay, buildQueryFromConfig } from '../openai-compatible/query.js';

function phases(writer: InMemoryTraceWriter) {
  return writer.events.flatMap(row => {
    if (row.kind !== 'session_phase' || !row.payload.phase.startsWith('model_')) return [];
    const event = TraceEventSchema.parse(JSON.parse(JSON.stringify(row)));
    if (event.kind !== 'session_phase') throw new Error('unexpected event');
    return [{ ...event.payload, metadata: event.payload.metadata! }];
  });
}

function input(writer: InMemoryTraceWriter): RunTurnInput {
  return {
    client: makeClient(() => fromArray(makeTextStream('secret reply'))),
    messages: [{ role: 'user', content: 'secret prompt' }], system: null, tools: [],
    toolDispatcher: makeDispatcher(async () => ({ content: 'unused', isError: false })),
    model: 'claude-test', maxTokens: 100, headers: { authorization: 'secret key' },
    signal: new AbortController().signal, ctx, traceWriter: writer, effort: 'high',
  };
}

function child(id: string, writer: InMemoryTraceWriter): AgentConfig {
  return assembleChildConfig({
    id, options: { parent: { sessionId: ctx.sessionId }, config: { model: 'o3' }, agentType: 'general-purpose' },
    resume: undefined, registry: undefined, effectiveChildModel: 'o3', effectiveTimeoutMs: 0,
    inheritedReadRoots: undefined, composedWriteRoots: undefined, childController: new AbortController(),
    parentCwd: undefined, parentApiKey: undefined, parentBaseUrl: undefined, parentProvider: undefined,
    parentTraceWriter: writer, parentSurface: undefined, parentCanUseTool: undefined, parentRootSessionId: undefined,
  });
}

afterEach(() => {
  __setOpenAIClientFactory(null);
  __setRetryBaseDelay(null);
  vi.restoreAllMocks();
});

describe('stream request attribution through the real loops and witness schema', () => {
  it('captures a spawning turn across dispatch, child config and Responses, not cumulative tool-loop usage', async () => {
    const writer = new InMemoryTraceWriter();
    __setOpenAIClientFactory(() => ({ responses: { create: async () => fromArray([
      { type: 'response.output_text.delta', delta: 'secret response' },
      { type: 'response.completed', response: { usage: { input_tokens: 61, output_tokens: 2,
        input_tokens_details: { cached_tokens: 33, cache_write_tokens: 7, account: 'secret user' } } } },
    ]) } }) as unknown as OpenAI);
    const parent = input(writer);
    const schemas = [{ name: 'spawn', input_schema: { type: 'object' as const } }];
    parent.tools = schemas;
    parent.toolDispatcher = new SessionToolDispatcher({
      schemas, hookRegistry: createHookRegistry(), handlers: new Map([['spawn', async () => {
        const config = { ...child('worker-a', writer), apiKey: 'sk-test', effort: 'low' as const };
        const query = buildQueryFromConfig(config, fromArray([{ content: 'secret child' }]), { useResponsesApi: true });
        for await (const event of query) if (event.type === 'error') throw event.error;
        return { content: 'done' };
      }]]),
    });
    let first = true;
    parent.client = makeClient(() => {
      const events = first ? makeToolUseStream('tool-1', 'spawn', '{}') : makeTextStream('secret final');
      first = false;
      return fromArray(events);
    });
    await collect(runTurn(parent));
    const rows = phases(writer);
    expect(rows.map(r => r.phase)).toEqual(Array(3).fill(['model_request_start', 'model_ttfb', 'model_request_done']).flat());
    const done = rows.filter(r => r.phase === 'model_request_done');
    expect(new Set(done.map(r => r.metadata['requestId'])).size).toBe(3);
    for (const r of done) {
      const matching = rows.filter(e => e.metadata['requestId'] === r.metadata['requestId']);
      expect(matching).toHaveLength(3);
      expect(matching[1]!.durationMs).toBe(r.metadata['ttfbMs']);
      expect(r.durationMs).toBe(Number(r.metadata['ttfbMs']) + Number(r.metadata['generationMs']));
    }
    const [a, b, c] = done.map(r => r.metadata);
    expect(a).toMatchObject({ turn: 1, requestIndex: 1, effort: 'high', firstEvent: 'tool.use.start', outputTokens: 9 });
    expect(a).not.toHaveProperty('subagentId');
    expect(b).toMatchObject({ provider: 'openai-compatible', subagentId: 'worker-a', parentTurnId: a!['turnId'],
      effort: 'low', inputTokens: 61, outputTokens: 2, cacheReadTokens: 33, cacheWriteTokens: 7 });
    expect(b!['turnId']).not.toBe(a!['turnId']);
    expect(c).toMatchObject({ turnId: a!['turnId'], requestIndex: 2, inputTokens: 10, outputTokens: 5 });
    expect(c).not.toHaveProperty('retryOf');
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('isolates interleaved siblings using the same sink, session and fetch gate', async () => {
    const writer = new InMemoryTraceWriter();
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let release!: () => void;
    let arrived!: () => void;
    const parked = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { arrived = resolve; });
    let permits = 0;
    const fetcher = makeTracingFetch(writer, async () => new Response(''), undefined, undefined, undefined, {
      freeze() {}, async acquirePermit() {
        if (++permits === 1) { arrived(); await parked; }
        else now += 4;
      },
    });
    const worker = (subagentId: string, n: number) => collect(runTurn({
      ...input(writer), subagentId, model: `claude-${subagentId}`,
      client: { messages: { async create() {
        await fetcher('https://secret.invalid');
        const stream = makeTextStream('secret output');
        for (const e of stream) if (e.type === 'message_start') {
          Object.assign(e.message.usage, { input_tokens: n, cache_creation_input_tokens: 2, cache_read_input_tokens: n + 1, account: 'secret' });
        }
        return fromArray(stream);
      } } },
    }));
    const a = worker('a', 11);
    await entered;
    await worker('b', 22);
    now += 20;
    release();
    await a;
    const rows = phases(writer);
    expect(rows.map(e => e.metadata['subagentId'])).toEqual(['a', 'b', 'b', 'b', 'a', 'a']);
    for (const [id, n, wait] of [['a', 11, 24], ['b', 22, 4]] as const) {
      const own = rows.filter(e => e.metadata['subagentId'] === id);
      expect(new Set(own.map(e => e.metadata['requestId'])).size).toBe(1);
      expect(own[2]).toMatchObject({ resolvedModel: `claude-${id}`, metadata: { provider: 'anthropic-direct',
        admissionMs: wait, ttfbMs: wait, inputTokens: n, cacheReadTokens: n + 1, cacheWriteTokens: 2, status: 'completed' } });
    }
    expect(rows[0]!.metadata['requestId']).not.toBe(rows[1]!.metadata['requestId']);
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('traces Chat connection retries inside a stream attempt; a re-drive gets a fresh ID, not a new turn', async () => {
    __setRetryBaseDelay(0);
    const writer = new InMemoryTraceWriter();
    const fail = () => Object.assign(new Error('secret transport'), { status: 503 });
    let calls = 0;
    __setOpenAIClientFactory(() => ({ chat: { completions: { async create() {
      if (++calls === 1) throw fail();
      if (calls === 2) return (async function* () { yield { choices: [] }; throw fail(); })();
      return fromArray([
        { choices: [{ delta: { content: 'secret answer' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 8, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0, account: 'secret' } } },
      ]);
    } } } }) as unknown as OpenAI);
    const query = buildQueryFromConfig({ model: 'gpt-4o-mini', apiKey: 'sk-test', traceWriter: writer },
      fromArray([{ content: 'secret prompt' }, { content: 'second' }]), { useResponsesApi: false });
    for await (const event of query) if (event.type === 'error') throw event.error;
    const rows = phases(writer);
    const done = rows.filter(r => r.phase === 'model_request_done').map(r => r.metadata);
    expect(done).toHaveLength(3);
    expect(done[0]).toMatchObject({ turn: 1, status: 'retry', connectionRetries: 1, connectionBackoffMs: expect.any(Number) });
    expect(done[0]).not.toHaveProperty('firstEvent');
    expect(done[0]).not.toHaveProperty('outputTokens');
    expect(done[1]).toMatchObject({ turn: 1, requestIndex: 2, turnId: done[0]!['turnId'], retryOf: done[0]!['requestId'],
      inputTokens: 8, cacheReadTokens: 0, outputTokens: 3, firstEvent: 'delta.text', status: 'completed' });
    expect(done[1]).not.toHaveProperty('cacheWriteTokens');
    expect(done[2]).toMatchObject({ turn: 2, requestIndex: 1 });
    expect(done[2]!['turnId']).not.toBe(done[1]!['turnId']);
    expect(done[2]).not.toHaveProperty('retryOf');
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('separates partial Anthropic usage, generation and retry waiting from the successful replay', async () => {
    vi.useFakeTimers();
    try {
      const writer = new InMemoryTraceWriter();
      let attempt = 0;
      const run = input(writer);
      run.client = makeClient(async function* () {
        if (++attempt === 1) {
          for (const event of makeTextStream('secret partial').slice(0, 3)) {
            if (event.type === 'message_start') Object.assign(event.message.usage, { output_tokens: 1 });
            yield event;
          }
          await new Promise(resolve => setTimeout(resolve, 23));
          return; // truncated after content
        }
        yield* makeTextStream('secret replay');
      });
      const result = collect(runTurn(run));
      await vi.advanceTimersByTimeAsync(2000);
      expect((await result).at(-1)?.type).toBe('turn.completed');
      const done = phases(writer).filter(r => r.phase === 'model_request_done');
      expect(done).toHaveLength(2);
      expect(done[0]!.metadata).toMatchObject({ status: 'retry', retryReason: 'stream-incomplete', outputTokens: 1, generationMs: 23 });
      expect(done[1]!.metadata).toMatchObject({ status: 'completed', outputTokens: 5,
        retryOf: done[0]!.metadata['requestId'], retryGapMs: 1000 });
    } finally { vi.useRealTimers(); }
  });

  it('closes on generator return after a translated delta without fabricating completion', async () => {
    const writer = new InMemoryTraceWriter();
    for await (const event of runTurn(input(writer))) if (event.type === 'delta.text') break;
    expect(phases(writer).map(e => e.metadata['status'])).toEqual([undefined, undefined, 'aborted']);
  });
});
