/**
 * Regression: when `shouldStopRound` returns true after one connection failure
 * the turn driver must emit exactly one `turn.completed` and not re-send.
 *
 * Issue #5815 item 1: `src/agent/providers/openai-compatible/query/turn-driver.ts`
 * lines 418-423. `buildConnectionShouldStop` wires `shouldStopRound` into the
 * connection-phase backoff; when it fires, `makeCompositeIteration` returns null
 * and `stoppedRef.value` is true, so `finishTurn` is called — which yields
 * exactly one `turn.completed`. This test pins that path.
 *
 * Uses the full `OpenAICompatibleQuery` surface (via `__setOpenAIClientFactory`)
 * so the fix is exercised end-to-end rather than through internal helpers.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type OpenAI from 'openai';
import type { ProviderEvent, ProviderUserTurn } from '../../../provider.js';
import {
  __setOpenAIClientFactory,
  OpenAICompatibleQuery,
  type OpenAIClientFactory,
} from '../query.js';
import type { AgentConfig } from '../../../types/config-types.js';
import type { OpenAIChunk } from '../translate.js';

// ---------------------------------------------------------------------------
// SDK error stand-ins — same pattern as stream-drive.connection.test.ts
// (no real SDK import; audit:sdk lock).
// ---------------------------------------------------------------------------

class APIConnectionError extends Error {
  readonly status: undefined = undefined;
  constructor(msg = 'Connection error.') {
    super(msg);
    this.name = 'APIConnectionError';
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type ScriptedTurn =
  | { kind: 'chunks'; chunks: OpenAIChunk[] }
  | { kind: 'throw'; error: Error };

let scriptedTurns: ScriptedTurn[] = [];
let scriptedTurnIndex = 0;
let createCallCount = 0;

function installScriptedClient(): void {
  const factory: OpenAIClientFactory = () =>
    ({
      chat: {
        completions: {
          create: async (args: { stream?: boolean }) => {
            if (!args.stream) throw new Error('mock: streaming only');
            const script = scriptedTurns[scriptedTurnIndex++];
            createCallCount++;
            if (!script) throw new Error(`scripted turn ${scriptedTurnIndex - 1} not defined`);
            if (script.kind === 'throw') throw script.error;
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

async function collect(q: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of q) out.push(ev);
  return out;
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

function stopChunk(text = 'hello'): OpenAIChunk[] {
  return [
    ...(text ? [{ choices: [{ delta: { content: text } }] } as OpenAIChunk] : []),
    {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    } as OpenAIChunk,
  ];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  scriptedTurns = [];
  scriptedTurnIndex = 0;
  createCallCount = 0;
  vi.useFakeTimers();
  installScriptedClient();
});

afterEach(() => {
  __setOpenAIClientFactory(null as never);
  vi.useRealTimers();
});

describe('turn-driver: shouldStopRound fires after one connection failure (#5815 item 1)', () => {
  it('emits exactly one turn.completed and does not re-send after shouldStopRound returns true', async () => {
    // Attempt 1: connection throws → runConnectionPhase returns {ok:false}.
    // shouldStopRound returns true when consulted → stoppedRef.value=true →
    // finishTurn yields exactly one turn.completed.
    // Attempt 2 must NEVER happen.
    scriptedTurns = [
      { kind: 'throw', error: new APIConnectionError('simulated connection failure') },
      // This second entry must never be reached.
      { kind: 'chunks', chunks: stopChunk('should not reach here') },
    ];

    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-test-key', source: 'api-key' } as never,
      model: 'gpt-4o-mini',
      synthesizedSessionId: 'test-session',
      promptStream: singleInput('go'),
      config: baseConfig(),
    });

    // shouldStopRound returns false on the first call (pre-connection check at
    // the top of the round loop) and true on the second call (the connection-phase
    // backoff gate after the first create fails and before the retry). This exercises
    // the stoppedRef path: makeCompositeIteration returns null, stoppedRef.value is
    // true, and finishTurn yields exactly one turn.completed.
    let shouldStopCallCount = 0;
    q.setBeforeTurnEnd({
      shouldStopRound: async () => {
        shouldStopCallCount++;
        return shouldStopCallCount >= 2;
      },
    } as never);

    const collectPromise = collect(q);
    // Advance timers to drain any retry backoff sleeps.
    await vi.runAllTimersAsync();
    const events = await collectPromise;

    // Exactly one turn.completed — not zero, not two.
    const terminals = events.filter((e) => e.type === 'turn.completed');
    expect(terminals).toHaveLength(1);

    // No error event — a shouldStop-triggered end is a clean stop, not an error.
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(0);

    // The second scripted turn (index 1) must never have been reached.
    expect(createCallCount).toBe(1);

    // shouldStopRound must have been consulted at least once.
    expect(shouldStopCallCount).toBeGreaterThanOrEqual(1);
  });
});
