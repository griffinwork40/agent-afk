/**
 * Regression guard: `elicitationKey` threads through the openai-compatible
 * provider's dispatcher path so a daemon `ask_question` on an OpenAI-routed
 * session finds the per-session handler installed by the scheduler.
 *
 * Mirrors `src/agent/daemon/scheduler.ask-question-key.test.ts` (added in
 * #5507) for the openai-compatible path. Closes #5515 path 1.
 *
 * The same assertion as the anthropic-direct scheduler test:
 *   - real default hook registry (createDefaultHookRegistry()),
 *   - real elicitationRouter,
 *   - per-session handler installed under `elicitationKey`,
 *   - no global handler (global slot not set → hasHandler('no-such-session') === false),
 *   - ask_question gate PASSES (block reason absent from the turn-2 tool message).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';

import { OpenAICompatibleProvider } from './index.js';
import { elicitationRouter } from '../../elicitation-router.js';
import { ASK_QUESTION_GATE_REASON } from '../../ask-question-gate.js';
import { createDefaultHookRegistry } from '../../default-hook-registry.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { ProviderUserTurn } from '../../provider.js';
import { __setOpenAIClientFactory, type OpenAIClientFactory } from './query.js';
import type { OpenAIChunk } from './translate.js';

// ---------------------------------------------------------------------------
// Scripted OpenAI client: one tool-call turn (ask_question), then done.
// ---------------------------------------------------------------------------
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

function askQuestionTurn(): OpenAIChunk[] {
  return [
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0, id: 'toolu_oai_1', type: 'function',
            function: {
              name: 'ask_question',
              arguments: JSON.stringify({ question: 'Proceed?', type: 'confirm' }),
            },
          }],
        },
        finish_reason: null,
      }],
    } as OpenAIChunk,
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage } as OpenAIChunk,
  ];
}
const doneTurn: OpenAIChunk[] = [
  { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage } as OpenAIChunk,
];

type ApiCall = { messages: Array<{ role: string; content?: unknown }> };

function scripted(turns: OpenAIChunk[][]): { factory: OpenAIClientFactory; calls: ApiCall[] } {
  const calls: ApiCall[] = [];
  let i = 0;
  const factory: OpenAIClientFactory = () => ({
    chat: {
      completions: {
        create: async (args: never) => {
          calls.push(args);
          const chunks = turns[i++] ?? doneTurn;
          return (async function* () { for (const c of chunks) yield c; })();
        },
      },
    },
  }) as unknown as OpenAI;
  return { factory, calls };
}

async function* oneTurn(content: string): AsyncIterable<ProviderUserTurn> {
  yield { content };
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let dir: string;
let saved: Record<string, string | undefined>;
let provider: OpenAICompatibleProvider;
let memoryStore: ReturnType<typeof createDefaultHookRegistry>['memoryStore'];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'afk-oai-ekey-'));
  saved = {
    AFK_HOME: process.env['AFK_HOME'],
    AFK_ALLOW_PROJECT_MCP: process.env['AFK_ALLOW_PROJECT_MCP'],
    AFK_TRACE_DISABLED: process.env['AFK_TRACE_DISABLED'],
  };
  process.env['AFK_HOME'] = dir;
  process.env['AFK_ALLOW_PROJECT_MCP'] = '0';
  process.env['AFK_TRACE_DISABLED'] = '1';
  elicitationRouter.uninstall();
  const result = createDefaultHookRegistry();
  memoryStore = result.memoryStore;
  provider = new OpenAICompatibleProvider({ surface: 'daemon', hookRegistry: result.registry });
});

afterEach(() => {
  __setOpenAIClientFactory(null);
  provider.close();
  memoryStore.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
  elicitationRouter.uninstall();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('openai-compatible elicitationKey threading', () => {
  it('per-session handler is reached: gate passes, no global handler needed', async () => {
    const elicitationKey = 'oai-daemon-task-1';

    // Install a handler under the per-session key (mirrors what the scheduler
    // does under daemonTraceLabel). No global handler is installed.
    let handlerInvoked = false;
    elicitationRouter.installForSession(elicitationKey, async () => {
      handlerInvoked = true;
      return { action: 'accept' as const };
    });

    const globalHandlerSeen = elicitationRouter.hasHandler('no-such-session');

    // A daemon-like top-level session: real default hook registry (which
    // registers createAskQuestionGate), with the elicitationKey the scheduler
    // stamps onto AgentConfig.
    const wire = scripted([askQuestionTurn(), doneTurn]);
    __setOpenAIClientFactory(wire.factory);

    const query = provider.query({
      prompt: oneTurn('go'),
      config: {
        model: 'gpt-4o-mini',
        apiKey: 'sk-test',
        cwd: dir,
        elicitationKey,
      } as unknown as AgentConfig,
    });
    for await (const _ev of query) { /* drain */ }

    // The tool result lands as the `role:'tool'` message in the second API call.
    const turn2Messages = wire.calls[1]?.messages ?? [];
    const toolMsg = turn2Messages.find((m) => m['role'] === 'tool');
    const toolContent = JSON.stringify(toolMsg?.['content'] ?? '');

    // 1. No global handler was present — the test is not vacuously passing
    //    because a catch-all swallowed the lookup.
    expect(globalHandlerSeen).toBe(false);

    // 2. The gate passed (elicitationKey reached the hook context). If it had
    //    not, the dispatcher would have returned the block reason.
    expect(toolContent).not.toContain(ASK_QUESTION_GATE_REASON);

    // 3. The per-session handler was actually invoked (elicitationKey reached
    //    the ask-question handler's context, not just the gate).
    expect(handlerInvoked).toBe(true);

    elicitationRouter.uninstallForSession(elicitationKey);
  });

  it('without elicitationKey the gate blocks (control: elicitationKey is load-bearing)', async () => {
    // No handler installed, no elicitationKey — gate MUST block.
    const wire = scripted([askQuestionTurn(), doneTurn]);
    __setOpenAIClientFactory(wire.factory);

    const query = provider.query({
      prompt: oneTurn('go'),
      config: {
        model: 'gpt-4o-mini',
        apiKey: 'sk-test',
        cwd: dir,
        // elicitationKey intentionally absent
      } as unknown as AgentConfig,
    });
    for await (const _ev of query) { /* drain */ }

    const turn2Messages = wire.calls[1]?.messages ?? [];
    const toolMsg = turn2Messages.find((m) => m['role'] === 'tool');
    const toolContent = JSON.stringify(toolMsg?.['content'] ?? '');

    expect(toolContent).toContain(ASK_QUESTION_GATE_REASON);
  });
});
