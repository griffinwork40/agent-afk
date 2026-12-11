/**
 * Tests for relieveChildContextPressure — the child-only mid-turn relief helper.
 *
 * @module agent/providers/openai-compatible/query/context-pressure.relief.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { relieveChildContextPressure } from './context-pressure.js';
import { OpenAIJournalWiring } from './journal-wiring.js';
import type { TurnDriverContext } from './turn-driver.js';
import type { ProviderCompactResult } from '../../../provider.js';

afterEach(() => { vi.unstubAllEnvs(); });

/** Build a large ASCII string (~1 byte/char). */
function largePayload(bytes: number): string {
  return 'x'.repeat(bytes);
}

type JournalStub = {
  microcompactFallback: ReturnType<typeof vi.fn>;
  sync: ReturnType<typeof vi.fn>;
};

/**
 * Build a minimal TurnDriverContext for testing relieveChildContextPressure.
 * parentSessionId / subagentToolOutputCapBytes are the fork signals read by
 * isForkedChildSession(); with neither set the session is top-level.
 */
function makeCtx(overrides: {
  parentSessionId?: string;
  subagentToolOutputCapBytes?: number;
  source?: 'chatgpt-oauth' | 'api-key';
  lastUsageTokens?: number;
  priorTurns?: Array<{ role: string; content: string; tool_call_id?: string }>;
  model?: string;
  journal?: JournalStub;
}): { ctx: TurnDriverContext; journal: JournalStub } {
  const {
    parentSessionId,
    subagentToolOutputCapBytes,
    source = 'chatgpt-oauth',
    lastUsageTokens = 0,
    priorTurns = [],
    model = 'gpt-4o-mini',
  } = overrides;
  const journal: JournalStub = overrides.journal ?? {
    microcompactFallback: vi.fn().mockReturnValue(null),
    sync: vi.fn(),
  };
  const ctx: TurnDriverContext = {
    opts: {
      config: { parentSessionId, subagentToolOutputCapBytes } as never,
      auth: { apiKey: 'tok', source, accountId: 'acct_test', last4: 'test' } as never,
    },
    currentModel: model,
    lastUsage: lastUsageTokens > 0 ? { contextWindowTokens: lastUsageTokens } : null,
    priorTurns: priorTurns as never,
    traceWriter: undefined,
    abort: {} as never,
    toolDispatcher: undefined,
    journal: journal as never,
    initSessionId: 'test-session',
    currentPermissionMode: 'default',
    closed: false,
    beforeNextRound: undefined,
    beforeTurnEnd: undefined,
    wireMode: 'default' as never,
    useOpenAIPricing: false,
    client: {} as never,
    fastTier: {} as never,
    activeOpenAITools: () => undefined,
  } as unknown as TurnDriverContext;
  return { ctx, journal };
}

// gpt-4o-mini contextLimitFor(subscriptionPath=true) = 128_000
// 80% of 128_000 = 102_400 tokens (default relief threshold)
const LIMIT = 128_000;
const RELIEF_DEFAULT = 0.80;
const RELIEF_THRESHOLD = Math.round(LIMIT * RELIEF_DEFAULT); // 102_400

describe('relieveChildContextPressure — non-child session', () => {
  it('returns false without calling journal when session is not a child', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // No fork signal => isForkedChildSession returns false
    const { ctx, journal } = makeCtx({ lastUsageTokens: 120_000 });
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(journal.microcompactFallback).not.toHaveBeenCalled();
  });
});

describe('relieveChildContextPressure — relief disabled', () => {
  it('returns false when AFK_CONTEXT_RELIEF_PCT=0', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', '0');
    const { ctx, journal } = makeCtx({ parentSessionId: 'parent-1', lastUsageTokens: 120_000 });
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(journal.microcompactFallback).not.toHaveBeenCalled();
  });

  it('returns false when AFK_CONTEXT_RELIEF_PCT=off', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', 'off');
    const { ctx, journal } = makeCtx({ parentSessionId: 'parent-1', lastUsageTokens: 120_000 });
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(journal.microcompactFallback).not.toHaveBeenCalled();
  });

  it('returns false when AFK_CONTEXT_RELIEF_PCT=false', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', 'false');
    const { ctx, journal } = makeCtx({ parentSessionId: 'parent-1', lastUsageTokens: 120_000 });
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(journal.microcompactFallback).not.toHaveBeenCalled();
  });

  it('returns false when AFK_CONTEXT_RELIEF_PCT=no', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', 'no');
    const { ctx, journal } = makeCtx({ parentSessionId: 'parent-1', lastUsageTokens: 120_000 });
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(journal.microcompactFallback).not.toHaveBeenCalled();
  });
});

describe('relieveChildContextPressure — child below the mark', () => {
  it('returns false when projected tokens are below the relief threshold', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // 50_000 << RELIEF_THRESHOLD (102_400) for gpt-4o-mini subscription route
    const { ctx, journal } = makeCtx({
      parentSessionId: 'parent-1',
      lastUsageTokens: 50_000,
      priorTurns: [{ role: 'user', content: 'small' }],
    });
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(journal.microcompactFallback).not.toHaveBeenCalled();
  });

  it('returns false one token below the threshold and fires exactly at it', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // An empty appended slice serializes to "[]" (2 bytes), which projects to
    // +1 token (ceil(2/3)); subtract it so the projection lands on the mark.
    const below = makeCtx({ parentSessionId: 'parent-1', lastUsageTokens: RELIEF_THRESHOLD - 2, priorTurns: [] });
    expect(relieveChildContextPressure(below.ctx, 0)).toBe(false);
    expect(below.journal.microcompactFallback).not.toHaveBeenCalled();
    const at = makeCtx({ parentSessionId: 'parent-1', lastUsageTokens: RELIEF_THRESHOLD - 1, priorTurns: [] });
    relieveChildContextPressure(at.ctx, 0);
    expect(at.journal.microcompactFallback).toHaveBeenCalledOnce();
  });
});

describe('relieveChildContextPressure — skill-forked child (no parentSessionId)', () => {
  it('treats subagentToolOutputCapBytes alone as the fork signal', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // Skill forks under a stub parent, and every subagent they dispatch, carry
    // no parentSessionId; forkSubagent stamps only the output cap on them.
    const { ctx, journal } = makeCtx({ subagentToolOutputCapBytes: 100_000, lastUsageTokens: RELIEF_THRESHOLD });
    relieveChildContextPressure(ctx, 0);
    expect(journal.microcompactFallback).toHaveBeenCalledOnce();
  });
});

describe('relieveChildContextPressure — child at or above the mark', () => {
  it('calls microcompactFallback once and returns true when it clears blocks', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    const mcResult: ProviderCompactResult = {
      compacted: false,
      reason: 'microcompacted',
      messagesBefore: 5,
      messagesAfter: 5,
      microcompaction: { blocksCleared: 3, bytesReclaimed: 15_000 },
    };
    const journal: JournalStub = {
      microcompactFallback: vi.fn().mockReturnValue(mcResult),
      sync: vi.fn(),
    };
    // last=RELIEF_THRESHOLD, appended=0 => projected=RELIEF_THRESHOLD >= threshold => fires
    const { ctx } = makeCtx({
      parentSessionId: 'parent-1',
      lastUsageTokens: RELIEF_THRESHOLD,
      priorTurns: [],
      journal,
    });
    expect(relieveChildContextPressure(ctx, 0)).toBe(true);
    expect(journal.microcompactFallback).toHaveBeenCalledOnce();
  });

  it('returns false when microcompactFallback returns null (nothing qualified)', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    const journal: JournalStub = {
      microcompactFallback: vi.fn().mockReturnValue(null),
      sync: vi.fn(),
    };
    const { ctx } = makeCtx({
      parentSessionId: 'parent-1',
      lastUsageTokens: RELIEF_THRESHOLD,
      priorTurns: [],
      journal,
    });
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(journal.microcompactFallback).toHaveBeenCalledOnce();
  });

  it('emits a trace event with correct metadata when relief fires', async () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    const mcResult: ProviderCompactResult = {
      compacted: false,
      reason: 'microcompacted',
      messagesBefore: 4,
      messagesAfter: 4,
      microcompaction: { blocksCleared: 2, bytesReclaimed: 8_000 },
    };
    const journal: JournalStub = {
      microcompactFallback: vi.fn().mockReturnValue(mcResult),
      sync: vi.fn(),
    };
    const events: unknown[] = [];
    const traceWriter = {
      write: async (ev: unknown) => { events.push(ev); },
      getTracePath: () => 'in-memory://trace',
    };
    const { ctx } = makeCtx({
      parentSessionId: 'parent-1',
      lastUsageTokens: RELIEF_THRESHOLD,
      priorTurns: [],
      journal,
    });
    // Attach the trace writer
    (ctx as unknown as Record<string, unknown>)['traceWriter'] = traceWriter;

    relieveChildContextPressure(ctx, 0);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(events.length).toBeGreaterThan(0);
    const ev = events[0] as { payload?: { phase?: string; metadata?: { blocksCleared?: number; bytesReclaimed?: number; reliefThresholdFraction?: number; reliefThresholdTokens?: number } } };
    expect(ev.payload?.phase).toBe('context_pressure_relief');
    expect(ev.payload?.metadata?.blocksCleared).toBe(2);
    expect(ev.payload?.metadata?.bytesReclaimed).toBe(8_000);
    expect(ev.payload?.metadata?.reliefThresholdFraction).toBe(RELIEF_DEFAULT);
    expect(ev.payload?.metadata?.reliefThresholdTokens).toBe(RELIEF_THRESHOLD);
  });
});

describe('relieveChildContextPressure — real journal integration', () => {
  it('shrinks history, keeps 4 most recent tool results, preserves tool_call_id on all messages', () => {
    vi.stubEnv('AFK_CONTEXT_RELIEF_PCT', undefined);
    // Build a child history with 14 large tool results (3 KB each). The pass
    // clears results >= 2 KB except the 4 most recent, so the recent ones must
    // survive on recency alone, not because they are small.
    const makeToolMsg = (id: string, content: string) => ({
      role: 'tool' as const,
      tool_call_id: id,
      content,
    });
    const makeAssistantMsg = (id: string) => ({
      role: 'assistant' as const,
      content: null,
      tool_calls: [{ id, type: 'function' as const, function: { name: 'bash', arguments: '{}' } }],
    });

    const turns: unknown[] = [];
    // 10 old large rounds (each ~3 KB result)
    for (let i = 0; i < 10; i++) {
      turns.push(makeAssistantMsg(`call_old_${i}`));
      turns.push(makeToolMsg(`call_old_${i}`, 'x'.repeat(3_000)));
    }
    // 4 recent rounds, also large (above the 2 KB threshold)
    const recent = (i: number): string => `recent result ${i} ` + 'y'.repeat(3_000);
    for (let i = 0; i < 4; i++) {
      turns.push(makeAssistantMsg(`call_new_${i}`));
      turns.push(makeToolMsg(`call_new_${i}`, recent(i)));
    }

    const serializedBefore = JSON.stringify(turns);
    const bytesBefore = Buffer.byteLength(serializedBefore);

    // Wire a real OpenAIJournalWiring (no journal config = journalSync disabled)
    const wiring = new OpenAIJournalWiring({ parentSessionId: 'parent-1' } as never);

    const ctx = {
      opts: {
        config: { parentSessionId: 'parent-1' } as never,
        auth: { source: 'chatgpt-oauth' } as never,
      },
      currentModel: 'gpt-4o-mini',
      // Set lastUsage high so relief fires: 120_000 > 102_400 (80% of 128_000)
      lastUsage: { contextWindowTokens: 120_000 },
      priorTurns: turns as never,
      traceWriter: undefined,
      journal: wiring,
    } as unknown as TurnDriverContext;

    const result = relieveChildContextPressure(ctx, 0);
    expect(result).toBe(true);

    const bytesAfter = Buffer.byteLength(JSON.stringify(turns));
    expect(bytesAfter).toBeLessThan(bytesBefore);

    // All tool messages must retain their tool_call_id
    const toolMsgs = (turns as Array<{ role: string; tool_call_id?: string }>)
      .filter(m => m.role === 'tool');
    for (const m of toolMsgs) {
      expect(m.tool_call_id).toBeDefined();
    }

    // The 4 most recent tool results must still have their original content
    const toolContents = (turns as Array<{ role: string; content: string }>)
      .filter(m => m.role === 'tool')
      .map(m => m.content);
    const last4 = toolContents.slice(-4);
    for (let i = 0; i < 4; i++) {
      expect(last4[i]).toBe(recent(i));
    }
    // The 10 older results are placeholders now, and a second pass is a no-op.
    for (const content of toolContents.slice(0, 10)) {
      expect(content.startsWith('[tool result cleared to reclaim context')).toBe(true);
    }
    expect(relieveChildContextPressure(ctx, 0)).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(turns))).toBe(bytesAfter);
  });
});
