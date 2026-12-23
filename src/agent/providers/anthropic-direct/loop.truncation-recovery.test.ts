/**
 * Loop-level coverage for bounded truncation recovery on anthropic-direct
 * (#5905). Sibling of `openai-compatible/query.truncation-recovery.test.ts`.
 *
 * A `max_tokens` reply that cut off a `tool_use` must not end the turn: the
 * tool_use is stripped (no orphan), the partial text stays in history, one
 * synthetic user message is appended, and the loop runs another round. At most
 * two recoveries in a row; a completed reply resets the count.
 */
import { describe, it, expect } from 'vitest';
import type { RawMessageStreamEvent, MessageParam, ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { runTurn } from './loop.js';
import type { ProviderEvent } from '../../provider.js';
import type { TraceSink } from '../../trace/writer.js';
import {
  fromArray,
  collect,
  ctx,
  baseUsage,
  makeTextStream,
  makeToolUseStream,
  makeClient,
  makeDispatcher,
} from './loop.test-helpers.js';

import { TRUNCATION_RECOVERY_PREFIX } from '../shared/truncation-recovery.js';
const RECOVERY_PREFIX = TRUNCATION_RECOVERY_PREFIX;

/** Partial text plus a tool_use block, cut off by `max_tokens`. */
function truncatedToolStream(text: string): RawMessageStreamEvent[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_cut', type: 'message', role: 'assistant', content: [], model: 'claude-test',
        stop_reason: null, stop_sequence: null, usage: baseUsage(),
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_cut', name: 'write_file', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"a.ts","content":"lo' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ] as unknown as RawMessageStreamEvent[];
}

function snapshot(messages: MessageParam[]): MessageParam[] {
  return JSON.parse(JSON.stringify(messages)) as MessageParam[];
}

function recoveryMessages(messages: MessageParam[]): MessageParam[] {
  return messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(RECOVERY_PREFIX));
}

/** Every tool_use id is answered by a tool_result in the following user message. */
function expectNoOrphanToolUse(messages: MessageParam[]): void {
  messages.forEach((m, i) => {
    if (typeof m.content === 'string') return;
    const ids = (m.content as ContentBlockParam[]).flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
    if (ids.length === 0) return;
    const next = messages[i + 1];
    const results = next && typeof next.content !== 'string'
      ? (next.content as ContentBlockParam[]).flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : []))
      : [];
    for (const id of ids) expect(results).toContain(id);
  });
}

async function drive(streams: RawMessageStreamEvent[][]): Promise<{
  events: ProviderEvent[]; requests: MessageParam[][]; messages: MessageParam[]; phases: Array<Record<string, unknown>>;
}> {
  const requests: MessageParam[][] = [];
  const messages: MessageParam[] = [{ role: 'user', content: 'write a big file' }];
  let i = 0;
  const client = makeClient(() => {
    requests.push(snapshot(messages));
    const s = streams[i++];
    if (!s) throw new Error(`scripted round ${i - 1} not defined`);
    return fromArray(s);
  });
  const phases: Array<Record<string, unknown>> = [];
  const traceWriter = {
    write: async (e: { kind: string; payload: { phase?: string; metadata?: Record<string, unknown> } }) => {
      if (e.kind === 'session_phase' && e.payload.phase === 'truncation_recovery') phases.push(e.payload.metadata ?? {});
    },
    getTracePath: () => 'in-memory://trace',
  } as unknown as TraceSink;
  const events = await collect(runTurn({
    client, messages, system: null, tools: null,
    toolDispatcher: makeDispatcher(() => Promise.resolve({ content: 'file contents' })),
    model: 'claude-test', maxTokens: 16000, headers: {}, signal: new AbortController().signal, ctx, traceWriter,
  }));
  return { events, requests, messages, phases };
}

function texts(events: ProviderEvent[]): string[] {
  return events.flatMap((e) => (e.type === 'assistant.message' ? [e.text] : []));
}

function stopReason(events: ProviderEvent[]): string | null | undefined {
  const done = events.filter((e) => e.type === 'turn.completed');
  expect(done).toHaveLength(1);
  return (done[0] as Extract<ProviderEvent, { type: 'turn.completed' }>).usage.stopReason;
}

describe('anthropic-direct truncation recovery (#5905)', () => {
  it('(a) continues the turn after a tool_use is cut off, with a valid next request', async () => {
    const { events, requests, messages, phases } = await drive([truncatedToolStream('writing now'), makeTextStream('done in parts')]);

    expect(requests).toHaveLength(2);
    const next = requests[1]!;
    const recovery = recoveryMessages(next);
    expect(recovery).toHaveLength(1);
    expect(recovery[0]!.content).toContain('output limit of 16000 tokens. The unfinished write_file tool call was not executed.');
    const idx = next.indexOf(recovery[0]!);
    expect(next[idx - 1]!.role).toBe('assistant');
    expect(JSON.stringify(next[idx - 1]!.content)).toContain('writing now');
    expect(JSON.stringify(next)).not.toContain('toolu_cut');
    expectNoOrphanToolUse(next);
    expectNoOrphanToolUse(messages);
    expect(texts(events)).toEqual(['done in parts']);
    expect(stopReason(events)).toBe('end_turn');
    expect(phases).toEqual([expect.objectContaining({ provider: 'anthropic-direct', attempt: 1, toolNames: 'write_file', stopReason: 'max_tokens' })]);
  });

  it('(b) ends the turn exactly as before on the third consecutive truncation', async () => {
    const { events, requests, messages } = await drive([truncatedToolStream('one'), truncatedToolStream('two'), truncatedToolStream('three')]);

    expect(requests).toHaveLength(3);
    expect(recoveryMessages(requests[2]!)).toHaveLength(2);
    expectNoOrphanToolUse(messages);
    const t = texts(events);
    expect(t).toHaveLength(1);
    expect(t[0]).toContain('three');
    expect(t[0]).toContain('NOT dispatched (write_file)');
    expect(stopReason(events)).toBe('max_tokens');
  });

  it('(c) leaves a truncated plain-text reply unchanged', async () => {
    const { events, requests, phases } = await drive([makeTextStream('a long partial answer', 'max_tokens')]);

    expect(requests).toHaveLength(1);
    const t = texts(events);
    expect(t).toHaveLength(1);
    expect(t[0]).toContain('allow a longer reply');
    expect(stopReason(events)).toBe('max_tokens');
    expect(phases).toHaveLength(0);
  });

  it('(d) a completed reply between truncations resets the bound', async () => {
    const { events, requests, messages, phases } = await drive([
      truncatedToolStream('one'), truncatedToolStream('two'),
      makeToolUseStream('toolu_ok', 'read_file', '{"file_path":"b.ts"}'),
      truncatedToolStream('three'), truncatedToolStream('four'),
      makeTextStream('finished'),
    ]);

    expect(requests).toHaveLength(6);
    expect(recoveryMessages(requests[5]!)).toHaveLength(4);
    expectNoOrphanToolUse(messages);
    expect(texts(events)).toEqual(['finished']);
    expect(stopReason(events)).toBe('end_turn');
    expect(phases.map((p) => p['attempt'])).toEqual([1, 2, 1, 2]);
  });
});
