/**
 * Slice 3 acceptance: the query can execute at least one tool call and
 * return the result, with hooks/permissions/dispatch happening inside AFK
 * (not in any external SDK).
 *
 * These tests use:
 *   - a stubbed OpenAI client that scripts a multi-turn exchange:
 *     turn 1 → model emits tool_calls + finish_reason=tool_calls
 *     turn 2 → model emits final text + finish_reason=stop
 *   - a real `SessionToolDispatcher` with stub handlers + hooks so we
 *     verify the hook firing path and permission gate are exercised.
 *
 * The point is to prove the harness owns the dispatch path. If this test
 * passes, OpenAI models can use AFK's full tool surface (hooks, permissions,
 * built-in handlers) without involving Codex CLI or any harness-in-harness.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type OpenAI from 'openai';
import type { ProviderEvent, ProviderUserTurn } from '../../provider.js';
import type { AgentConfig } from '../../types/config-types.js';
import { SessionToolDispatcher } from '../../tools/dispatcher.js';
import { createHookRegistry } from '../../hooks.js';
import type { AnthropicToolDef } from '../anthropic-direct/types.js';
import type { ToolHandler, ConcurrencyClassifier } from '../../tools/types.js';
import {
  __setOpenAIClientFactory,
  OpenAICompatibleQuery,
  type OpenAIClientFactory,
} from './query.js';
import type { OpenAIChunk } from './translate.js';
import { WIND_DOWN_NOTE } from '../shared/tool-loop-cap.js';
import { SOFT_DEADLINE_NOTE, SOFT_DEADLINE_WIND_DOWN } from '../shared/soft-deadline.js';
import { CONTEXT_PRESSURE_WIND_DOWN } from '../shared/context-pressure.js';
import { INCOMPLETE_MARKER } from './query/turn-driver.js';

// vi.mock is hoisted by vitest before imports. By default each spy calls
// through to the real implementation so the existing context-pressure tests
// (which rely on real token-count arithmetic + AFK_CONTEXT_GUARD_PCT env stubs)
// continue to pass.  The Fix #3963-2 integration suite overrides the spies
// only within its own beforeEach/afterEach so isolation is complete.
vi.mock('./query/context-pressure.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./query/context-pressure.js')>();
  return {
    ...real,
    windDownForContextPressure: vi.fn((...args: Parameters<typeof real.windDownForContextPressure>) =>
      real.windDownForContextPressure(...args),
    ),
    canSynthesizeUnderPressure: vi.fn((...args: Parameters<typeof real.canSynthesizeUnderPressure>) =>
      real.canSynthesizeUnderPressure(...args),
    ),
  };
});

import {
  windDownForContextPressure,
  canSynthesizeUnderPressure,
} from './query/context-pressure.js';

// ---- mock OpenAI client ---------------------------------------------------

interface ScriptedTurn {
  chunks: OpenAIChunk[];
}

let scriptedTurns: ScriptedTurn[] = [];
let turnIndex = 0;
let createCalls: Array<{ args: { messages: unknown[]; tools?: unknown[]; tool_choice?: unknown } }> = [];

function installScriptedClient(): void {
  const factory: OpenAIClientFactory = () =>
    ({
      chat: {
        completions: {
          create: async (args: { stream?: boolean; messages: unknown[]; tools?: unknown[]; tool_choice?: unknown }) => {
            createCalls.push({ args });
            if (!args.stream) throw new Error('test mock only supports streaming');
            const script = scriptedTurns[turnIndex++];
            if (!script) {
              throw new Error(`scripted turn ${turnIndex - 1} not defined`);
            }
            const chunks = script.chunks.slice();
            return (async function* () {
              for (const c of chunks) yield c;
            })();
          },
        },
      },
    }) as unknown as OpenAI;
  __setOpenAIClientFactory(factory);
}

async function collect(query: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const ev of query) events.push(ev);
  return events;
}

async function* singleInput(content: string): AsyncIterable<ProviderUserTurn> {
  yield { content };
}

function baseConfig(over: Partial<AgentConfig> = {}): AgentConfig {
  return {
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-key',
    ...over,
  } as AgentConfig;
}

// ---- dispatcher fixture ---------------------------------------------------

interface DispatcherFixture {
  dispatcher: SessionToolDispatcher;
  handlerCalls: Array<{ name: string; input: unknown }>;
  preHookFired: string[];
  postHookFired: string[];
}

function makeDispatcher(opts?: {
  allowedTools?: string[];
  concurrencyClassifier?: ConcurrencyClassifier;
  /** Side effect run inside the echo handler — used to advance a fake clock mid-round. */
  onHandlerCall?: () => void;
}): DispatcherFixture {
  const handlerCalls: DispatcherFixture['handlerCalls'] = [];
  const preHookFired: string[] = [];
  const postHookFired: string[] = [];

  const echoHandler: ToolHandler = async (input) => {
    handlerCalls.push({ name: 'echo', input });
    opts?.onHandlerCall?.();
    return { content: `echoed: ${JSON.stringify(input)}` };
  };
  const failingHandler: ToolHandler = async () => {
    handlerCalls.push({ name: 'always_fail', input: null });
    return { content: 'permission denied by handler', isError: true };
  };

  const schemas: AnthropicToolDef[] = [
    {
      name: 'echo',
      description: 'Echo input back',
      input_schema: { type: 'object', properties: { msg: { type: 'string' } } },
    },
    {
      name: 'always_fail',
      description: 'Always returns an error',
      input_schema: { type: 'object' },
    },
  ];

  const hookRegistry = createHookRegistry();
  hookRegistry.register('PreToolUse', async (ctx) => {
    if (ctx.event === 'PreToolUse') preHookFired.push(ctx.toolName);
    return {};
  });
  hookRegistry.register('PostToolUse', async (ctx) => {
    if (ctx.event === 'PostToolUse') postHookFired.push(ctx.toolName);
    return {};
  });

  const dispatcherOpts: ConstructorParameters<typeof SessionToolDispatcher>[0] = {
    handlers: new Map<string, ToolHandler>([
      ['echo', echoHandler],
      ['always_fail', failingHandler],
    ]),
    schemas,
    hookRegistry,
  };
  if (opts?.allowedTools !== undefined) {
    dispatcherOpts.permissions = { allowedTools: opts.allowedTools };
  }
  if (opts?.concurrencyClassifier !== undefined) {
    dispatcherOpts.concurrencyClassifier = opts.concurrencyClassifier;
  }

  const dispatcher = new SessionToolDispatcher(dispatcherOpts);

  return { dispatcher, handlerCalls, preHookFired, postHookFired };
}

beforeEach(() => {
  // Exact-shape transcript assertions: keep the per-round [vitals] note out
  // (covered by vitals-delivery.test.ts).
  vi.stubEnv('AFK_VITALS', '0');
  scriptedTurns = [];
  turnIndex = 0;
  createCalls = [];
  installScriptedClient();
});

afterEach(() => {
  __setOpenAIClientFactory(null);
});

// ---- tests ----------------------------------------------------------------

describe('OpenAICompatibleQuery — tool dispatch (slice 3)', () => {
  it('dispatches a single tool call and feeds the result back to the model', async () => {
    const fixture = makeDispatcher();

    // Turn 1: model decides to call echo.
    // Turn 2: model produces final text.
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'echo', arguments: '{"msg":"hi"}' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [{ delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'Tool said hi back.' } }] },
          {
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
          },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-test', source: 'config', last4: 'test' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid-1',
      promptStream: singleInput('please echo hi'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });

    const events = await collect(q);

    // Verify the event sequence (progress event added after tool dispatch — I2 parity)
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'session.init',
      'tool.use.start',
      'tool.output',
      'progress',
      'delta.text',
      'assistant.message',
      'turn.completed',
    ]);

    // Verify the handler was actually invoked through the dispatcher
    expect(fixture.handlerCalls).toEqual([{ name: 'echo', input: { msg: 'hi' } }]);

    // Verify hooks fired
    expect(fixture.preHookFired).toContain('echo');
    expect(fixture.postHookFired).toContain('echo');

    // Verify the assistant message + tool output are surfaced
    const toolOutput = events.find((e) => e.type === 'tool.output');
    expect(toolOutput?.type).toBe('tool.output');
    if (toolOutput?.type === 'tool.output') {
      expect(toolOutput.toolUseId).toBe('call_1');
      expect(toolOutput.content).toBe('echoed: {"msg":"hi"}');
    }
    const finalMsg = events.find((e) => e.type === 'assistant.message');
    expect(finalMsg?.type).toBe('assistant.message');
    if (finalMsg?.type === 'assistant.message') {
      expect(finalMsg.text).toBe('Tool said hi back.');
    }
  });

  it('mints a synthetic id for an empty-id tool call and keeps assistant/tool-result ids matched', async () => {
    // Regression: local MLX/llama.cpp shims sometimes stream tool_calls with no
    // id. The provider must mint ONE synthetic id and use it on BOTH the
    // assistant turn's tool_calls[].id and the tool-result tool_call_id —
    // generating it independently in each builder would desync the pair and
    // produce a request OpenAI/strict shims reject with HTTP 400.
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          {
            // NOTE: no `id` field on the tool call — the empty-id case.
            choices: [
              { delta: { tool_calls: [{ index: 0, type: 'function', function: { name: 'echo', arguments: '{"msg":"hi"}' } }] } },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'done' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-test', source: 'config', last4: 'test' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid-empty-id',
      promptStream: singleInput('please echo hi'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });

    await collect(q);

    // The call was dispatched (not dropped) despite the empty id.
    expect(fixture.handlerCalls).toEqual([{ name: 'echo', input: { msg: 'hi' } }]);

    // The SECOND request must carry a well-formed assistant tool_calls turn and
    // a matching tool-result message: same id, non-empty.
    expect(createCalls.length).toBe(2);
    const secondMessages = createCalls[1]!.args.messages as Array<Record<string, unknown>>;
    const assistantToolTurn = secondMessages.find(
      (m) => m['role'] === 'assistant' && Array.isArray(m['tool_calls']),
    );
    const toolResult = secondMessages.find((m) => m['role'] === 'tool');
    expect(assistantToolTurn).toBeDefined();
    expect(toolResult).toBeDefined();
    const assistantId = (assistantToolTurn!['tool_calls'] as Array<{ id: string }>)[0]!.id;
    const resultId = toolResult!['tool_call_id'] as string;
    expect(assistantId.length).toBeGreaterThan(0);
    expect(resultId).toBe(assistantId);
  });

  // Cross-provider parity: the openai-compatible `summarizeToolInput` is a
  // separate copy of the anthropic-direct helper (they must render identically
  // — see the docstring on each). This guards the skill-label behavior against
  // drift between the two copies: a skill dispatch must surface the skill name
  // as a paren-wrapped label in tool.use.start so the tool lane shows
  // `skill(diagnose)` rather than a bare `skill [skill]`.
  it('surfaces the skill name as a paren-wrapped label in tool.use.start', async () => {
    const fixture = makeDispatcher();

    // Turn 1: model dispatches the skill tool. Turn 2: final text so the
    // query terminates. The skill handler is unregistered in the fixture, but
    // tool.use.start fires BEFORE dispatch (query.ts), so the label is emitted
    // regardless of whether the dispatch itself succeeds.
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_skill',
                      type: 'function',
                      function: { name: 'skill', arguments: '{"name":"diagnose","arguments":"flaky test"}' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [{ delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'done' } }] },
          {
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-test', source: 'config', last4: 'test' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid-skill',
      promptStream: singleInput('diagnose this'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });

    const events = await collect(q);
    const start = events.find((e) => e.type === 'tool.use.start');
    expect(start?.type).toBe('tool.use.start');
    if (start?.type === 'tool.use.start') {
      expect(start.toolName).toBe('skill');
      expect(start.toolInput).toBe('(diagnose)');
    }
  });

  it("includes the tool catalog as 'tools' in the request", async () => {
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-test', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('hi'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    await collect(q);

    expect(createCalls).toHaveLength(1);
    const tools = createCalls[0]!.args.tools as Array<{
      type: string;
      function: { name: string; parameters: unknown };
    }>;
    expect(tools).toHaveLength(2);
    expect(tools.map((t) => t.function.name).sort()).toEqual(['always_fail', 'echo']);
    expect(tools[0]!.type).toBe('function');
    // input_schema renamed to parameters
    expect(tools[0]!.function.parameters).toBeDefined();
  });

  it('feeds tool results to the next turn in the correct OpenAI ordering', async () => {
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_x', type: 'function', function: { name: 'echo', arguments: '{"msg":"a"}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('echo a'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    await collect(q);

    // Turn 2 request: must include the prior tool_calls + tool result in
    // OpenAI's strict ordering.
    expect(createCalls).toHaveLength(2);
    const turn2Messages = createCalls[1]!.args.messages as Array<{
      role: string;
      content?: unknown;
      tool_call_id?: string;
      tool_calls?: unknown[];
    }>;
    // Expect: user, assistant{tool_calls}, tool{tool_call_id}
    expect(turn2Messages).toHaveLength(3);
    expect(turn2Messages[0]).toMatchObject({ role: 'user', content: 'echo a' });
    expect(turn2Messages[1]).toMatchObject({ role: 'assistant' });
    expect(turn2Messages[1]!.tool_calls).toBeDefined();
    expect(turn2Messages[2]).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_x',
      content: 'echoed: {"msg":"a"}',
    });
  });

  it('handles tool errors by surfacing the error in tool.output and prefixing in the next request', async () => {
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_fail', type: 'function', function: { name: 'always_fail', arguments: '{}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'sorry' }, finish_reason: 'stop' }], usage: { prompt_tokens: 15, completion_tokens: 1, total_tokens: 16 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('break it'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    // The tool.output event should carry isError=true
    const out = events.find((e) => e.type === 'tool.output');
    expect(out?.type).toBe('tool.output');
    if (out?.type === 'tool.output') {
      expect(out.isError).toBe(true);
      expect(out.content).toBe('permission denied by handler');
    }

    // The next request's tool message should be prefixed with [error]
    const turn2Messages = createCalls[1]!.args.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
    const toolMsg = turn2Messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toMatch(/^\[error\] /);
  });

  it('respects permission gate (allowedTools) — blocked tool returns error result', async () => {
    // echo is allowed; always_fail is in the gate but explicitly disallowed.
    const fixture = makeDispatcher({ allowedTools: ['echo'] });
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_x', type: 'function', function: { name: 'always_fail', arguments: '{}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'understood' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('try the blocked tool'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    // The handler should NOT have been invoked — permission gate caught it.
    // (Note: fixture.handlerCalls would include it ONLY if the handler ran.)
    expect(fixture.handlerCalls).toHaveLength(0);

    const out = events.find((e) => e.type === 'tool.output');
    expect(out?.type).toBe('tool.output');
    if (out?.type === 'tool.output') {
      expect(out.isError).toBe(true);
      expect(out.content).toMatch(/not permitted|not allowed|permission|allowlist/i);
      // The gate's refusal must be CLASSIFIED on the render-facing event, not
      // just worded in the content. The tool-lane keys its neutral ⊘ glyph off
      // this field (#75); without it a gated probe renders as a red ✗ on every
      // openai-compatible session, and no renderer test would catch it because
      // the renderer is correct — the event is just missing the field.
      expect(out.failureClass).toBe('permission-denied');
    }
  });

  it('dispatches multiple parallel tool calls in one turn', async () => {
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'a', type: 'function', function: { name: 'echo', arguments: '{"msg":"first"}' } },
                    { index: 1, id: 'b', type: 'function', function: { name: 'echo', arguments: '{"msg":"second"}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 1, total_tokens: 31 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('echo two things'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    const toolOutputs = events.filter((e) => e.type === 'tool.output');
    expect(toolOutputs).toHaveLength(2);
    expect(fixture.handlerCalls).toHaveLength(2);

    // Turn 2 request must have BOTH tool result messages
    const turn2Messages = createCalls[1]!.args.messages as Array<{ role: string; tool_call_id?: string; content?: unknown }>;
    const toolMsgs = turn2Messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs.map((m) => m.tool_call_id).sort()).toEqual(['a', 'b']);
  });

  it('stamps batchIndex/batchSize onto tool.output for a parallel safe wave (badge parity with anthropic-direct)', async () => {
    // Regression guard for the render-path plumbing: the dispatcher stamps
    // batch membership on each ToolResult, but the TUI `∥i/N` badge only
    // renders if the provider forwards those fields onto the `tool.output`
    // event. A `() => true` classifier makes both echo calls concurrency-safe
    // so they partition into ONE batch of size 2 (batchSize > 1 = a real
    // parallel wave). Without the forwarding, batchIndex/batchSize are absent
    // and the badge silently vanishes for every openai-compatible session.
    const fixture = makeDispatcher({ concurrencyClassifier: () => true });
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'a', type: 'function', function: { name: 'echo', arguments: '{"msg":"first"}' } },
                    { index: 1, id: 'b', type: 'function', function: { name: 'echo', arguments: '{"msg":"second"}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 1, total_tokens: 31 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('echo two things'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    const toolOutputs = events.filter((e) => e.type === 'tool.output');
    expect(toolOutputs).toHaveLength(2);
    // Emission order mirrors call order (i=0 → 'a', i=1 → 'b'), so batchIndex is
    // a stable 1-based ordinal within the size-2 wave.
    for (const [pos, ev] of toolOutputs.entries()) {
      if (ev.type !== 'tool.output') throw new Error('unreachable');
      expect(ev.batchSize).toBe(2);
      expect(ev.batchIndex).toBe(pos + 1);
    }
  });

  it('sums usage across iterations into a single turn.completed event', async () => {
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'c', type: 'function', function: { name: 'echo', arguments: '{}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('do it'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    const completed = events.filter((e) => e.type === 'turn.completed');
    expect(completed).toHaveLength(1);
    if (completed[0]?.type === 'turn.completed') {
      expect(completed[0].usage.inputTokens).toBe(300); // 100 + 200
      expect(completed[0].usage.outputTokens).toBe(60); // 50 + 10
      expect(completed[0].usage.stopReason).toBe('stop'); // from last iteration
    }
  });

  it('surfaces malformed tool arguments as parse-error in the result fed to the model', async () => {
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    // arguments isn't valid JSON
                    { index: 0, id: 'call_bad', type: 'function', function: { name: 'echo', arguments: '{not json' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'sorry, will reformulate' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('bad args'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    // The tool.output should show the parse error attached to the result.
    const out = events.find((e) => e.type === 'tool.output');
    if (out?.type === 'tool.output') {
      expect(out.content).toMatch(/Failed to parse tool arguments/);
    }
  });

  // Shared helper: a turn where the model emits one tool_call and stops on
  // `tool_calls` (so the loop dispatches + iterates).
  const toolCallTurn = (id: string): ScriptedTurn => ({
    chunks: [
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id, type: 'function', function: { name: 'echo', arguments: '{}' } },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ],
  });

  it('winds a child down after context pressure, returning partial text within the window', async () => {
    // Pin the operational threshold: this fixture exercises the wind-down mechanism at 85%;
    // the default (95%) is covered by context-pressure.test.ts / context-pressure.guard.test.ts.
    vi.stubEnv('AFK_CONTEXT_GUARD_PCT', '85');
    const fixture = makeDispatcher();
    const tool = toolCallTurn('pressure');
    tool.chunks[0]!.choices![0]!.delta!.tool_calls![0]!.function!.arguments = JSON.stringify({ msg: 'x'.repeat(12000) });
    tool.chunks[1]!.usage = { prompt_tokens: 108000, completion_tokens: 1000, total_tokens: 109000 };
    scriptedTurns = [tool, { chunks: [
      { choices: [{ delta: { content: 'Partial findings preserved.' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 110000, completion_tokens: 10, total_tokens: 110010 } },
    ] }];
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' }, model: 'gpt-4o-mini', synthesizedSessionId: 'sid',
      promptStream: singleInput('go'), config: baseConfig({ depth: 1, subagentId: 'child' }), toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);
    expect(createCalls).toHaveLength(2);
    // Wind-down keeps the identical tools array (prefix-cache stability).
    expect(createCalls[1]!.args.tools).toEqual(createCalls[0]!.args.tools);
    const toolMessages = (createCalls[1]!.args.messages as Array<{ role: string; content: string }>).filter(m => m.role === 'tool');
    expect(109000 + Buffer.byteLength(JSON.stringify(toolMessages)) / 3 + 4096).toBeLessThan(128000);
    expect(events.some(e => e.type === 'assistant.message' && e.text.includes('Partial findings'))).toBe(true);
    const completed = events.at(-1);
    expect(completed?.type === 'turn.completed' && completed.usage.stopReason).toBe('context_pressure_wind_down');
    vi.unstubAllEnvs();
  });

  // Six tool rounds with ~3 KB results; the sixth reports a footprint between
  // the relief mark (80% of 128k = 102,400) and the guard (95% = 121,600).
  const reliefScript = (): ScriptedTurn[] => {
    const rounds = Array.from({ length: 6 }, (_, i) => {
      const t = toolCallTurn(`r${i}`);
      t.chunks[0]!.choices![0]!.delta!.tool_calls![0]!.function!.arguments = JSON.stringify({ msg: 'x'.repeat(3000) });
      t.chunks[1]!.usage = i === 5
        ? { prompt_tokens: 104000, completion_tokens: 100, total_tokens: 104100 }
        : { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
      return t;
    });
    return [...rounds, { chunks: [
      { choices: [{ delta: { content: 'Task finished.' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 60000, completion_tokens: 10, total_tokens: 60010 } },
    ] }];
  };
  const toolContents = (call: number): string[] =>
    (createCalls[call]!.args.messages as Array<{ role: string; content: string }>).filter(m => m.role === 'tool').map(m => m.content);
  const CLEARED = '[tool result cleared to reclaim context';

  it('relieves a child that crosses the relief mark below the guard, and the loop continues to a normal stop', async () => {
    const fixture = makeDispatcher();
    scriptedTurns = reliefScript();
    // Skill-fork shape: no parentSessionId, only the fork-stamped output cap.
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' }, model: 'gpt-4o-mini', synthesizedSessionId: 'sid',
      promptStream: singleInput('go'), config: baseConfig({ subagentId: 'child', subagentToolOutputCapBytes: 100_000 }), toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);
    // All 7 scripted model calls ran: relief did not end the turn.
    expect(createCalls).toHaveLength(7);
    expect(fixture.handlerCalls).toHaveLength(6);
    // The request sent after relief carries placeholders for the 2 results
    // older than the 4 most recent, and the 4 most recent intact.
    const sent = toolContents(6);
    expect(sent).toHaveLength(6);
    expect(sent.slice(0, 2).every(c => c.startsWith(CLEARED))).toBe(true);
    expect(sent.slice(2).every(c => c.startsWith('echoed:') && c.length > 3000)).toBe(true);
    expect(events.some(e => e.type === 'assistant.message' && e.text.includes('Task finished.'))).toBe(true);
    const completed = events.at(-1);
    expect(completed?.type === 'turn.completed' && completed.usage.stopReason).not.toBe('context_pressure_wind_down');
  });

  it('leaves a top-level session untouched at the same footprint', async () => {
    const fixture = makeDispatcher();
    scriptedTurns = reliefScript();
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' }, model: 'gpt-4o-mini', synthesizedSessionId: 'sid',
      promptStream: singleInput('go'), config: baseConfig(), toolDispatcher: fixture.dispatcher,
    });
    await collect(q);
    expect(createCalls).toHaveLength(7);
    expect(toolContents(6).some(c => c.startsWith(CLEARED))).toBe(false);
  });

  it('caps tool rounds at an explicit maxToolUseIterations, then runs a non-dispatching wind-down round', async () => {
    // Explicit cap of 3 → 3 tool rounds, then ONE non-dispatching wind-down round
    // where the model answers in text (no silent stop). Mirrors anthropic-direct's
    // graceful cap; the shared policy lives in shared/tool-loop-cap.ts.
    const fixture = makeDispatcher();
    const windDownTurn: ScriptedTurn = {
      chunks: [
        { choices: [{ delta: { content: 'Final answer from gathered context.' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ],
    };
    // 3 tool rounds + 1 wind-down text round.
    scriptedTurns = [toolCallTurn('c0'), toolCallTurn('c1'), toolCallTurn('c2'), windDownTurn];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('go'),
      config: baseConfig({ maxToolUseIterations: 3 }),
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    // 3 tool-use rounds + 1 wind-down round = 4 model calls.
    expect(createCalls.length).toBe(4);
    expect(fixture.handlerCalls).toHaveLength(3); // no duplicated side effects
    const warningMessages = createCalls[1]!.args.messages as Array<{ content: unknown }>;
    expect(warningMessages.some(m => typeof m.content === 'string' && m.content.includes('Deliver useful findings now'))).toBe(true);
    // Every round, including the wind-down (last), advertised the SAME tools.
    expect(createCalls[0]!.args.tools?.length ?? 0).toBeGreaterThan(0);
    expect(createCalls[3]!.args.tools).toEqual(createCalls[0]!.args.tools);
    // The wind-down produced a real final assistant message (not a silent stop).
    const assistantMsg = events.find((e) => e.type === 'assistant.message');
    expect(assistantMsg?.type === 'assistant.message' ? assistantMsg.text : '').toContain(
      'Final answer',
    );
    // Terminal turn.completed carries the capped stop reason → closure iteration_cap.
    const completed = events.at(-1);
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.usage.stopReason).toBe('tool_use_loop_capped');
    }

    // Issue #857: each tool-round progress event's summary carries the
    // resolved cap as a denominator (`round N/3`) — mirrors anthropic-direct.
    const progressEvents = events.filter((e) => e.type === 'progress');
    expect(progressEvents).toHaveLength(3);
    const summaries = progressEvents.map((e) =>
      e.type === 'progress' ? e.progress.summary : undefined,
    );
    expect(summaries).toEqual(['round 1/3: echo', 'round 2/3: echo', 'round 3/3: echo']);
    expect(progressEvents.at(-1)).toMatchObject({ progress: { roundsUsed: 3, budget: 3 } });
  });

  // --- SOFT WALL-CLOCK DEADLINE (issue #938) ---
  //
  // Parity with anthropic-direct's loop.test.ts soft-deadline suite. Keeping
  // both providers pinned to the same behaviour is the whole reason the policy
  // lives in shared/ — see the drift note atop shared/tool-loop-cap.ts.
  // Time is INJECTED (fake timers advanced inside the tool handler); nothing sleeps.
  describe('soft wall-clock deadline', () => {
    // A turn where the model answers in text and stops — the wind-down round's shape.
    const textTurn = (text: string): ScriptedTurn => ({
      chunks: [
        { choices: [{ delta: { content: text } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ],
    });

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('winds down with SOFT_DEADLINE_WIND_DOWN when a round boundary falls past the deadline', async () => {
      // Round 1 dispatches a tool that burns the whole budget; the boundary
      // check then fires and round 2 is the wind-down.
      const fixture = makeDispatcher({
        onHandlerCall: () => {
          vi.setSystemTime(Date.now() + 61_000);
        },
      });
      scriptedTurns = [toolCallTurn('c0'), textTurn('Here is what I established.')];

      const q = new OpenAICompatibleQuery({
        auth: { apiKey: 'sk', source: 'config' },
        model: 'gpt-4o-mini',
        synthesizedSessionId: 'sid',
        promptStream: singleInput('go'),
        // No round cap at all: TIME is the only trigger under test.
        config: baseConfig({ softDeadlineMs: 60_000 }),
        toolDispatcher: fixture.dispatcher,
      });
      const events = await collect(q);

      // Exactly ONE extra wind-down round — not an unbounded loop — and it
      // keeps the identical tools array.
      expect(createCalls.length).toBe(2);
      expect(createCalls[0]!.args.tools?.length ?? 0).toBeGreaterThan(0);
      expect(createCalls[1]!.args.tools).toEqual(createCalls[0]!.args.tools);

      // The model's synthesis is delivered rather than lost to a hard abort.
      const assistantMsg = events.find((e) => e.type === 'assistant.message');
      expect(assistantMsg?.type === 'assistant.message' ? assistantMsg.text : '').toContain(
        'what I established',
      );

      // ... and the turn reports TIME, not rounds.
      const completed = events.at(-1);
      expect(completed?.type === 'turn.completed' ? completed.usage.stopReason : undefined).toBe(
        SOFT_DEADLINE_WIND_DOWN,
      );

      // The TIME-worded note went out on the wind-down request only.
      const windDownMsgs = createCalls[1]!.args.messages as Array<{ role: string; content: unknown }>;
      expect(windDownMsgs.some((m) => m.content === SOFT_DEADLINE_NOTE)).toBe(true);
      expect(windDownMsgs.some((m) => m.content === WIND_DOWN_NOTE)).toBe(false);
    });

    it('does NOT wind down while the turn is inside its deadline', async () => {
      const fixture = makeDispatcher({
        onHandlerCall: () => {
          vi.setSystemTime(Date.now() + 1_000);
        },
      });
      scriptedTurns = [toolCallTurn('c0'), textTurn('Natural finish.')];

      const q = new OpenAICompatibleQuery({
        auth: { apiKey: 'sk', source: 'config' },
        model: 'gpt-4o-mini',
        synthesizedSessionId: 'sid',
        promptStream: singleInput('go'),
        config: baseConfig({ softDeadlineMs: 600_000 }),
        toolDispatcher: fixture.dispatcher,
      });
      const events = await collect(q);

      expect(createCalls.length).toBe(2);
      // Round 2 was a NORMAL round: tools still advertised, no note.
      expect(createCalls[1]!.args.tools?.length ?? 0).toBeGreaterThan(0);
      const completed = events.at(-1);
      const stop = completed?.type === 'turn.completed' ? completed.usage.stopReason : undefined;
      expect(stop).not.toBe(SOFT_DEADLINE_WIND_DOWN);
      expect(stop).not.toBe('tool_use_loop_capped');
    });

    it('is off when softDeadlineMs is 0, however long the turn takes', async () => {
      const fixture = makeDispatcher({
        onHandlerCall: () => {
          vi.setSystemTime(Date.now() + 3 * 60 * 60_000); // three hours
        },
      });
      scriptedTurns = [toolCallTurn('c0'), textTurn('Done.')];

      const q = new OpenAICompatibleQuery({
        auth: { apiKey: 'sk', source: 'config' },
        model: 'gpt-4o-mini',
        synthesizedSessionId: 'sid',
        promptStream: singleInput('go'),
        config: baseConfig({ softDeadlineMs: 0 }),
        toolDispatcher: fixture.dispatcher,
      });
      const events = await collect(q);

      expect(createCalls.length).toBe(2);
      expect(createCalls[1]!.args.tools?.length ?? 0).toBeGreaterThan(0); // natural, not wind-down
      const completed = events.at(-1);
      expect(
        completed?.type === 'turn.completed' ? completed.usage.stopReason : undefined,
      ).not.toBe(SOFT_DEADLINE_WIND_DOWN);
    });

    it('gives the ROUND cap precedence when both budgets are spent in the same round', async () => {
      const fixture = makeDispatcher({
        onHandlerCall: () => {
          vi.setSystemTime(Date.now() + 61_000);
        },
      });
      scriptedTurns = [toolCallTurn('c0'), textTurn('Summary.')];

      const q = new OpenAICompatibleQuery({
        auth: { apiKey: 'sk', source: 'config' },
        model: 'gpt-4o-mini',
        synthesizedSessionId: 'sid',
        promptStream: singleInput('go'),
        config: baseConfig({ maxToolUseIterations: 1, softDeadlineMs: 60_000 }),
        toolDispatcher: fixture.dispatcher,
      });
      const events = await collect(q);

      const completed = events.at(-1);
      expect(completed?.type === 'turn.completed' ? completed.usage.stopReason : undefined).toBe(
        'tool_use_loop_capped',
      );
      const windDownMsgs = createCalls[1]!.args.messages as Array<{ role: string; content: unknown }>;
      expect(windDownMsgs.some((m) => m.content === WIND_DOWN_NOTE)).toBe(true);
      expect(windDownMsgs.some((m) => m.content === SOFT_DEADLINE_NOTE)).toBe(false);
    });
  });

  it('a blocking Stop-hook segment restarts roundsUsed at 1 (subagent round counting treats 1 then 1 as two rounds)', async () => {
    const fixture = makeDispatcher();
    const stopTurn = (text: string): ScriptedTurn => ({
      chunks: [
        { choices: [{ delta: { content: text } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ],
    });
    // Segment 1: one tool round, then stop. Stop hook continues. Segment 2: one tool round, then stop.
    scriptedTurns = [toolCallTurn('s1'), stopTurn('one'), toolCallTurn('s2'), stopTurn('two')];
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('go'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });
    let ends = 0;
    q.setBeforeTurnEnd(async () => (++ends === 1 ? { continueWith: 'keep going' } : undefined));
    const events = await collect(q);
    expect(fixture.handlerCalls).toHaveLength(2);
    expect(events.flatMap((e) => (e.type === 'progress' ? [e.progress.roundsUsed] : []))).toEqual([1, 1]);
  });

  it('runs uncapped at top level — past the former hard-coded 50-round limit (no maxToolUseIterations)', async () => {
    // Decision (a): with no config cap, top-level openai-compatible is uncapped
    // (matches anthropic-direct's DEFAULT_MAX_TOOL_USE_ITERATIONS=0), NOT the old
    // hard-coded 50. 52 tool rounds + a natural stop must all run, with no
    // wind-down and no `tool_use_loop_capped`.
    const fixture = makeDispatcher();
    const stopTurn: ScriptedTurn = {
      chunks: [
        { choices: [{ delta: { content: 'done' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ],
    };
    scriptedTurns = [...Array.from({ length: 52 }, (_, i) => toolCallTurn(`c${i}`)), stopTurn];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('go'),
      config: baseConfig(), // no maxToolUseIterations → unlimited
      toolDispatcher: fixture.dispatcher,
    });
    const events = await collect(q);

    // 52 tool rounds + 1 natural-stop round = 53 model calls — the old cap would
    // have stopped at 50.
    expect(createCalls.length).toBe(53);
    const completed = events.at(-1);
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.usage.stopReason).not.toBe('tool_use_loop_capped');
    }

    // Issue #857: unlimited (no configured cap) keeps the bare "round N" form
    // — never a "round N/0" or "round N/Infinity" denominator.
    const progressEvents = events.filter((e) => e.type === 'progress');
    expect(progressEvents).toHaveLength(52);
    expect(progressEvents[0]!.type === 'progress' ? progressEvents[0].progress.summary : undefined).toBe(
      'round 1: echo',
    );
    const last = progressEvents.at(-1);
    expect(last?.type === 'progress' ? last.progress.summary : undefined).toBe('round 52: echo');
  });

  // ---------------------------------------------------------------------------
  // Phase 2 (issue #516): tool.activity events via relayWhilePending
  // ---------------------------------------------------------------------------
  describe('tool.activity events (Phase 2, issue #516)', () => {
    /** Scripted turn chunk for two parallel echo tool calls (ids a, b). */
    function twoParallelToolCalls(): ScriptedTurn[] {
      return [
        {
          chunks: [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'ta', type: 'function', function: { name: 'echo', arguments: '{"msg":"x"}' } },
                      { index: 1, id: 'tb', type: 'function', function: { name: 'echo', arguments: '{"msg":"y"}' } },
                    ],
                  },
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
          ],
        },
        {
          chunks: [
            { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } },
          ],
        },
      ];
    }

    it('yields tool.activity while executeBatch is pending (event precedes tool.output)', async () => {
      // Use a concurrencyClassifier that marks echo as safe so executeBatch runs
      // them in a genuine parallel wave and onActivity is invoked.
      const fixture = makeDispatcher({ concurrencyClassifier: () => true });
      scriptedTurns = twoParallelToolCalls();

      const q = new OpenAICompatibleQuery({
        auth: { apiKey: 'sk', source: 'config' },
        model: 'gpt-4o-mini',
        synthesizedSessionId: 'sid',
        promptStream: singleInput('parallel test'),
        config: baseConfig(),
        toolDispatcher: fixture.dispatcher,
      });
      const events = await collect(q);

      const activityEvents = events.filter((e) => e.type === 'tool.activity');
      expect(activityEvents.length).toBeGreaterThanOrEqual(1);

      // The wave event must arrive before any tool.output.
      const firstActivity = events.findIndex((e) => e.type === 'tool.activity');
      const firstOutput = events.findIndex((e) => e.type === 'tool.output');
      expect(firstActivity).toBeLessThan(firstOutput);
    });

    it('tool.activity carries the actual running ids (not a predicted partition)', async () => {
      const fixture = makeDispatcher({ concurrencyClassifier: () => true });
      scriptedTurns = twoParallelToolCalls();

      const q = new OpenAICompatibleQuery({
        auth: { apiKey: 'sk', source: 'config' },
        model: 'gpt-4o-mini',
        synthesizedSessionId: 'sid',
        promptStream: singleInput('activity ids test'),
        config: baseConfig(),
        toolDispatcher: fixture.dispatcher,
      });
      const events = await collect(q);

      const waveEvent = events.find(
        (e) => e.type === 'tool.activity' && e.activeCount >= 2,
      );
      expect(waveEvent).toBeDefined();
      if (waveEvent?.type === 'tool.activity') {
        expect(waveEvent.activeToolUseIds.sort()).toEqual(['ta', 'tb'].sort());
        expect(waveEvent.activeCount).toBe(waveEvent.activeToolUseIds.length);
      }
    });

    it('does not emit tool.activity for a sequential (non-concurrent) dispatcher', async () => {
      // Without a concurrencyClassifier marking echo as safe, the dispatcher
      // runs calls sequentially and the pool's onActivity never fires.
      const fixture = makeDispatcher(); // default classifier: echo is NOT concurrency-safe
      scriptedTurns = twoParallelToolCalls();

      const q = new OpenAICompatibleQuery({
        auth: { apiKey: 'sk', source: 'config' },
        model: 'gpt-4o-mini',
        synthesizedSessionId: 'sid',
        promptStream: singleInput('sequential test'),
        config: baseConfig(),
        toolDispatcher: fixture.dispatcher,
      });
      const events = await collect(q);

      // Sequential path: executeBatch runs but the concurrency pool has width=1,
      // so onActivity is never called with >= 2 ids.
      const parallelActivity = events.filter(
        (e) => e.type === 'tool.activity' && e.activeCount >= 2,
      );
      expect(parallelActivity).toHaveLength(0);
    });
  });
});

describe('OpenAICompatibleQuery — tool dispatch without dispatcher', () => {
  it('does not include tools[] in request when no dispatcher is provided', async () => {
    scriptedTurns = [
      {
        chunks: [
          { choices: [{ delta: { content: 'no tools' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ],
      },
    ];
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk', source: 'config' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid',
      promptStream: singleInput('hi'),
      config: baseConfig(),
      // no toolDispatcher
    });
    await collect(q);
    expect(createCalls[0]!.args.tools).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Integration test for Fix #3963-2: CONTEXT_PRESSURE_WIND_DOWN +
// canSynthesizeUnderPressure=false overwrites finalAssistantText with the
// incomplete marker, not the stale planning text from the earlier round.
//
// turn-driver.ts lines 460-469:
//   if (windDownForContextPressure(ctx, appendedAt)) {
//     windDownReason = CONTEXT_PRESSURE_WIND_DOWN;
//     if (!canSynthesizeUnderPressure(ctx, appendedAt)) {
//       finalAssistantText = 'Context capacity exhausted...';
//       break;
//     }
//     continue; // synthesis round
//   }
//
// The ||= → = fix (#3963-B) ensures the marker always wins, even when an
// earlier round set finalAssistantText to a non-empty planning sentence.
// ---------------------------------------------------------------------------

describe('OpenAICompatibleQuery — Fix #3963-2: context-pressure canSynthesizeUnderPressure=false integration', () => {


  beforeEach(() => {
    // Default within this suite: guard does not fire so the control-case test
    // runs a normal two-round turn without hitting the pressure path.
    // mockReturnValue overrides call-through for this suite only; afterEach
    // restores call-through via mockRestore so the outer suite is unaffected.
    vi.mocked(windDownForContextPressure).mockReturnValue(false);
    vi.mocked(canSynthesizeUnderPressure).mockReturnValue(true);
  });

  afterEach(() => {
    // Restore call-through so the outer suite's real-token-math test still works.
    vi.mocked(windDownForContextPressure).mockRestore();
    vi.mocked(canSynthesizeUnderPressure).mockRestore();
  });

  it('replaces a non-empty prior finalAssistantText with the incomplete marker when canSynthesizeUnderPressure=false', async () => {
    // Scenario:
    //   Round 1: model emits planning text ("I will summarize…") + tool_calls finish.
    //            After dispatch, windDownForContextPressure returns true,
    //            canSynthesizeUnderPressure returns false.
    //   Result:  turn-driver.ts overwrites finalAssistantText with the incomplete
    //            marker and breaks immediately — NO second model call.
    //   Assert:  assistant.message.text === INCOMPLETE_MARKER (not the planning text).

    // windDownForContextPressure returns true on the first call (after tool dispatch).
    vi.mocked(windDownForContextPressure).mockReturnValue(true);
    vi.mocked(canSynthesizeUnderPressure).mockReturnValue(false);

    const fixture = makeDispatcher();

    // Round 1: model streams planning text AND tool_calls in the same chunk,
    // then stops with finish_reason=tool_calls.  The planning text sets
    // finalAssistantText; the tool_call triggers dispatch.  After dispatch the
    // context-pressure guard fires and the turn ends without a second model call.
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  content: 'I will now summarize the results and call the next tool.',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_pressure',
                      type: 'function',
                      function: { name: 'echo', arguments: '{"msg":"data"}' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [{ delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          },
        ],
      },
      // No second scripted turn — the guard must fire before any second call.
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-test', source: 'config', last4: 'test' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid-pressure',
      promptStream: singleInput('go'),
      config: baseConfig({ depth: 1, subagentId: 'child-pressure' }),
      toolDispatcher: fixture.dispatcher,
    });

    const events = await collect(q);

    // Exactly ONE model call — the guard fires before any synthesis round.
    expect(createCalls).toHaveLength(1);

    // The assistant.message must carry the incomplete marker, not the planning text.
    const assistantMsg = events.find((e) => e.type === 'assistant.message');
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg?.type === 'assistant.message' ? assistantMsg.text : '').toBe(INCOMPLETE_MARKER);

    // The stale planning text must not leak through.
    expect(assistantMsg?.type === 'assistant.message' ? assistantMsg.text : '').not.toContain('I will now summarize');

    // turn.completed must carry the context_pressure_wind_down stop reason.
    const completed = events.at(-1);
    expect(completed?.type === 'turn.completed' ? completed.usage.stopReason : undefined).toBe(
      CONTEXT_PRESSURE_WIND_DOWN,
    );
  });

  it('does NOT fire the guard when windDownForContextPressure returns false (control case)', async () => {
    // Guard stays off (default mock returns false). A normal two-round turn
    // should complete with the model's own final text, not the marker.
    const fixture = makeDispatcher();
    scriptedTurns = [
      {
        chunks: [
          {
            choices: [
              {
                delta: {
                  content: 'Planning text.',
                  tool_calls: [
                    { index: 0, id: 'call_ctl', type: 'function', function: { name: 'echo', arguments: '{}' } },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ],
      },
      {
        chunks: [
          { choices: [{ delta: { content: 'Natural final answer.' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
        ],
      },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-test', source: 'config', last4: 'test' },
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'sid-control',
      promptStream: singleInput('go'),
      config: baseConfig(),
      toolDispatcher: fixture.dispatcher,
    });

    const events = await collect(q);

    // Two model calls: tool round + synthesis round.
    expect(createCalls).toHaveLength(2);

    const assistantMsg = events.find((e) => e.type === 'assistant.message');
    expect(assistantMsg?.type === 'assistant.message' ? assistantMsg.text : '').toBe('Natural final answer.');
    expect(assistantMsg?.type === 'assistant.message' ? assistantMsg.text : '').not.toBe(INCOMPLETE_MARKER);

    const completed = events.at(-1);
    expect(completed?.type === 'turn.completed' ? completed.usage.stopReason : undefined).not.toBe(
      CONTEXT_PRESSURE_WIND_DOWN,
    );
  });
});
