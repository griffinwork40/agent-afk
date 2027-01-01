/**
 * An interrupt during an automatic compaction pass must cancel the send that
 * resumed the provider. The pass runs at the head of the NEXT send's stream,
 * with that message already pushed, so ignoring the interrupt runs a turn the
 * user was told had stopped. Drives both real providers (and the real session
 * turn tracking) over a stubbed SDK client.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHookRegistry } from '../../hooks.js';
import { HookBlockedError } from '../../../utils/errors.js';
import type { ModelProvider, ProviderEvent, ProviderQuery } from '../../provider.js';
import { QueryInputStream } from '../../session/input-iterable.js';
import { AgentSession } from '../../session/agent-session.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { OutputEvent } from '../../types.js';
import { AnthropicDirectProvider, __setAnthropicClientFactory } from '../anthropic-direct/index.js';
import { OpenAICompatibleProvider, __setOpenAIClientFactory } from '../openai-compatible/index.js';
import { COMPACT_SYSTEM_PROMPT } from './compaction.js';

type Kind = 'anthropic-direct' | 'openai-compatible';
const kinds: Kind[] = ['anthropic-direct', 'openai-compatible'];

beforeEach(() => {
  vi.stubEnv('AFK_COMPACT_MODEL', undefined);
  vi.stubEnv('AFK_COMPACT_KEEP_LAST_TURNS', '1');
});
afterEach(() => {
  __setAnthropicClientFactory(null);
  __setOpenAIClientFactory(null);
  vi.unstubAllEnvs();
});

/** Turn 1 sets the baseline, turn 2 crosses the threshold: message 3 triggers the pass. */
function backend(kind: Kind) {
  const requests: string[] = [];
  const bodies: string[] = [];
  const inputTokens = [1_000, 150_000];
  const summarize = vi.fn(async (_signal: AbortSignal | undefined) => 'SUMMARY');
  const answer = async (body: unknown, signal?: AbortSignal) => {
    const json = JSON.stringify(body);
    if (json.includes(JSON.stringify(COMPACT_SYSTEM_PROMPT).slice(1, -1))) {
      requests.push('summary');
      return { text: await summarize(signal), tokens: 100 };
    }
    requests.push('turn');
    bodies.push(json);
    return { text: `reply ${bodies.length}`, tokens: inputTokens.shift() ?? 2_000 };
  };
  const hookRegistry = createHookRegistry();
  const config = {
    apiKey: 'sk-ant-api03-test', autoCompact: { threshold: 0.1 }, maxOutputTokens: 8_000,
    enableFileCheckpointing: true, hookRegistry,
    model: kind === 'anthropic-direct' ? 'opus' : 'gpt-5.5',
  } as AgentConfig;
  let provider: ModelProvider;
  if (kind === 'anthropic-direct') {
    const create = async (body: unknown, opts?: { signal?: AbortSignal }) => {
      const { text, tokens } = await answer(body, opts?.signal);
      return (async function* () {
        yield { type: 'message_start', message: {
          id: 'm', type: 'message', role: 'assistant', content: [], model: 'claude-test', stop_reason: null,
          stop_sequence: null, usage: { input_tokens: tokens, output_tokens: 0 },
        } };
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [] } };
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
        yield { type: 'content_block_stop', index: 0 };
        yield { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } };
        yield { type: 'message_stop' };
      })();
    };
    __setAnthropicClientFactory(() => ({ messages: { create } }) as unknown as Anthropic);
    provider = new AnthropicDirectProvider();
  } else {
    const create = async (body: unknown, opts?: { signal?: AbortSignal }) => {
      const { text, tokens } = await answer(body, opts?.signal);
      // The summarizer call is not streamed.
      if ((body as { stream?: boolean }).stream !== true) return { choices: [{ message: { content: text } }] };
      return (async function* () {
        yield {
          choices: [{ delta: { content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: tokens, completion_tokens: 1, total_tokens: tokens + 1 },
        };
      })();
    };
    __setOpenAIClientFactory(() => ({ chat: { completions: { create } } }) as unknown as OpenAI);
    provider = new OpenAICompatibleProvider({ apiKey: 'sk-test' } as never);
  }
  return { provider, config, requests, bodies, summarize, hookRegistry };
}

/** Resolve like a request cancelled mid-flight: interrupt, then reject once the signal fires. */
function cancelledBy(interrupt: () => Promise<void>) {
  return async (signal: AbortSignal | undefined): Promise<string> => {
    await interrupt();
    expect(signal?.aborted).toBe(true);
    throw Object.assign(new Error('Request was aborted.'), { name: 'AbortError' });
  };
}

const label = (e: ProviderEvent): string =>
  e.type === 'notice' && e.compaction
    ? e.compaction.phase === 'ended' ? `ended:${e.compaction.outcome}` : 'started'
    : e.type;
const isTerminal = (e: ProviderEvent): boolean => e.type === 'turn.completed' || e.type === 'error';

/** Two turns in, so the next `send` runs the automatic pass before its own turn. */
async function atThreshold(kind: Kind) {
  const b = backend(kind);
  const input = new QueryInputStream(() => 'session');
  const query: ProviderQuery = b.provider.query({ prompt: input.createIterable(), config: b.config });
  const iterator = (query as AsyncIterable<ProviderEvent>)[Symbol.asyncIterator]();
  /** Reads one send exactly as the session does: push, then pull up to the first terminal. */
  const send = async (text: string, onEvent?: (e: ProviderEvent) => Promise<void> | void) => {
    input.pushUserMessage(text);
    const events: ProviderEvent[] = [];
    for (;;) {
      const r = await iterator.next();
      if (r.done) throw new Error(`provider stream ended during "${text}"`);
      events.push(r.value);
      await onEvent?.(r.value);
      if (isTerminal(r.value)) return events;
    }
  };
  await send('one');
  await send('two');
  expect(b.requests).toEqual(['turn', 'turn']);
  const close = async () => { query.close(); await iterator.return?.(); };
  return { ...b, query, send, close };
}

/** What a turn interrupted before any output ends with. */
const interruptedUsage = { stopReason: 'interrupted', resultSubtype: 'interrupted' };

describe.each(kinds)('%s: interrupt during automatic compaction', (kind) => {
  /** The cancelled send ran nothing and left no trace; the next one is an ordinary turn. */
  async function expectCancelledThenNormal(
    s: Awaited<ReturnType<typeof atThreshold>>, cancelled: ProviderEvent[], notices: string[],
  ) {
    expect(cancelled.map(label)).toEqual([...notices, 'turn.completed']);
    expect(cancelled.at(-1)).toMatchObject({ usage: interruptedUsage });
    expect(s.bodies).toHaveLength(2);
    // The slot is free: rewind is not refused as "turn in flight".
    const targets = s.query.listRewindTargets?.() ?? [];
    expect(JSON.stringify(targets)).not.toContain('CANCELLED');

    const next = await s.send('NEXT');
    expect(next.map(label)).toContain('assistant.message');
    expect(next.filter(isTerminal)).toHaveLength(1);
    expect(s.bodies).toHaveLength(3);
    expect(s.bodies[2]).toContain('NEXT');
    expect(s.bodies[2]).not.toContain('CANCELLED');
    const after = s.query.listRewindTargets?.() ?? [];
    expect(after).toHaveLength(targets.length + 1);
    expect(after.filter((t) => t.checkpointTurnId === undefined)).toEqual(
      targets.filter((t) => t.checkpointTurnId === undefined));
    await s.close();
  }

  it('inside the compaction: the pending message does not run', async () => {
    const s = await atThreshold(kind);
    s.summarize.mockImplementationOnce(cancelledBy(() => s.query.interrupt()));
    await expectCancelledThenNormal(s, await s.send('CANCELLED'), ['started', 'ended:cancelled']);
  });

  // A real SDK stream ends cleanly when its request is cancelled, so the
  // summarizer can resolve with partial text instead of throwing.
  it('inside the compaction, when the cancelled request still resolves: no partial summary replaces history', async () => {
    const s = await atThreshold(kind);
    s.summarize.mockImplementationOnce(async () => { await s.query.interrupt(); return 'PARTIAL SUMMARY'; });
    await expectCancelledThenNormal(s, await s.send('CANCELLED'), ['started', 'ended:cancelled']);
    expect(s.bodies[2]).not.toContain('PARTIAL SUMMARY');
    expect(s.bodies[2]).toContain('one');
  });

  it.each([
    ['started', ['started', 'ended:cancelled']],
    ['ended:summarized', ['started', 'ended:summarized']],
  ])('on the %s notice: the pending message does not run', async (at, notices) => {
    const s = await atThreshold(kind);
    const cancelled = await s.send('CANCELLED', async (e) => { if (label(e) === at) await s.query.interrupt(); });
    await expectCancelledThenNormal(s, cancelled, notices);
  });

  it('on the started notice of a pass with nothing to compact: the pending message does not run', async () => {
    vi.stubEnv('AFK_COMPACT_KEEP_LAST_TURNS', '9');
    vi.stubEnv('AFK_COMPACT_SHRINK_FRACTION', '0.99');
    const s = await atThreshold(kind);
    const cancelled = await s.send('CANCELLED', async (e) => { if (label(e) === 'started') await s.query.interrupt(); });
    await expectCancelledThenNormal(s, cancelled, ['started', 'ended:unchanged']);
  });

  it('during a PreCompact hook that blocks the pass: the pending message does not run', async () => {
    const s = await atThreshold(kind);
    vi.spyOn(s.hookRegistry, 'dispatch').mockImplementationOnce(async () => {
      await s.query.interrupt();
      throw new HookBlockedError('blocked', 'PreCompact');
    });
    await expectCancelledThenNormal(s, await s.send('CANCELLED'), []);
  });

  // The second request finds its scope already aborted, so the coordinator parks
  // it. Left there, it would abort the NEXT turn and end the Anthropic stream.
  it.each(['hook', 'summary', 'started', 'ended:summarized'])(
    'a repeated interrupt (%s) is consumed with the first and cancels one message only', async (at) => {
      const s = await atThreshold(kind);
      const twice = async () => { await s.query.interrupt(); await s.query.interrupt(); };
      if (at === 'hook') vi.spyOn(s.hookRegistry, 'dispatch').mockImplementationOnce(async () => { await twice(); return {}; });
      if (at === 'summary') s.summarize.mockImplementationOnce(cancelledBy(twice));
      const cancelled = await s.send('CANCELLED', async (e) => { if (label(e) === at) await twice(); });
      await expectCancelledThenNormal(s, cancelled, at === 'hook' ? []
        : ['started', at === 'ended:summarized' ? at : 'ended:cancelled']);
    });

  it('without an interrupt the pending message runs after the notices', async () => {
    const s = await atThreshold(kind);
    const events = await s.send('three');
    expect(events.map(label).slice(0, 2)).toEqual(['started', 'ended:summarized']);
    expect(events.at(-1)?.type).toBe('turn.completed');
    expect(s.requests).toEqual(['turn', 'turn', 'summary', 'turn']);
    expect(s.bodies[2]).toContain('three');
    await s.close();
  });

  it('session: the interrupted send settles without a model call and the next one runs', async () => {
    const b = backend(kind);
    const session = new AgentSession({ ...b.config, provider: b.provider });
    const collect = async (text: string) => {
      const events: OutputEvent[] = [];
      for await (const e of session.sendMessageStream(text)) events.push(e);
      return events;
    };
    await collect('one');
    await collect('two');
    b.summarize.mockImplementationOnce(cancelledBy(() => session.interrupt()));

    // The REPL soft-stop: leave the stream on the first event after ESC.
    for await (const _ of session.sendMessageStream('CANCELLED')) {
      if (b.summarize.mock.calls.length > 0) break;
    }
    const next = await collect('NEXT');
    await session.close();

    expect(b.requests).toEqual(['turn', 'turn', 'summary', 'turn']);
    expect(b.bodies[2]).toContain('NEXT');
    expect(b.bodies[2]).not.toContain('CANCELLED');
    expect(next.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(next.some((e) => e.type === 'message')).toBe(true);
  });
});
