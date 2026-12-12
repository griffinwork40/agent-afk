/**
 * Loop-level integration tests for child context relief in runTurn.
 *
 * Drives the real runTurn with scripted multi-round streams and a journal
 * spy to confirm that cleared placeholders appear in the messages sent on
 * subsequent rounds.
 *
 * @module agent/providers/anthropic-direct/loop.context-relief.test
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { MessageParam, RawMessageStreamEvent } from '@anthropic-ai/sdk/resources';
import { runTurn } from './loop.js';
import { JournalSync } from '../../journal/sync.js';
import { anthropicJournalAdapter } from './journal-adapter.js';
import { contextLimitFor } from '../../model-limits.js';
import {
  collect,
  ctx,
  makeTextStream,
  makeClient,
  makeDispatcher,
} from './loop.test-helpers.js';
// makeTextStream is used in makeMultiRoundFactory's final-round branch.
void makeTextStream;

afterEach(() => { vi.unstubAllEnvs(); });

// Large payload: 3 KB of ASCII text, well above the 2 KB microcompact threshold.
const LARGE = 'x'.repeat(3_000);

// Use an unknown model name so contextLimitFor falls back to DEFAULT_CONTEXT_LIMIT (200_000).
const LOOP_MODEL = 'claude-test-relief-loop';
const LOOP_LIMIT = contextLimitFor(LOOP_MODEL, false); // 200_000
const RELIEF_THRESHOLD_TOKENS = Math.round(LOOP_LIMIT * 0.80); // 160_000

/**
 * Build a stream factory that serves N tool-use rounds (each with one tool
 * call) followed by a final end_turn text round. The message_start usage on
 * each tool round reports contextWindowTokens at or above the relief threshold
 * so relief fires after the first round.
 */
function makeMultiRoundFactory(
  rounds: number,
  contextTokens: number,
): () => AsyncIterable<RawMessageStreamEvent> {
  let call = 0;
  return (): AsyncIterable<RawMessageStreamEvent> => {
    const idx = call++;
    if (idx < rounds) {
      // Tool-use round with high context usage reported in message_start.
      const events: RawMessageStreamEvent[] = [
        {
          type: 'message_start',
          message: {
            id: `msg_r${idx}`,
            type: 'message',
            role: 'assistant',
            content: [],
            model: LOOP_MODEL,
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: contextTokens,
              output_tokens: 20,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        } as unknown as RawMessageStreamEvent,
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: `toolu_r${idx}`, name: 'bash', input: {} },
        } as unknown as RawMessageStreamEvent,
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        } as unknown as RawMessageStreamEvent,
        { type: 'content_block_stop', index: 0 } as unknown as RawMessageStreamEvent,
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: 20 },
        } as unknown as RawMessageStreamEvent,
        { type: 'message_stop' } as unknown as RawMessageStreamEvent,
      ];
      return (async function* () { for (const e of events) yield e; })();
    }
    // Final end_turn text round.
    return (async function* () {
      for (const e of makeTextStream('Done', 'end_turn')) yield e;
    })();
  };
}

// ---------------------------------------------------------------------------
// Helper: build a minimal journalSync spy
// ---------------------------------------------------------------------------

function makeJournalSync(): {
  journalSync: JournalSync<MessageParam>;
  invalidateFromCalls: number[];
  syncSnapshots: MessageParam[][];
} {
  const journalSync = new JournalSync<MessageParam>(undefined, anthropicJournalAdapter);
  const invalidateFromCalls: number[] = [];
  const syncSnapshots: MessageParam[][] = [];

  vi.spyOn(journalSync, 'invalidateFrom').mockImplementation((idx: number) => {
    invalidateFromCalls.push(idx);
  });
  vi.spyOn(journalSync, 'sync').mockImplementation((msgs: MessageParam[]) => {
    syncSnapshots.push(structuredClone(msgs));
  });

  return { journalSync, invalidateFromCalls, syncSnapshots };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('runTurn — child context relief (loop level)', () => {
  beforeEach(() => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
  });

  it('child: placeholders appear in subsequent requests after relief fires', async () => {
    // 6 tool rounds, each reporting contextWindowTokens at the relief threshold.
    // After round 1 the usage is at RELIEF_THRESHOLD_TOKENS; relief fires and
    // clears old tool results before the next openRound call.
    const ROUNDS = 6;
    const factory = makeMultiRoundFactory(ROUNDS, RELIEF_THRESHOLD_TOKENS);

    // Capture every messages array sent to messages.create.
    const requestMessages: MessageParam[][] = [];
    const client = {
      messages: {
        create: vi.fn().mockImplementation(() => {
          const stream = factory();
          return Promise.resolve(stream);
        }),
      },
    };

    // Spy to capture the messages argument on each create call.
    const origCreate = client.messages.create;
    client.messages.create = vi.fn().mockImplementation((params: { messages: MessageParam[] }) => {
      requestMessages.push(structuredClone(params.messages));
      return origCreate(params as Parameters<typeof origCreate>[0]);
    });

    const messages: MessageParam[] = [
      { role: 'user', content: 'run the task' },
    ];

    const dispatcher = makeDispatcher(async () => ({
      content: LARGE,
      isError: false,
    }));

    const { journalSync } = makeJournalSync();

    await collect(runTurn({
      client,
      messages,
      system: null,
      tools: [{ name: 'bash', description: 'd', input_schema: { type: 'object' } }],
      toolDispatcher: dispatcher,
      model: LOOP_MODEL,
      maxTokens: 4096,
      headers: {},
      signal: new AbortController().signal,
      ctx,
      subagentId: 'sub-child-1', // marks this as a child
      journalSync,
    }));

    // After at least 2 rounds the second (and later) requests should contain
    // placeholder text in some tool_result blocks — the old results were cleared.
    // Collect all tool_result contents from request 2 onwards.
    const placeholderPattern = /\[tool result cleared/;
    let foundPlaceholder = false;
    for (let i = 2; i < requestMessages.length; i++) {
      const req = requestMessages[i] ?? [];
      for (const msg of req) {
        if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
        for (const block of msg.content) {
          const b = block as { type: string; content?: unknown };
          if (b.type !== 'tool_result') continue;
          const c = b.content;
          if (typeof c === 'string' && placeholderPattern.test(c)) {
            foundPlaceholder = true;
          }
        }
      }
    }
    expect(foundPlaceholder).toBe(true);

    // The turn must complete normally.
    const finalMsg = messages.at(-1);
    expect(finalMsg?.role).toBe('assistant');
  });

  it('top-level session (no subagentId): no placeholders in any request', async () => {
    const ROUNDS = 6;
    const factory = makeMultiRoundFactory(ROUNDS, RELIEF_THRESHOLD_TOKENS);

    const requestMessages: MessageParam[][] = [];
    const client = {
      messages: {
        create: vi.fn().mockImplementation((params: { messages: MessageParam[] }) => {
          requestMessages.push(structuredClone(params.messages));
          return Promise.resolve(factory());
        }),
      },
    };

    const messages: MessageParam[] = [
      { role: 'user', content: 'run the task' },
    ];

    const dispatcher = makeDispatcher(async () => ({
      content: LARGE,
      isError: false,
    }));

    await collect(runTurn({
      client,
      messages,
      system: null,
      tools: [{ name: 'bash', description: 'd', input_schema: { type: 'object' } }],
      toolDispatcher: dispatcher,
      model: LOOP_MODEL,
      maxTokens: 4096,
      headers: {},
      signal: new AbortController().signal,
      ctx,
      // No subagentId — top-level session.
    }));

    const placeholderPattern = /\[tool result cleared/;
    for (const req of requestMessages) {
      for (const msg of req) {
        if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
        for (const block of msg.content) {
          const b = block as { type: string; content?: unknown };
          if (b.type !== 'tool_result') continue;
          const c = b.content;
          if (typeof c === 'string') {
            expect(placeholderPattern.test(c)).toBe(false);
          }
        }
      }
    }
  });
});
