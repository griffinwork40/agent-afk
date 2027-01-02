/**
 * After a cut inside a turn, rewinding to one of the carried user messages must
 * stop the summary from passing the withdrawn instructions on. Runs the real
 * compaction core and both providers' rewind handlers.
 */
import { describe, expect, it } from 'vitest';
import type { MessageParam } from '@anthropic-ai/sdk/resources';
import { anthropicCompactionOps } from '../anthropic-direct/compact.js';
import { repairOrphanToolUses } from '../anthropic-direct/query/repair-orphan-tool-uses.js';
import { rewindConversationHistory, type RewindHandlerDeps } from '../anthropic-direct/query/rewind-conversation.js';
import { openaiCompactionOps } from '../openai-compatible/compact.js';
import { rewindOpenAIConversation } from '../openai-compatible/query/rewind-conversation.js';
import type { AbortCoordinator } from './abort-coordinator.js';
import {
  COMPACT_IN_TURN_NOTE, COMPACT_PARTLY_WITHDRAWN_NOTE, COMPACT_WITHDRAWN_NOTE, runCompactionCore, type CompactionOps,
} from './compaction.js';

interface Msg { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }
interface Wire { ops: CompactionOps<Msg>; round(id: string): Msg[]; rewind(messages: Msg[], index: number): { rewound: boolean } }

const abort = { isIdle: () => true } as unknown as AbortCoordinator;
const output = 'x'.repeat(3_000);

const anthropic: Wire = {
  ops: anthropicCompactionOps as unknown as CompactionOps<Msg>,
  round: (id) => [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output }] },
  ],
  rewind: (messages, index) =>
    rewindConversationHistory({ state: { messages, closed: false, journalSync: { sync: () => undefined } }, abort } as unknown as RewindHandlerDeps, index),
};
const openai: Wire = {
  ops: openaiCompactionOps as unknown as CompactionOps<Msg>,
  round: (id) => [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: output },
  ],
  rewind: (messages, index) =>
    rewindOpenAIConversation(messages as unknown as Parameters<typeof rewindOpenAIConversation>[0], abort, false, index),
};

describe.each([['anthropic-direct', anthropic], ['openai-compatible', openai]] as const)('%s: rewind after an in-turn cut', (_name, w) => {
  const rounds = (from: number, to: number): Msg[] =>
    Array.from({ length: to - from }, (_, i) => w.round(`t${from + i}`)).flat();

  /** `[summary, ack, request, correction, ...recent rounds]` */
  async function compacted(): Promise<Msg[]> {
    const messages: Msg[] = [
      { role: 'user', content: 'REQUEST' }, ...rounds(0, 20),
      { role: 'user', content: 'CORRECTION' }, ...rounds(20, 60),
    ];
    const result = await runCompactionCore<Msg>({
      messages, ops: w.ops, keepLastN: 2, usedFraction: 0.99, summarize: async () => 'SUMMARY', isAborted: () => false,
    });
    expect(result.compacted).toBe(true);
    expect(messages.slice(2, 4).map((m) => m.content)).toEqual(['REQUEST', 'CORRECTION']);
    return messages;
  }
  const notes = (messages: Msg[]): string[] => {
    const text = JSON.stringify(messages[0]!.content);
    return [COMPACT_IN_TURN_NOTE, COMPACT_PARTLY_WITHDRAWN_NOTE, COMPACT_WITHDRAWN_NOTE].filter((n) => text.includes(n));
  };

  it('to the correction: the request stands, later instructions are withdrawn', async () => {
    const messages = await compacted();
    const before = messages[0];
    expect(w.rewind(messages, 3)).toMatchObject({ rewound: true });
    expect(messages).toHaveLength(3);
    expect(messages[2]!.content).toBe('REQUEST');
    expect(notes(messages)).toEqual([COMPACT_PARTLY_WITHDRAWN_NOTE]);
    expect(messages[0]).not.toBe(before);
  });

  it('to the request, directly or after the correction: everything is withdrawn', async () => {
    const direct = await compacted();
    w.rewind(direct, 2);
    expect(notes(direct)).toEqual([COMPACT_WITHDRAWN_NOTE]);

    const stepwise = await compacted();
    w.rewind(stepwise, 3);
    w.rewind(stepwise, 2);
    expect(notes(stepwise)).toEqual([COMPACT_WITHDRAWN_NOTE]);
  });

  it('to the correction, after history repair has put bridges between user messages', async () => {
    const messages = await compacted();
    if (w === anthropic) repairOrphanToolUses(messages as unknown as MessageParam[]);
    const index = messages.findIndex((m) => m.content === 'CORRECTION');
    expect(w.rewind(messages, index)).toMatchObject({ rewound: true });
    expect(messages.some((m) => m.content === 'REQUEST')).toBe(true);
    expect(notes(messages)).toEqual([COMPACT_PARTLY_WITHDRAWN_NOTE]);
  });

  it('handles a summary stored as text blocks, as after a resume', async () => {
    const messages = await compacted();
    messages[0] = { ...messages[0]!, content: [{ type: 'text', text: messages[0]!.content }] };
    w.rewind(messages, 3);
    expect(notes(messages)).toEqual([COMPACT_PARTLY_WITHDRAWN_NOTE]);
  });

  it('to a later turn: the summary still applies and is left alone', async () => {
    const messages = await compacted();
    messages.push({ role: 'assistant', content: 'done' }, { role: 'user', content: 'LATER' });
    const before = messages[0];
    expect(w.rewind(messages, messages.length - 1)).toMatchObject({ rewound: true });
    expect(messages[0]).toBe(before);
  });
});
