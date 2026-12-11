/**
 * Tests for relieveChildContextPressure (anthropic-direct loop).
 *
 * @module agent/providers/anthropic-direct/loop/context-relief.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageParam } from '@anthropic-ai/sdk/resources';
import { relieveChildContextPressure } from './context-relief.js';
import { contextLimitFor } from '../../../model-limits.js';
import type { RunTurnInput } from '../request-types.js';
import { TurnAccumulator } from './turn-accumulator.js';

afterEach(() => { vi.unstubAllEnvs(); });

// Use an unknown model name so contextLimitFor falls back to DEFAULT_CONTEXT_LIMIT
// (200_000). This avoids depending on a specific model's entry in MODEL_CONTEXT_LIMITS,
// which can change as models are added.
const MODEL = 'claude-test-relief-unit';
const LIMIT = contextLimitFor(MODEL, false); // 200_000 via DEFAULT_CONTEXT_LIMIT
const RELIEF_DEFAULT = 0.80;
const RELIEF_THRESHOLD = Math.round(LIMIT * RELIEF_DEFAULT); // 160_000

/** Build a tool_result user message with given content. */
function toolResultMsg(id: string, content: string): MessageParam {
  return {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content }],
  };
}

/** Build an assistant tool_use message. */
function toolUseMsg(id: string): MessageParam {
  return {
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'bash', input: {} }],
  };
}

/** Build a minimal RunTurnInput for testing. */
function makeInput(overrides: {
  subagentId?: string;
  messages?: MessageParam[];
  journalInvalidateFrom?: ReturnType<typeof vi.fn>;
  journalSync?: ReturnType<typeof vi.fn>;
  traceWriter?: { write: ReturnType<typeof vi.fn>; getTracePath: () => string };
}): RunTurnInput {
  const invalidateFrom = overrides.journalInvalidateFrom ?? vi.fn();
  const sync = overrides.journalSync ?? vi.fn();
  return {
    subagentId: overrides.subagentId,
    model: MODEL,
    messages: overrides.messages ?? [],
    traceWriter: overrides.traceWriter as RunTurnInput['traceWriter'],
    journalSync: { invalidateFrom, sync } as unknown as RunTurnInput['journalSync'],
    // Minimum required fields — not exercised by these tests:
    client: {} as RunTurnInput['client'],
    system: null,
    tools: null,
    toolDispatcher: {} as RunTurnInput['toolDispatcher'],
    maxTokens: 4096,
    headers: {},
    signal: new AbortController().signal,
    ctx: { sessionId: 'test-session' },
  } as unknown as RunTurnInput;
}

/** Build a TurnAccumulator with a given contextWindowTokens value. */
function makeTurn(contextWindowTokens: number): TurnAccumulator {
  const turn = new TurnAccumulator();
  turn.usage = { stopReason: null, contextWindowTokens };
  return turn;
}

// ---------------------------------------------------------------------------
// Non-child: returns false without touching journal
// ---------------------------------------------------------------------------

describe('relieveChildContextPressure — non-child', () => {
  it('returns false and touches nothing when subagentId is undefined', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    const invalidateFrom = vi.fn();
    const sync = vi.fn();
    const input = makeInput({ subagentId: undefined, journalInvalidateFrom: invalidateFrom, journalSync: sync });
    const turn = makeTurn(RELIEF_THRESHOLD);
    expect(relieveChildContextPressure(input, turn)).toBe(false);
    expect(invalidateFrom).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Relief disabled
// ---------------------------------------------------------------------------

describe('relieveChildContextPressure — relief disabled', () => {
  it('returns false when AFK_CONTEXT_RELIEF_PCT=0', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', '0');
    const input = makeInput({ subagentId: 'sub-1' });
    const turn = makeTurn(RELIEF_THRESHOLD);
    expect(relieveChildContextPressure(input, turn)).toBe(false);
  });

  it('returns false when AFK_CONTEXT_RELIEF_PCT=off', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', 'off');
    const input = makeInput({ subagentId: 'sub-1' });
    const turn = makeTurn(RELIEF_THRESHOLD);
    expect(relieveChildContextPressure(input, turn)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Child below the mark
// ---------------------------------------------------------------------------

describe('relieveChildContextPressure — child below the mark', () => {
  it('returns false when projected tokens are below the relief threshold', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // contextWindowTokens = 50_000 << RELIEF_THRESHOLD (160_000)
    // tail is undefined (empty messages), so appendedBytes = 0
    const input = makeInput({ subagentId: 'sub-1', messages: [] });
    const turn = makeTurn(50_000);
    const invalidateFrom = vi.fn();
    (input.journalSync as unknown as { invalidateFrom: typeof invalidateFrom }).invalidateFrom = invalidateFrom;
    expect(relieveChildContextPressure(input, turn)).toBe(false);
    expect(invalidateFrom).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Child at or above the mark — clears old blocks, keeps 4 most recent
// ---------------------------------------------------------------------------

describe('relieveChildContextPressure — child at or above the mark', () => {
  it('clears old tool_result blocks, keeps 4 most recent, calls invalidateFrom then sync', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);

    const messages: MessageParam[] = [];
    // 10 old large rounds (3 KB each)
    for (let i = 0; i < 10; i++) {
      messages.push(toolUseMsg(`id_old_${i}`));
      messages.push(toolResultMsg(`id_old_${i}`, 'x'.repeat(3_000)));
    }
    // 4 recent large rounds
    for (let i = 0; i < 4; i++) {
      messages.push(toolUseMsg(`id_new_${i}`));
      messages.push(toolResultMsg(`id_new_${i}`, 'y'.repeat(3_000)));
    }

    const invalidateFrom = vi.fn();
    const sync = vi.fn();
    const callOrder: string[] = [];
    const trackedInvalidate = vi.fn().mockImplementation(() => { callOrder.push('invalidateFrom'); });
    const trackedSync = vi.fn().mockImplementation(() => { callOrder.push('sync'); });

    const input = makeInput({
      subagentId: 'sub-1',
      messages,
      journalInvalidateFrom: trackedInvalidate,
      journalSync: trackedSync,
    });
    // The tail of messages is the last tool_result turn — that sets appendedBytes.
    // contextWindowTokens is set to RELIEF_THRESHOLD so projected fires.
    const turn = makeTurn(RELIEF_THRESHOLD);

    const result = relieveChildContextPressure(input, turn);
    expect(result).toBe(true);

    // invalidateFrom must be called before sync
    expect(callOrder).toEqual(['invalidateFrom', 'sync']);

    // The 4 most recent tool_result blocks must be preserved verbatim.
    const toolResultBlocks: Array<{ tool_use_id: string; content: unknown }> = [];
    for (const msg of messages) {
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if ((block as { type: string }).type === 'tool_result') {
          toolResultBlocks.push(block as { tool_use_id: string; content: unknown });
        }
      }
    }
    expect(toolResultBlocks).toHaveLength(14);

    // All tool_use_ids must be preserved.
    for (const block of toolResultBlocks) {
      expect(block.tool_use_id).toBeDefined();
    }

    // 4 most recent are intact (content still starts with 'y').
    const last4 = toolResultBlocks.slice(-4);
    for (const block of last4) {
      expect(typeof block.content === 'string' && block.content.startsWith('y')).toBe(true);
    }

    // 10 older ones are placeholders.
    const older10 = toolResultBlocks.slice(0, 10);
    for (const block of older10) {
      expect(typeof block.content === 'string' && (block.content as string).startsWith('[tool result cleared')).toBe(true);
    }
  });

  it('returns false when nothing is clearable (all small or already placeholders)', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);

    const messages: MessageParam[] = [];
    // Only small results (< 2 KB threshold) — nothing qualifies for clearing.
    for (let i = 0; i < 6; i++) {
      messages.push(toolUseMsg(`id_${i}`));
      messages.push(toolResultMsg(`id_${i}`, 'tiny'));
    }

    const invalidateFrom = vi.fn();
    const sync = vi.fn();
    const input = makeInput({
      subagentId: 'sub-1',
      messages,
      journalInvalidateFrom: invalidateFrom,
      journalSync: sync,
    });
    const turn = makeTurn(RELIEF_THRESHOLD);

    expect(relieveChildContextPressure(input, turn)).toBe(false);
    expect(invalidateFrom).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it('emits a trace event with correct metadata when relief fires', async () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);

    const messages: MessageParam[] = [];
    for (let i = 0; i < 6; i++) {
      messages.push(toolUseMsg(`id_${i}`));
      messages.push(toolResultMsg(`id_${i}`, 'x'.repeat(3_000)));
    }

    const events: unknown[] = [];
    const traceWriter = {
      write: vi.fn().mockImplementation(async (ev: unknown) => { events.push(ev); }),
      getTracePath: () => 'in-memory://trace',
    };
    const input = makeInput({
      subagentId: 'sub-1',
      messages,
      traceWriter,
    });
    const turn = makeTurn(RELIEF_THRESHOLD);

    relieveChildContextPressure(input, turn);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(events.length).toBeGreaterThan(0);
    const ev = events[0] as { payload?: { phase?: string; metadata?: { blocksCleared?: number; bytesReclaimed?: number; reliefThresholdFraction?: number } } };
    expect(ev.payload?.phase).toBe('context_pressure_relief');
    expect(typeof ev.payload?.metadata?.blocksCleared).toBe('number');
    expect((ev.payload?.metadata?.blocksCleared ?? 0) > 0).toBe(true);
    expect(ev.payload?.metadata?.reliefThresholdFraction).toBe(RELIEF_DEFAULT);
  });

  it('a second pass on already-cleared messages is a no-op (returns false)', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);

    const messages: MessageParam[] = [];
    for (let i = 0; i < 8; i++) {
      messages.push(toolUseMsg(`id_${i}`));
      messages.push(toolResultMsg(`id_${i}`, 'x'.repeat(3_000)));
    }

    const input = makeInput({ subagentId: 'sub-1', messages });
    const turn = makeTurn(RELIEF_THRESHOLD);

    // First pass clears old results.
    expect(relieveChildContextPressure(input, turn)).toBe(true);
    // Second pass: everything that qualified is already a placeholder.
    expect(relieveChildContextPressure(input, turn)).toBe(false);
  });
});


