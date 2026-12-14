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
import type { ProviderEvent, ProviderUserTurn } from '../../provider.js';
import type { AgentConfig } from '../../types/config-types.js';
import { buildBeforeTurnEnd } from '../../session/agent-session.stop-hook-wiring.js';
import { PersistentModeState } from '../../persistent/state.js';
import { PERSISTENT_NUDGE_MARKER } from '../../persistent/continuation.js';

function seam(config: AgentConfig) {
  return buildBeforeTurnEnd({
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

describe('anthropic-direct loop', () => {
  async function run(on: boolean, pending = false) {
    const { config, state } = persistentConfig(on, pending);
    const streams = [makeTextStream('first'), makeToolUseStream('t1', 'persistent_done', '{"status":"complete","summary":"x"}'), makeTextStream('final')];
    let i = 0;
    const client = makeClient(() => fromArray(streams[i++]!));
    const dispatcher = makeDispatcher(async () => { state.markDone('complete', 'x'); return { content: 'ok' }; });
    const messages: MessageParam[] = [{ role: 'user', content: 'go' }];
    await collect(runTurn({
      client, messages, system: null, tools: null, toolDispatcher: dispatcher, model: 'claude-test',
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

  const stop = (text: string): OpenAIChunk[] => [
    { choices: [{ delta: { content: text } }] } as OpenAIChunk,
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } as OpenAIChunk,
  ];
  async function run(on: boolean, onFirstEnd?: (s: PersistentModeState) => void) {
    const { config, state } = persistentConfig(on);
    script = [stop('first'), stop('final'), stop('extra')];
    async function* input(): AsyncIterable<ProviderUserTurn> { yield { content: 'go' }; }
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' }, model: 'gpt-4o-mini', synthesizedSessionId: 'sid',
      promptStream: input(), config: { model: 'gpt-4o-mini', apiKey: 'sk' } as AgentConfig,
    });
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
