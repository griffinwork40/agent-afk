/**
 * Cuts inside a long turn: where they land, which user messages survive them,
 * and that no cut ever separates a tool call from its result.
 */
import { describe, expect, it } from 'vitest';
import type { ContentBlockParam, MessageParam } from '@anthropic-ai/sdk/resources';
import { buildPersistentNudge } from '../../persistent/continuation.js';
import { anthropicCompactionOps } from '../anthropic-direct/compact.js';
import { repairOrphanToolUses } from '../anthropic-direct/query/repair-orphan-tool-uses.js';
import { openaiCompactionOps } from '../openai-compatible/compact.js';
import { toolImageFollowupMessage } from '../openai-compatible/loop.js';
import { applyBeforeNextRound } from '../openai-compatible/query/turn-driver.steering.js';
import type { OpenAIMessage } from '../openai-compatible/messages.js';
import { COMPACT_IN_TURN_NOTE, COMPACT_SUMMARY_HEADER, runCompactionCore, type CompactionOps } from './compaction.js';
import { findCompactionBoundary, planCompactionCut } from './compaction.boundary.js';
import { SOFT_DEADLINE_NOTE } from './soft-deadline.js';
import { roundDeliveryNotice, WIND_DOWN_NOTE } from './tool-loop-cap.js';
import { buildVitalsNote } from './vitals.js';

const BIG = 3_000;
const FULL = 0.99;

/** One provider's way of writing the same conversation. */
interface Wire<M> {
  name: string;
  ops: CompactionOps<M>;
  user(text: string): M;
  answer(text: string): M;
  /** An assistant message calling `ids` in parallel, then every result. */
  round(ids: string[], resultSize?: number): M[];
  /** What the live loop does to history in place before every request. */
  beforeRequest(messages: M[]): void;
  /** Tool-call ids in order; results are prefixed with `=`. */
  ids(messages: readonly M[]): string[];
}

const anthropic: Wire<MessageParam> = {
  name: 'anthropic-direct',
  beforeRequest: (messages) => { repairOrphanToolUses(messages); },
  ops: anthropicCompactionOps,
  user: (text) => ({ role: 'user', content: text }),
  answer: (text) => ({ role: 'assistant', content: text }),
  round: (ids, size = BIG) => [
    { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use' as const, id, name: 'bash', input: { command: id } })) },
    { role: 'user', content: ids.map((id) => ({ type: 'tool_result' as const, tool_use_id: id, content: 'x'.repeat(size) })) },
  ],
  ids: (messages) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []).flatMap((b) =>
    b.type === 'tool_use' ? [b.id] : b.type === 'tool_result' ? ['=' + b.tool_use_id] : [])),
};

const openai: Wire<OpenAIMessage> = {
  name: 'openai-compatible',
  beforeRequest: () => undefined,
  ops: openaiCompactionOps,
  user: (text) => ({ role: 'user', content: text }),
  answer: (text) => ({ role: 'assistant', content: text }),
  round: (ids, size = BIG) => [
    { role: 'assistant', content: '', tool_calls: ids.map((id) => ({ id, type: 'function' as const, function: { name: 'bash', arguments: `{"command":"${id}"}` } })) },
    ...ids.map((id) => ({ role: 'tool', tool_call_id: id, content: 'x'.repeat(size) }) as OpenAIMessage),
  ],
  ids: (messages) => messages.flatMap((m) => m.role === 'tool'
    ? ['=' + m.tool_call_id]
    : (m.tool_calls ?? []).map((c) => c.id)),
};

/** Every result must follow its call, and every call must have a result. */
function expectPaired(ids: string[]): void {
  const open = new Set<string>();
  for (const id of ids) {
    if (!id.startsWith('=')) open.add(id);
    else expect(open.delete(id.slice(1)), `result ${id} has no call before it`).toBe(true);
  }
  expect([...open], 'calls without a result').toEqual([]);
}

function suite<M>(w: Wire<M>): void {
  const compact = async (messages: M[], usedFraction = FULL) => {
    const transcripts: string[] = [];
    const result = await runCompactionCore<M>({
      messages, ops: w.ops, keepLastN: 2, usedFraction, shrinkAtFraction: 0.7,
      summarize: async (t) => { transcripts.push(t); return 'SUMMARY'; },
      isAborted: () => false,
    });
    return { result, transcript: transcripts[0] ?? '' };
  };
  const rounds = (from: number, to: number): M[] =>
    Array.from({ length: to - from }, (_, i) => w.round([`t${from + i}`])).flat();

  describe(w.name, () => {
    it('compacts one request followed by 200 tool rounds, keeping the request as the same object', async () => {
      const request = w.user('ORIGINAL OBJECTIVE');
      const messages = [request, ...rounds(0, 200), w.answer('done')];
      const before = messages.length;
      const { result, transcript } = await compact(messages);

      expect(result.compacted).toBe(true);
      expect(messages.length).toBeLessThan(before / 3);
      expect(messages[2]).toBe(request);
      expect(transcript).toContain('ORIGINAL OBJECTIVE');
      expect(w.ops.isRoundStart(messages[3]!)).toBe(true);
      expect(w.ids(messages).at(-1)).toBe('=t199');
      expectPaired(w.ids(messages));
      const preamble = w.ops.renderMessage(messages[0]!);
      expect(preamble).toContain(COMPACT_SUMMARY_HEADER);
      expect(preamble).toContain(COMPACT_IN_TURN_NOTE);
    });

    it('leaves a single turn alone while the window has room', async () => {
      const messages = [w.user('go'), ...rounds(0, 50)];
      const { result } = await compact(messages, 0.5);
      expect(result).toMatchObject({ compacted: false, reason: 'history-too-short' });
      expect(messages).toHaveLength(w.ids(messages).length + 1);
    });

    it('cuts inside the newest turn when an earlier short turn is all a turn cut would free', async () => {
      const request = w.user('second');
      const messages = [w.user('first'), w.answer('ok'), request, ...rounds(0, 40)];
      const { result } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(messages[2]).toBe(request);
      expect(w.ids(messages).length).toBeLessThan(40);
      expectPaired(w.ids(messages));
    });

    it('carries what the user typed mid-turn, in order, and drops persistent nudges', async () => {
      const request = w.user('ORIGINAL OBJECTIVE');
      const correction = w.user('use staging, not prod');
      const nudge = w.user(buildPersistentNudge(0, 60_000));
      const messages = [request, ...rounds(0, 20), correction, ...rounds(20, 40), w.answer('stopping'), nudge, ...rounds(40, 60)];
      const { result } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(messages.slice(2, 4)).toEqual([request, correction]);
      expect(messages[3]).toBe(correction);
      expect(messages).not.toContain(nudge);
      expectPaired(w.ids(messages));
    });

    it('compacts again after a second long stretch without stacking summaries', async () => {
      const request = w.user('ORIGINAL OBJECTIVE');
      const messages = [request, ...rounds(0, 100)];
      await compact(messages);
      messages.push(...rounds(100, 200));
      const { result } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(messages.filter((m) => w.ops.renderMessage(m).includes(COMPACT_SUMMARY_HEADER))).toHaveLength(1);
      expect(messages.filter((m) => m === request)).toHaveLength(1);
      expectPaired(w.ids(messages));
    });

    it('keeps the request when history repair has put a bridge before a later message', async () => {
      const request = w.user('ORIGINAL OBJECTIVE');
      const correction = w.user('use staging, not prod');
      const messages = [request, ...rounds(0, 20), correction, ...rounds(20, 60)];
      w.beforeRequest(messages);
      expect((await compact(messages)).result.compacted).toBe(true);
      expect(messages.slice(2, 4)).toEqual([request, correction]);

      // The next request bridges the two carried messages; a second pass must still keep both.
      w.beforeRequest(messages);
      messages.push(...rounds(60, 160));
      w.beforeRequest(messages);
      expect((await compact(messages)).result.compacted).toBe(true);
      expect(messages.slice(2, 4)).toEqual([request, correction]);
      expect(w.ops.isRoundStart(messages[4]!)).toBe(true);
      expect(messages.filter((m) => m === request || m === correction)).toHaveLength(2);
      expectPaired(w.ids(messages));
    });

    it('does not report success for summarizing only the previous summary', async () => {
      const messages = [w.user('ORIGINAL OBJECTIVE'), ...rounds(0, 60), w.answer('done')];
      expect((await compact(messages)).result.compacted).toBe(true);
      messages.push(w.user('NEXT'), ...rounds(60, 62), w.answer('ok'));
      w.beforeRequest(messages);
      const before = [...messages];
      const { result, transcript } = await compact(messages, 0.5);
      expect(result.compacted).toBe(false);
      expect(transcript).toBe('');
      expect(messages).toEqual(before);
    });

    it('frees the older turn when a large new message leaves only the summary before it', async () => {
      const messages = [w.user('ORIGINAL OBJECTIVE'), ...rounds(0, 60), w.answer('done')];
      await compact(messages);
      const next = w.user('p'.repeat(200_000));
      messages.push(next, w.answer('ok'));
      const { result } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(messages[2]).toBe(next);
      expect(w.ids(messages)).toEqual([]);
    });

    it('keeps the request on a later pass below the shrink threshold', async () => {
      const request = w.user('ORIGINAL OBJECTIVE');
      const correction = w.user('use staging, not prod');
      const messages = [request, ...rounds(0, 20), correction, ...rounds(20, 60), w.answer('done')];
      await compact(messages);
      messages.push(w.user('NEXT'), ...rounds(60, 70), w.answer('ok'));
      w.beforeRequest(messages);
      const before = [...messages];
      const { result, transcript } = await compact(messages, 0.5);
      expect(messages).toContain(request);
      expect(messages).toContain(correction);
      expect(w.ops.renderMessage(messages[0]!)).toContain(COMPACT_IN_TURN_NOTE);
      // Only the old summary precedes the carried messages, whether or not
      // repair put a bridge between them: there is nothing new to summarize.
      expect(result.compacted).toBe(false);
      expect(transcript).toBe('');
      expect(messages).toEqual(before);
    });

    it('frees a huge message the user cancelled before any reply', async () => {
      const correction = w.user('short correction');
      const messages = [w.user('p'.repeat(400_000)), correction, w.answer('ok')];
      w.beforeRequest(messages);
      const { result, transcript } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(transcript).toContain('pppp');
      expect(messages).toHaveLength(4);
      expect(messages[2]).toBe(correction);
      expect(w.ops.renderMessage(messages[0]!)).not.toContain(COMPACT_IN_TURN_NOTE);
    });

    it('frees a huge message cancelled after some tool rounds', async () => {
      const paste = w.user('p'.repeat(400_000));
      const correction = w.user('short correction');
      const messages = [paste, ...rounds(0, 5), correction, ...rounds(5, 10), w.answer('ok')];
      w.beforeRequest(messages);
      const { result } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(messages).not.toContain(paste);
      expect(messages[2]).toBe(correction);
      expectPaired(w.ids(messages));
    });

    it('frees cancelled messages that fill the window only together, or beside one huge round', async () => {
      const correction = w.user('short correction');
      const several = [w.user('p'.repeat(150_000)), w.user('q'.repeat(150_000)), correction, ...rounds(0, 2)];
      const besideRound = [w.user('p'.repeat(180_000)), correction, ...w.round(['huge'], 220_000)];
      for (const messages of [several, besideRound]) {
        w.beforeRequest(messages);
        expect((await compact(messages)).result.compacted).toBe(true);
        expect(messages[2]).toBe(correction);
        expectPaired(w.ids(messages));
      }
    });

    it('still carries a large request that the turn is working on', async () => {
      const request = w.user('p'.repeat(100_000));
      const messages = [w.user('hi'), w.answer('hello'), request, ...rounds(0, 60), w.answer('done')];
      const { result } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(messages[2]).toBe(request);
      expect(w.ids(messages).length).toBeLessThan(120 / 2);
      expectPaired(w.ids(messages));
    });

    it('never falls back to a cut that drops the request and frees almost nothing', async () => {
      const request = w.user('ORIGINAL OBJECTIVE');
      const messages = [
        request, ...w.round(['a'], 200), w.user('CORRECTION'), ...w.round(['b'], 200), ...w.round(['huge'], 400_000),
      ];
      const before = [...messages];
      const { result } = await compact(messages);
      expect(result.compacted).toBe(false);
      expect(messages).toEqual(before);
    });

    it('frees one oversized round that an answer follows', async () => {
      const messages = [w.user('read it'), ...w.round(['huge'], 400_000), w.answer('read')];
      const { result } = await compact(messages);
      expect(result.compacted).toBe(true);
      expect(w.ids(messages)).toEqual([]);
    });

    it('refuses a cut that frees less than a summary may cost', async () => {
      // Fixed overhead can fill the window while history itself is small.
      const messages = [w.user('go'), ...w.round(['small'], 500), w.answer('a'.repeat(6_000))];
      const { result, transcript } = await compact(messages);
      expect(result.compacted).toBe(false);
      expect(transcript).toBe('');
      expect(messages[0]).toEqual(w.user('go'));
    });

    it('reports nothing to summarize when the request itself fills the window', async () => {
      const messages = [w.user('p'.repeat(400_000)), w.answer('ok')];
      const { result } = await compact(messages);
      expect(result.compacted).toBe(false);
      expect(messages).toHaveLength(2);
    });

    it('never splits a tool pair, whatever the shape of history', () => {
      // Deterministic LCG, so a failure reproduces.
      let seed = 42;
      const next = (n: number): number => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
      for (let run = 0; run < 400; run++) {
        const messages: M[] = [w.user('start')];
        let id = 0;
        for (let step = next(25); step >= 0; step--) {
          const kind = next(8);
          if (kind === 0) messages.push(w.answer('a'), w.user(`u${step}`));
          else if (kind === 1) messages.push(w.user(`typed ${step}` + 'p'.repeat(next(3) === 0 ? 60_000 : 0)));
          else messages.push(...w.round(Array.from({ length: 1 + next(4) }, () => `c${id++}`), next(5_000)));
        }
        for (const used of [0, 0.5, 0.7, FULL]) {
          const { boundary, pinned } = planCompactionCut(messages, 1 + next(3), w.ops, used, 0.7);
          if (boundary <= 0) {
            // A full window may refuse only when dropping all but the newest turn is no help either.
            const newest = Math.max(0, findCompactionBoundary(messages, 1, w.ops));
            const older = messages.slice(0, newest).reduce((sum, m) => sum + w.ops.sizeChars(m), 0);
            if (used >= 0.7) expect(older).toBeLessThan(8_000);
            continue;
          }
          expectPaired(w.ids(messages.slice(boundary)));
          expectPaired(w.ids(messages.slice(0, boundary)));
          const older = messages.slice(0, boundary);
          expect(pinned.length).toBeLessThan(boundary);
          // Same objects, original order, user messages only.
          expect(older.filter((m) => pinned.includes(m))).toEqual(pinned);
          expect(pinned.every((m) => w.ops.isFreshUserTurn(m))).toBe(true);
        }
      }
    });
  });
}

describe('compaction cuts inside a long turn', () => {
  suite(anthropic);
  suite(openai);

  it('anthropic-direct: keeps text sent with Ctrl+B beside tool results, without the harness notes there', async () => {
    const request = anthropic.user('ORIGINAL OBJECTIVE');
    const round = (i: number, ...texts: string[]): MessageParam[] => {
      const [call, results] = anthropic.round([`t${i}`]);
      const blocks = texts.map((text) => ({ type: 'text' as const, text }));
      return [call!, { role: 'user', content: [...(results!.content as ContentBlockParam[]), ...blocks] }];
    };
    const vitals = buildVitalsNote({ turnStartedAt: Date.now() } as Parameters<typeof buildVitalsNote>[0])!;
    const notes = [vitals, roundDeliveryNotice(7, 10)!, WIND_DOWN_NOTE, SOFT_DEADLINE_NOTE];
    expect(notes.every(Boolean)).toBe(true);
    const messages = [
      request, ...round(0, ...notes), ...round(1, 'use staging, not prod', vitals),
      ...Array.from({ length: 40 }, (_, i) => round(i + 2, vitals)).flat(),
    ];
    const result = await runCompactionCore<MessageParam>({
      messages, ops: anthropicCompactionOps, keepLastN: 2, usedFraction: FULL,
      summarize: async () => 'SUMMARY', isAborted: () => false,
    });
    expect(result.compacted).toBe(true);
    expect(messages[2]).toBe(request);
    expect(messages[3]).toEqual({ role: 'user', content: [{ type: 'text', text: 'use staging, not prod' }] });
    expect(messages[4]!.role).toBe('assistant');
    expectPaired(anthropic.ids(messages));
  });

  it('anthropic-direct: drops tool screenshots from a session that started on an OpenAI model', async () => {
    const request = anthropic.user('ORIGINAL OBJECTIVE');
    const shot = (i: number, ...typed: string[]): MessageParam[] => [
      ...anthropic.round([`s${i}`], 10),
      { role: 'user', content: [
        { type: 'text', text: 'Image output from the `browser_screenshot` tool call (referenced above):' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ...typed.map((text) => ({ type: 'text' as const, text })),
      ] },
    ];
    const messages = [request, ...shot(0, 'use staging, not prod'), ...Array.from({ length: 20 }, (_, i) => shot(i + 1)).flat()];
    anthropic.beforeRequest(messages);
    const result = await runCompactionCore<MessageParam>({
      messages, ops: anthropicCompactionOps, keepLastN: 2, usedFraction: FULL,
      summarize: async () => 'SUMMARY', isAborted: () => false,
    });
    expect(result.compacted).toBe(true);
    expect(messages.slice(2, 4)).toEqual([request, { role: 'user', content: [{ type: 'text', text: 'use staging, not prod' }] }]);
    expect(anthropic.ops.isRoundStart(messages[4]!)).toBe(true);
  });

  it('openai-compatible: keeps text typed after a screenshot round', async () => {
    const request = openai.user('ORIGINAL OBJECTIVE');
    const call = { id: 's', name: 'browser_screenshot', input: {} };
    const image = toolImageFollowupMessage(
      [{ call, result: { content: 'ok', image: { mediaType: 'image/png', data: 'AAAA' } } }] as unknown as Parameters<typeof toolImageFollowupMessage>[0],
      { vision: true },
    )!;
    const messages = [request, ...openai.round(['s'], 10), image];
    applyBeforeNextRound(messages, 'use staging, not prod', undefined, undefined); // AFK_STEER_MODE=boundary
    messages.push(...Array.from({ length: 40 }, (_, i) => openai.round([`t${i}`])).flat());
    const result = await runCompactionCore<OpenAIMessage>({
      messages, ops: openaiCompactionOps, keepLastN: 2, usedFraction: FULL,
      summarize: async () => 'SUMMARY', isAborted: () => false,
    });
    expect(result.compacted).toBe(true);
    expect(messages.slice(2, 4)).toEqual([request, { role: 'user', content: 'use staging, not prod' }]);
  });

  it('openai-compatible: tells tool images and vitals lines from user messages', () => {
    const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } };
    const fresh = (text: string): boolean =>
      openaiCompactionOps.isFreshUserTurn({ role: 'user', content: [{ type: 'text', text }, image] });
    expect(fresh('Image output from my phone, what is wrong here?')).toBe(true);
    expect(fresh('Image output from the `browser_screenshot` tool call (referenced above):')).toBe(false);
    expect(fresh('Image output from 2 tool calls (a, b):')).toBe(false);
    expect(fresh('Image output from tool calls (referenced above):')).toBe(false); // resumed from the journal
    const vitals = buildVitalsNote({ turnStartedAt: Date.now() } as Parameters<typeof buildVitalsNote>[0])!;
    expect(openaiCompactionOps.isFreshUserTurn({ role: 'user', content: vitals })).toBe(false);
    expect(openaiCompactionOps.isFreshUserTurn({ role: 'user', content: `${vitals}\nuse staging` })).toBe(true);
  });

  it('openai-compatible: drops old screenshots instead of carrying them as user messages', async () => {
    const request = openai.user('check the page');
    const shot = (i: number): OpenAIMessage[] => {
      const call = { id: `s${i}`, name: 'browser_screenshot', input: {} };
      const image = toolImageFollowupMessage(
        [{ call, result: { content: 'ok', image: { mediaType: 'image/png', data: 'AAAA' } } }] as unknown as Parameters<typeof toolImageFollowupMessage>[0],
        { vision: true },
      );
      return [...openai.round([call.id], 10), image!];
    };
    const messages = [request, ...Array.from({ length: 20 }, (_, i) => shot(i)).flat(), openai.answer('fine')];
    const result = await runCompactionCore<OpenAIMessage>({
      messages, ops: openaiCompactionOps, keepLastN: 2, usedFraction: FULL,
      summarize: async () => 'SUMMARY', isAborted: () => false,
    });
    expect(result.compacted).toBe(true);
    expect(messages[2]).toBe(request);
    expect(openai.ops.isRoundStart(messages[3]!)).toBe(true);
    expect(messages.filter((m) => Array.isArray(m.content)).length).toBeLessThanOrEqual(5);
  });
});
