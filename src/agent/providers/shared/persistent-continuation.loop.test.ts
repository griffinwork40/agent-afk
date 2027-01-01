/**
 * Persistent-mode continuation through the REAL provider loops with mocked
 * streams: the seam is the session-layer `buildBeforeTurnEnd`, so this covers
 * seam → decision → provider re-entry on both providers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type OpenAI from 'openai';
import type { MessageParam } from '@anthropic-ai/sdk/resources';
import { runTurn } from '../anthropic-direct/loop.js';
import { makeClient, makeDispatcher, makeTextStream, makeToolUseStream, fromArray, collect, ctx } from '../anthropic-direct/loop.test-helpers.js';
import { __setOpenAIClientFactory, OpenAICompatibleQuery, type OpenAIClientFactory } from '../openai-compatible/query.js';
import type { OpenAIChunk } from '../openai-compatible/translate.js';
import type { ResponsesStreamEvent } from '../openai-compatible/responses-translate.js';
import type { ProviderEvent, ProviderUserTurn } from '../../provider.js';
import type { AgentConfig } from '../../types/config-types.js';
import { buildBeforeTurnEnd } from '../../session/agent-session.stop-hook-wiring.js';
import { PersistentModeState } from '../../persistent/state.js';
import { PERSISTENT_NUDGE_MARKER } from '../../persistent/continuation.js';
import { createPersistentHandlers } from '../../persistent/tools.js';

function seam(config: AgentConfig, context = () => 0) {
  return buildBeforeTurnEnd({
    getContextPercent: async () => context(),
    getConfig: () => config,
    getSessionId: () => 's',
    getSignal: () => new AbortController().signal,
    getConversationHistory: () => [],
    getActiveTurnToolEvents: () => [],
    getStopWiring: () => undefined,
  });
}
function persistentConfig(on: boolean, pending = false): { config: AgentConfig; state: PersistentModeState } {
  const state = new PersistentModeState(true);
  if (on) state.enable(3_600_000);
  state.beginTurn();
  const config = { model: 'm', persistentMode: state, planExitControls: { hasPendingUserMessage: () => pending } } as unknown as AgentConfig;
  return { config, state };
}
const isNudge = (c: unknown): boolean => typeof c === 'string' && c.startsWith(PERSISTENT_NUDGE_MARKER);

const limits = ['deadline', 'budget', 'context_pressure', 'cost_unavailable'] as const;
function limitedTurn(limit: typeof limits[number], cap: string) {
  const { config, state } = persistentConfig(true);
  const notice = vi.fn();
  state.setMessageSink(notice);
  if (limit === 'budget') vi.stubEnv('AFK_PERSISTENT_MAX_USD', cap);
  // The nudge allowance is independent of tool rounds.
  vi.stubEnv('AFK_PERSISTENT_MAX_CONTINUATIONS', '0');
  let context = 0;
  const execute = vi.fn(async () => {
    if (limit === 'deadline') vi.spyOn(Date, 'now').mockReturnValue(state.turn()!.deadlineMs);
    if (limit === 'context_pressure') context = 85;
    return { content: 'ok' };
  });
  return { config, state, notice, execute, beforeTurnEnd: seam(config, () => context) };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('anthropic-direct loop', () => {
  it.each(limits)('enforces %s between tool rounds without orphaning calls', async (limit) => {
    const { state, notice, execute, beforeTurnEnd } = limitedTurn(limit, '0.00025');
    const messages: MessageParam[] = [{ role: 'user', content: 'go' }];
    let calls = 0;
    const client = makeClient(() => fromArray(++calls <= 2 ? makeToolUseStream(`t${calls}`, 'probe', '{}') : makeTextStream('extra')));
    const events = await collect(runTurn({
      client, messages, system: null, tools: null, toolDispatcher: makeDispatcher(execute),
      model: limit === 'cost_unavailable' ? 'unpriced' : 'claude-sonnet-4-6',
      maxTokens: 1024, headers: {}, signal: new AbortController().signal, ctx, beforeTurnEnd,
    }));
    expect(calls).toBe(limit === 'budget' ? 2 : 1);
    expect(events.filter(e => e.type === 'turn.completed')).toHaveLength(1);
    expect(state.lastOutcome()).toBe(limit);
    expect(notice).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledTimes(limit === 'cost_unavailable' ? 0 : 1);
    const history = JSON.stringify(messages);
    expect(history).not.toContain('t2');
    if (limit !== 'cost_unavailable') expect(history).toContain('"tool_use_id":"t1"');
    else expect(history).not.toContain('tool_use');
  });
  async function run(on: boolean, pending = false) {
    const { config, state } = persistentConfig(on, pending);
    const streams = [makeTextStream('first'), makeToolUseStream('t1', 'persistent_done', '{"status":"complete","summary":"x"}'), makeTextStream('final')];
    let i = 0;
    const client = makeClient(() => fromArray(streams[i++]!));
    const dispatcher = makeDispatcher(async () => { state.markDone('complete', 'x'); return { content: 'ok' }; });
    const messages: MessageParam[] = [{ role: 'user', content: 'go' }];
    await collect(runTurn({
      client, messages, system: null, tools: null, toolDispatcher: dispatcher, model: 'claude-sonnet-4-6',
      maxTokens: 1024, headers: {}, signal: new AbortController().signal, ctx, beforeTurnEnd: seam(config),
    }));
    return { calls: i, nudges: messages.filter((m) => m.role === 'user' && isNudge(m.content)).length, state };
  }
  it('end_turn without persistent_done → exactly one nudge + second round; persistent_done ends it', async () => {
    const r = await run(true);
    expect(r.nudges).toBe(1);
    expect(r.calls).toBe(3);
    expect(r.state.turn()?.continuations).toBe(1);
  });
  it('mode off: no nudge, one round', async () => {
    const r = await run(false);
    expect(r).toMatchObject({ nudges: 0, calls: 1 });
  });
  it('a queued user message suppresses the nudge', async () => {
    const r = await run(true, true);
    expect(r).toMatchObject({ nudges: 0, calls: 1 });
  });
});

describe('anthropic-direct loop — production persistent_done tool path (#5771)', () => {
  // Gap (b): the existing `run()` helper above passes a stub dispatcher that
  // calls `state.markDone()` directly, bypassing the production handler.
  // This case routes the `persistent_done` call through `createPersistentHandlers`
  // so the actual tool handler (tools.ts:97-103) is exercised end-to-end.
  //
  // Turn flow:
  //   Round 1: text stream ('working') → seam fires, done=undefined → nudge injected
  //   Round 2: persistent_done tool_use → production handler marks done='complete'
  //   Round 3: final text stream ('summary') → seam fires, done='complete' → no nudge, loop ends
  it('persistent_done via production handler ends the turn after one nudge cycle', async () => {
    const { config, state } = persistentConfig(true);

    // Build a real handler map from the production factory.
    const handlers = createPersistentHandlers(state);
    const persistentDoneHandler = handlers.get('persistent_done')!;

    // Three streams: text → persistent_done tool_use → final text
    const streams = [
      makeTextStream('working'),
      makeToolUseStream('td1', 'persistent_done', '{"status":"complete","summary":"all done"}'),
      makeTextStream('summary'),
    ];
    let i = 0;
    const client = makeClient(() => fromArray(streams[i++]!));

    // The dispatcher routes persistent_done calls through the real handler.
    const dispatcher = makeDispatcher(async (call) => {
      if (call.name === 'persistent_done') {
        return persistentDoneHandler(call.input, new AbortController().signal);
      }
      return { content: 'ok' };
    });

    const messages: MessageParam[] = [{ role: 'user', content: 'go' }];
    const events = await collect(runTurn({
      client, messages, system: null, tools: null, toolDispatcher: dispatcher,
      model: 'claude-sonnet-4-6', maxTokens: 1024, headers: {},
      signal: new AbortController().signal, ctx, beforeTurnEnd: seam(config),
    }));

    // Three model requests: text, persistent_done tool_use, final text.
    expect(i).toBe(3);
    // The production handler set done='complete' on the state.
    expect(state.turn()?.done?.status).toBe('complete');
    // Exactly one nudge: round 1 ended without done, so the seam injected a
    // continuation; round 3 ended with done set, so no second nudge appeared.
    const nudges = messages.filter((m) => m.role === 'user' && isNudge(m.content)).length;
    expect(nudges).toBe(1);
    // The turn completed with exactly one terminal event.
    expect(events.filter(e => e.type === 'turn.completed')).toHaveLength(1);
    // continuations counter incremented exactly once (the nudge round).
    expect(state.turn()?.continuations).toBe(1);
  });
});

describe('openai-compatible query', () => {
  let script: OpenAIChunk[][] = [];
  let sent: unknown[][] = [];
  beforeEach(() => {
    vi.stubEnv('AFK_VITALS', '0');
    sent = [];
    const factory: OpenAIClientFactory = () => ({
      chat: { completions: { create: async (args: { messages: unknown[] }) => {
        sent.push(args.messages);
        const chunks = script[sent.length - 1];
        if (!chunks) throw new Error('no scripted turn');
        return (async function* () { for (const c of chunks) yield c; })();
      } } },
    }) as unknown as OpenAI;
    __setOpenAIClientFactory(factory);
  });
  afterEach(() => { __setOpenAIClientFactory(null); vi.unstubAllEnvs(); });

  const stop = (text: string, reason = 'stop'): OpenAIChunk[] => [
    { choices: [{ delta: { content: text } }] } as OpenAIChunk,
    { choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } as OpenAIChunk,
  ];
  const tool = (id: string): OpenAIChunk[] => [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'probe', arguments: '{}' } }] } }] } as OpenAIChunk,
    stop('', 'tool_calls')[1]!,
  ];
  async function* input(): AsyncIterable<ProviderUserTurn> { yield { content: 'go' }; }
  function query(config: AgentConfig, execute = async () => ({ content: 'ok' }), promptStream = input()) {
    return new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' }, model: 'gpt-4o-mini', synthesizedSessionId: 'sid',
      promptStream, config: { ...config, model: 'gpt-4o-mini', apiKey: 'sk' }, toolDispatcher: makeDispatcher(execute),
    });
  }
  it.each(limits)('enforces %s between tool rounds without orphaning calls', async (limit) => {
    const { state, config, notice, execute, beforeTurnEnd } = limitedTurn(limit, '0.000001');
    script = [tool('t1'), tool('t2'), stop('extra')];
    // Missing usage after a priced round must not inherit the earlier price.
    if (limit === 'cost_unavailable') delete script[1]![1]!.usage;
    const q = query(config, execute);
    q.setBeforeTurnEnd(beforeTurnEnd);
    const events: ProviderEvent[] = [];
    for await (const ev of q) events.push(ev);
    expect(sent).toHaveLength(limit === 'budget' || limit === 'cost_unavailable' ? 2 : 1);
    expect(events.filter(e => e.type === 'turn.completed')).toHaveLength(1);
    expect(state.lastOutcome()).toBe(limit);
    expect(notice).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(q.priorTurns).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 't1' }));
    expect(JSON.stringify(q.priorTurns)).not.toContain('"id":"t2"');
  });
  it('stops before dispatch on partial usage after a fully priced round', async () => {
    const { config, state } = persistentConfig(true);
    script = [tool('t1'), tool('t2'), stop('extra')];
    script[1]![1]!.usage = { prompt_tokens: 1, total_tokens: 2 };
    const execute = vi.fn(async () => ({ content: 'ok' }));
    const q = query(config, execute);
    q.setBeforeTurnEnd(seam(config));
    for await (const _ of q) { /* drain */ }
    expect(state.lastOutcome()).toBe('cost_unavailable');
    expect(sent).toHaveLength(2);
    expect(execute).toHaveBeenCalledOnce();
  });
  it('includes spend before a nudge in the next tool dispatch check', async () => {
    vi.stubEnv('AFK_PERSISTENT_MAX_USD', '0.000001');
    const { config, state } = persistentConfig(true);
    script = [stop('first'), tool('t1'), stop('extra')];
    const execute = vi.fn(async () => ({ content: 'ok' }));
    const q = query(config, execute);
    q.setBeforeTurnEnd(seam(config));
    for await (const _ of q) { /* drain */ }
    expect(state.turn()?.continuations).toBe(1);
    expect(state.lastOutcome()).toBe('budget');
    expect(sent).toHaveLength(2);
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(['failed', 'content_filter', 'incomplete', 'length'])('does not invoke the seam for %s', async reason => {
    const { config, state } = persistentConfig(true);
    script = [stop('partial', reason), stop('extra')];
    const q = query(config);
    const end = vi.fn(seam(config));
    q.setBeforeTurnEnd(end);
    const events: ProviderEvent[] = [];
    for await (const ev of q) events.push(ev);
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn.completed', usage: expect.objectContaining({ stopReason: reason }) }));
    expect(end).not.toHaveBeenCalled();
    expect(state.turn()?.continuations).toBe(0);
    expect(sent).toHaveLength(1);
  });
  it('interrupts a nudged segment without parking the abort on the next turn', async () => {
    const { config, state } = persistentConfig(true);
    async function* prompts() {
      yield { content: 'go' };
      state.disable();
      yield { content: 'next' };
    }
    script = [stop('first'), tool('t1'), stop('next answer')];
    const q = query(config, async () => { await q.interrupt(); return { content: 'interrupted' }; }, prompts());
    q.setBeforeTurnEnd(seam(config));
    const events: ProviderEvent[] = [];
    for await (const ev of q) events.push(ev);
    expect(events.filter(e => e.type === 'turn.completed')).toHaveLength(2);
    expect(sent[1]!.some(m => isNudge((m as { content: unknown }).content))).toBe(true);
    expect(sent[2]![sent[2]!.length - 1]).toMatchObject({ role: 'user', content: 'next' });
  });
  async function run(on: boolean, onFirstEnd?: (s: PersistentModeState) => void) {
    const { config, state } = persistentConfig(on);
    script = [stop('first'), stop('final'), stop('extra')];
    const q = query(config);
    const inner = seam(config);
    let ends = 0;
    q.setBeforeTurnEnd(async (c, t, info) => {
      const r = await inner(c, t, info);
      if (++ends === 1) onFirstEnd?.(state);
      return r;
    });
    const events: ProviderEvent[] = [];
    for await (const ev of q) events.push(ev);
    const nudges = sent.flat().filter((m) => isNudge((m as { content?: unknown }).content)).length;
    return { calls: sent.length, nudges, ends };
  }
  it('end_turn without persistent_done → one nudge + second round; persistent_done ends it', async () => {
    // persistent_done lands during the nudged segment (simulated after the first seam call).
    const r = await run(true, (s) => s.markDone('complete', 'x'));
    expect(r).toMatchObject({ calls: 2, nudges: 1, ends: 2 });
  });
  it('mode off: no nudge', async () => {
    const r = await run(false);
    expect(r).toMatchObject({ calls: 1, nudges: 0 });
  });
});

// ---------------------------------------------------------------------------
// #5770 — Responses API: refusal must not be treated as a natural end
// ---------------------------------------------------------------------------

describe('openai-compatible query — Responses API refusal (#5770)', () => {
  let responsesScript: ResponsesStreamEvent[][] = [];
  let responsesSent: unknown[][] = [];

  beforeEach(() => {
    vi.stubEnv('AFK_VITALS', '0');
    responsesScript = [];
    responsesSent = [];
    const factory: OpenAIClientFactory = () => ({
      responses: {
        create: async (args: unknown) => {
          responsesSent.push(args as unknown[]);
          const events = responsesScript[responsesSent.length - 1];
          if (!events) throw new Error('no scripted Responses turn');
          return (async function* () { for (const e of events) yield e; })();
        },
      },
    }) as unknown as OpenAI;
    __setOpenAIClientFactory(factory);
  });
  afterEach(() => { __setOpenAIClientFactory(null); vi.unstubAllEnvs(); });

  const responsesStop = (text: string): ResponsesStreamEvent[] => [
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const responsesRefusal = (text: string): ResponsesStreamEvent[] => [
    { type: 'response.refusal.delta', delta: text },
    { type: 'response.refusal.done', delta: text },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];

  it('Responses refusal does not invoke the seam (no nudge)', async () => {
    const { config, state } = persistentConfig(true);
    responsesScript = [responsesRefusal('I cannot help with that.'), responsesStop('extra')];
    async function* input(): AsyncIterable<ProviderUserTurn> { yield { content: 'go' }; }
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' as const },
      model: 'gpt-5',
      synthesizedSessionId: 'sid',
      promptStream: input(),
      config: { ...config, model: 'gpt-5', apiKey: 'sk' } as unknown as AgentConfig,
      useResponsesApi: true,
    });
    const end = vi.fn(seam(config));
    q.setBeforeTurnEnd(end);
    const events: ProviderEvent[] = [];
    for await (const ev of q) events.push(ev);
    // The seam must not be invoked — a refusal is not a natural turn end.
    expect(end).not.toHaveBeenCalled();
    // Only one Responses API request fired — no continuation.
    expect(responsesSent).toHaveLength(1);
    expect(state.turn()?.continuations).toBe(0);
    // The turn.completed event must carry stopReason 'refusal'.
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'turn.completed', usage: expect.objectContaining({ stopReason: 'refusal' }) }),
    );
  });

  it('Responses normal stop invokes the seam (seam is called, refusal is not)', async () => {
    const { config } = persistentConfig(true);
    responsesScript = [responsesStop('first')];
    async function* input(): AsyncIterable<ProviderUserTurn> { yield { content: 'go' }; }
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' as const },
      model: 'gpt-5',
      synthesizedSessionId: 'sid',
      promptStream: input(),
      config: { ...config, model: 'gpt-5', apiKey: 'sk' } as unknown as AgentConfig,
      useResponsesApi: true,
    });
    const end = vi.fn(seam(config));
    q.setBeforeTurnEnd(end);
    for await (const _ of q) { /* drain */ }
    // A normal 'stop' turn — the seam IS invoked (contrast with refusal above).
    expect(end).toHaveBeenCalledOnce();
    expect(responsesSent).toHaveLength(1);
  });
});
