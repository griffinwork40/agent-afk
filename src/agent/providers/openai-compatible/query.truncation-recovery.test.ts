/**
 * Loop-level coverage for bounded truncation recovery (#5905).
 *
 * A reply cut off at the output-token cap in the middle of a tool call used to
 * END the turn (the unfinished call is dropped, the operator sees the #952
 * notice). An unattended run then died with nothing done. The loop now appends
 * one synthetic user message and continues, at most twice in a row. These
 * tests drive the real `OpenAICompatibleQuery` loop with a scripted client and
 * assert the request history the NEXT model call receives.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type OpenAI from 'openai';
import type { BeforeTurnEndFn, ProviderEvent, ProviderUserTurn } from '../../provider.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { OpenAIChunk } from './translate.js';
import type { ResponsesStreamEvent } from './responses-translate.js';
import type { ToolResult } from '../anthropic-direct/types.js';
import type { TraceSink } from '../../trace/writer.js';
import { __setOpenAIClientFactory, OpenAICompatibleQuery, type OpenAIClientFactory } from './query.js';
import { MAX_CONSECUTIVE_TRUNCATION_RECOVERIES } from '../shared/truncation-recovery.js';

type WireMessage = { role: string; content?: unknown; tool_calls?: Array<{ id: string }>; tool_call_id?: string };

let requests: WireMessage[][] = [];
let script: OpenAIChunk[][] = [];
let responsesScript: ResponsesStreamEvent[][] = [];
let responsesRequests = 0;

function installScriptedClient(): void {
  const factory: OpenAIClientFactory = () =>
    ({
      chat: {
        completions: {
          create: async (args: { stream?: boolean; messages: WireMessage[] }) => {
            requests.push(JSON.parse(JSON.stringify(args.messages)) as WireMessage[]);
            const chunks = script[requests.length - 1];
            if (!chunks) throw new Error(`scripted round ${requests.length - 1} not defined`);
            return (async function* () {
              for (const c of chunks) yield c;
            })();
          },
        },
      },
      responses: {
        create: async () => {
          const events = responsesScript[responsesRequests++];
          if (!events) throw new Error(`scripted Responses round ${responsesRequests - 1} not defined`);
          return (async function* () {
            for (const e of events) yield e;
          })();
        },
      },
    }) as unknown as OpenAI;
  __setOpenAIClientFactory(factory);
}

/** Tool defs the dispatcher advertises (the hidden-call inference needs tools on the request). */
const TOOL_DEFS = [
  { name: 'write_file', description: 'write', input_schema: { type: 'object', properties: {} } },
];

const usage = { prompt_tokens: 10, completion_tokens: 16000, total_tokens: 16010 };

/** A reply cut off at the cap while streaming a write_file call. */
function truncatedToolRound(text = 'writing the file now'): OpenAIChunk[] {
  return [
    { choices: [{ delta: { content: text } }] },
    {
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call_cut', function: { name: 'write_file', arguments: '{"file_path":"a.ts","content":"lo' } }],
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'length' }], usage },
  ];
}

/** A plain-text answer that really is 16,000 tokens long (about 3.5 characters per token). */
const LONG_ANSWER = 'a long partial answer. '.repeat(2500);

function truncatedTextRound(): OpenAIChunk[] {
  return [
    { choices: [{ delta: { content: LONG_ANSWER } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }], usage },
  ];
}

/**
 * What a server that buffers tool calls sends when the cap cuts one off: a
 * short lead-in, no tool_calls delta at all, and usage at the cap (oMLX).
 */
function hiddenToolCallRound(): OpenAIChunk[] {
  return [
    { choices: [{ delta: { content: "I'll create the file directly with write_file." } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 38928, completion_tokens: 2000, total_tokens: 40928 } },
  ];
}

function toolRound(id: string): OpenAIChunk[] {
  return [
    {
      choices: [{
        delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'read_file', arguments: '{"file_path":"b.ts"}' } }] },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
  ];
}

function stopRound(text: string): OpenAIChunk[] {
  return [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }];
}

async function* singleInput(content: string): AsyncIterable<ProviderUserTurn> {
  yield { content };
}

const traceRows: Array<{ kind: string; payload: { phase?: string; metadata?: Record<string, unknown> } }> = [];
const writer = {
  write: async (e: unknown) => { traceRows.push(e as (typeof traceRows)[number]); },
  getTracePath: () => 'in-memory://trace',
} as unknown as TraceSink;

async function run(
  maxOutputTokens?: number,
  opts: { tools?: boolean; useResponsesApi?: boolean; beforeTurnEnd?: BeforeTurnEndFn } = {},
): Promise<ProviderEvent[]> {
  const dispatcher = {
    execute: async (): Promise<ToolResult> => ({ content: 'file contents' }),
    ...(opts.tools === false ? {} : { toolDefs: TOOL_DEFS }),
  };
  const q = new OpenAICompatibleQuery({
    auth: { apiKey: 'k', source: 'config', last4: 'test' },
    model: 'gpt-4o-mini',
    synthesizedSessionId: 'sid',
    promptStream: singleInput('write a big file'),
    config: { model: 'gpt-4o-mini', apiKey: 'sk-test', ...(maxOutputTokens ? { maxOutputTokens } : {}) } as AgentConfig,
    toolDispatcher: dispatcher,
    traceWriter: writer,
    ...(opts.useResponsesApi ? { useResponsesApi: true } : {}),
  });
  if (opts.beforeTurnEnd) q.setBeforeTurnEnd(opts.beforeTurnEnd);
  const out: ProviderEvent[] = [];
  for await (const ev of q) out.push(ev);
  return out;
}

const RECOVERY_PREFIX = 'Your previous reply was cut off at the output limit';

function recoveryMessages(msgs: WireMessage[]): WireMessage[] {
  return msgs.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(RECOVERY_PREFIX));
}

/** Every assistant tool_call id has a matching role:'tool' result (both wires reject orphans). */
function expectNoOrphanToolCalls(msgs: WireMessage[]): void {
  const resultIds = new Set(msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  for (const m of msgs) for (const c of m.tool_calls ?? []) expect(resultIds.has(c.id)).toBe(true);
}

function assistantTexts(events: ProviderEvent[]): string[] {
  return events.flatMap((e) => (e.type === 'assistant.message' ? [e.text] : []));
}

function completed(events: ProviderEvent[]): Extract<ProviderEvent, { type: 'turn.completed' }> {
  const done = events.filter((e) => e.type === 'turn.completed');
  expect(done).toHaveLength(1);
  return done[0] as Extract<ProviderEvent, { type: 'turn.completed' }>;
}

beforeEach(() => {
  requests = [];
  script = [];
  responsesScript = [];
  responsesRequests = 0;
  traceRows.length = 0;
  installScriptedClient();
});

afterEach(() => {
  __setOpenAIClientFactory(null);
});

describe('openai-compatible truncation recovery (#5905)', () => {
  it('(a) continues the turn after a tool call is cut off, with a valid next request', async () => {
    script = [truncatedToolRound(), stopRound('done in parts')];
    const events = await run(16000);

    expect(requests).toHaveLength(2);
    const next = requests[1]!;
    const recovery = recoveryMessages(next);
    expect(recovery).toHaveLength(1);
    expect(recovery[0]!.content).toBe(
      'Your previous reply was cut off at the output limit of 16000 tokens. The unfinished write_file tool call ' +
      'was not executed. Continue from here with smaller steps: write large files in several parts (write_file ' +
      'for the first part, then edit_file or shell appends), and keep each tool call well under the limit.',
    );
    // The partial text stays in the conversation, right before the synthetic message.
    const idx = next.indexOf(recovery[0]!);
    expect(next[idx - 1]).toMatchObject({ role: 'assistant', content: 'writing the file now' });
    expect(next[idx - 1]!.tool_calls).toBeUndefined();
    expectNoOrphanToolCalls(next);
    // The original user prompt was not re-pushed on re-entry.
    expect(next.filter((m) => m.role === 'user' && m.content === 'write a big file')).toHaveLength(1);

    // The cut call never ran and the turn completes normally.
    expect(events.some((e) => e.type === 'tool.use.start' || e.type === 'tool.use')).toBe(false);
    expect(assistantTexts(events)).toEqual(['done in parts']);
    expect(completed(events).usage.stopReason).toBe('stop');

    const rows = traceRows.filter((r) => r.kind === 'session_phase' && r.payload.phase === 'truncation_recovery');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.metadata).toMatchObject({ provider: 'openai-compatible', attempt: 1, toolNames: 'write_file', stopReason: 'length' });
  });

  it('(b) ends the turn exactly as before on the third consecutive truncation', async () => {
    expect(MAX_CONSECUTIVE_TRUNCATION_RECOVERIES).toBe(2);
    script = [truncatedToolRound('one'), truncatedToolRound('two'), truncatedToolRound('three')];
    const events = await run();

    expect(requests).toHaveLength(3);
    expect(recoveryMessages(requests[2]!)).toHaveLength(2);
    // Without a configured cap the number is the tokens the cut reply used.
    expect(recoveryMessages(requests[2]!)[0]!.content).toContain('output limit of 16000 tokens');
    expectNoOrphanToolCalls(requests[2]!);
    const texts = assistantTexts(events);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('three');
    expect(texts[0]).toContain('NOT dispatched (write_file)');
    expect(texts[0]).toContain('Raise --max-output-tokens');
    expect(completed(events).usage.stopReason).toBe('length');
  });

  it('(e) recovers when the server buffered the cut tool call and streamed nothing for it', async () => {
    script = [hiddenToolCallRound(), stopRound('done in parts')];
    const events = await run(2000);

    expect(requests).toHaveLength(2);
    const recovery = recoveryMessages(requests[1]!);
    expect(recovery).toHaveLength(1);
    expect(recovery[0]!.content).toContain('cut off at the output limit of 2000 tokens');
    expect(recovery[0]!.content).toContain('The tool call you were writing was not executed');
    expectNoOrphanToolCalls(requests[1]!);
    expect(assistantTexts(events)).toEqual(['done in parts']);
    expect(completed(events).usage.stopReason).toBe('stop');
    const rows = traceRows.filter((r) => r.payload.phase === 'truncation_recovery');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload.metadata).toMatchObject({ attempt: 1, toolNames: '(not reported by the server)' });
  });

  it('(f) hidden-output inference ignores output the server reports as reasoning', async () => {
    script = [[
      { choices: [{ delta: { content: 'short answer, cut' } }] },
      {
        choices: [{ delta: {}, finish_reason: 'length' }],
        usage: { prompt_tokens: 10, completion_tokens: 2000, total_tokens: 2010, completion_tokens_details: { reasoning_tokens: 1990 } },
      } as unknown as OpenAIChunk,
    ]];
    const events = await run(2000);

    expect(requests).toHaveLength(1);
    expect(completed(events).usage.stopReason).toBe('length');
  });

  it('(c) leaves a truncated plain-text reply unchanged (turn ends with the notice)', async () => {
    script = [truncatedTextRound()];
    const events = await run(16000);

    expect(requests).toHaveLength(1);
    const texts = assistantTexts(events);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('a long partial answer.');
    expect(texts[0]).toContain('allow a longer reply');
    expect(completed(events).usage.stopReason).toBe('length');
    expect(traceRows.some((r) => r.payload.phase === 'truncation_recovery')).toBe(false);
  });

  it('(d) a completed reply between truncations resets the bound', async () => {
    script = [
      truncatedToolRound('one'), truncatedToolRound('two'),
      toolRound('call_ok'),
      truncatedToolRound('three'), truncatedToolRound('four'),
      stopRound('finished'),
    ];
    const events = await run(16000);

    expect(requests).toHaveLength(6);
    expect(recoveryMessages(requests[5]!)).toHaveLength(4);
    expectNoOrphanToolCalls(requests[5]!);
    expect(assistantTexts(events)).toEqual(['finished']);
    expect(completed(events).usage.stopReason).toBe('stop');
    const attempts = traceRows
      .filter((r) => r.payload.phase === 'truncation_recovery')
      .map((r) => r.payload.metadata?.['attempt']);
    expect(attempts).toEqual([1, 2, 1, 2]);
  });
  it('(k) a plain reply resets the bound, so it does not leak into a Stop-hook segment', async () => {
    script = [
      truncatedToolRound('one'), truncatedToolRound('two'),
      stopRound('segment one done'),
      truncatedToolRound('three'),
      stopRound('segment two done'),
    ];
    const continuations: number[] = [];
    const beforeTurnEnd: BeforeTurnEndFn = async (continuation) => {
      continuations.push(continuation);
      return continuation === 0 ? { continueWith: 'keep going' } : undefined;
    };
    const events = await run(16000, { beforeTurnEnd });

    // Without the reset, the Stop-hook segment's first truncation would find the
    // budget spent (2) and end the turn after 4 requests.
    expect(requests).toHaveLength(5);
    expect(continuations).toEqual([0, 1]);
    expectNoOrphanToolCalls(requests[4]!);
    expect(completed(events).usage.stopReason).toBe('stop');
    const attempts = traceRows
      .filter((r) => r.payload.phase === 'truncation_recovery')
      .map((r) => r.payload.metadata?.['attempt']);
    expect(attempts).toEqual([1, 2, 1]);
  });

  it('(g) never infers a hidden tool call when no tools were advertised', async () => {
    script = [hiddenToolCallRound()];
    const events = await run(2000, { tools: false });

    expect(requests).toHaveLength(1);
    expect(completed(events).usage.stopReason).toBe('length');
    expect(traceRows.some((r) => r.payload.phase === 'truncation_recovery')).toBe(false);
  });

  it('(h) does not re-push the cut lead-in when the recovered round ends with empty text', async () => {
    script = [hiddenToolCallRound(), stopRound(''), stopRound('next turn')];
    const events = await run(2000);

    expect(requests).toHaveLength(2);
    const leadIn = "I'll create the file directly with write_file.";
    // The lead-in was kept once, before the recovery message — never surfaced again as the answer.
    expect(requests[1]!.filter((m) => m.role === 'assistant' && m.content === leadIn)).toHaveLength(1);
    expect(assistantTexts(events).filter((t) => t.includes(leadIn))).toHaveLength(0);
    expect(completed(events).usage.stopReason).toBe('stop');
  });

  describe('Responses wire', () => {
    function incompleteRound(reasoningTokens?: number): ResponsesStreamEvent[] {
      return [
        { type: 'response.output_text.delta', delta: 'short lead-in' },
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: {
              input_tokens: 10,
              output_tokens: 2000,
              total_tokens: 2010,
              ...(reasoningTokens !== undefined ? { output_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
            },
          },
        },
      ];
    }
    const completedRound: ResponsesStreamEvent[] = [
      { type: 'response.output_text.delta', delta: 'done in parts' },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } },
    ];

    it('(i) a reasoning model cut off during hidden reasoning is NOT treated as a cut tool call', async () => {
      responsesScript = [incompleteRound(1990)];
      const events = await run(2000, { useResponsesApi: true });

      expect(responsesRequests).toBe(1);
      expect(completed(events).usage.stopReason).toBe('max_output_tokens');
      expect(traceRows.some((r) => r.payload.phase === 'truncation_recovery')).toBe(false);
    });

    it('(j) still recovers a hidden cut tool call when no reasoning is reported', async () => {
      responsesScript = [incompleteRound(), completedRound];
      const events = await run(2000, { useResponsesApi: true });

      expect(responsesRequests).toBe(2);
      expect(assistantTexts(events)).toEqual(['done in parts']);
      const rows = traceRows.filter((r) => r.payload.phase === 'truncation_recovery');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload.metadata).toMatchObject({ toolNames: '(not reported by the server)', stopReason: 'max_output_tokens' });
    });
  });
});
