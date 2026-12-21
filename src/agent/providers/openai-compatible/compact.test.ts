/**
 * OpenAI-compatible compaction tests: the message-representation ops and the
 * `compactOpenAIHistory` handler (bail paths + successful in-place splice),
 * driven by a stubbed summarizer so no network is touched.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  compactOpenAIHistory,
  isFreshUserTurn,
  openaiCompactionOps,
  type CompactOpenAIHistoryDeps,
} from './compact.js';
import { COMPACT_ACK_TEXT, COMPACT_SUMMARY_HEADER, isMicrocompactPlaceholder } from '../shared/compaction.js';
import type { OpenAIMessage } from './messages.js';
import {
  TRUNCATION_RECOVERY_PREFIX,
  truncationRecoveryMessage,
} from '../shared/truncation-recovery.js';

describe('openai isFreshUserTurn', () => {
  it('is true only for role:user', () => {
    expect(isFreshUserTurn({ role: 'user', content: 'hi' })).toBe(true);
    expect(isFreshUserTurn({ role: 'assistant', content: 'hi' })).toBe(false);
    expect(isFreshUserTurn({ role: 'tool', content: 'r', tool_call_id: 'c' })).toBe(false);
    expect(isFreshUserTurn({ role: 'system', content: 'sys' })).toBe(false);
  });

  it('returns false for a synthetic truncation-recovery message (item 1 — #5933)', () => {
    // Recovery messages carry role:'user' so the loop can feed them back into
    // history, but must not count as compaction boundaries.
    const recovery = truncationRecoveryMessage(['bash'], 2048);
    expect(recovery.startsWith(TRUNCATION_RECOVERY_PREFIX)).toBe(true);
    expect(isFreshUserTurn({ role: 'user', content: recovery })).toBe(false);
    // no-name (hidden call) variant
    expect(isFreshUserTurn({ role: 'user', content: truncationRecoveryMessage([]) })).toBe(false);
    // normal user messages are not affected
    expect(isFreshUserTurn({ role: 'user', content: 'hello' })).toBe(true);
  });
});

describe('openaiCompactionOps.renderMessage', () => {
  it('excerpts long tool results head-and-tail with an elision marker', () => {
    const long = 'HEAD-START ' + 'm'.repeat(10_000) + ' Error: final failure line';
    const r = openaiCompactionOps.renderMessage({ role: 'tool', content: long, tool_call_id: 'c' });
    expect(r).toContain('HEAD-START');
    expect(r).toContain('Error: final failure line');
    expect(r).toContain('chars elided');
    expect(r.length).toBeLessThan(2_000);
  });
  it('renders assistant tool_calls as [tool call: NAME args]', () => {
    const msg = {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'grep', arguments: '{"q":"foo"}' } }],
    } as unknown as OpenAIMessage;
    const rendered = openaiCompactionOps.renderMessage(msg);
    expect(rendered).toContain('[tool call: grep {"q":"foo"}]');
  });
  it('labels tool-result messages and flattens image parts', () => {
    expect(openaiCompactionOps.renderMessage({ role: 'tool', content: 'matched 3', tool_call_id: 'c' })).toContain(
      'Tool result:',
    );
    const vision: OpenAIMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'data:...' } },
      ],
    };
    const r = openaiCompactionOps.renderMessage(vision);
    expect(r).toContain('look');
    expect(r).toContain('[image]');
  });

  it('preserves boundaries between multipart tool-result text parts (B1 regression)', () => {
    // 'Exit code: 1' and '0 tests passed' must NOT merge into 'Exit code: 10 tests passed'.
    const msg: OpenAIMessage = {
      role: 'tool',
      tool_call_id: 'c',
      content: [
        { type: 'text', text: 'Exit code: 1' },
        { type: 'text', text: '0 tests passed' },
      ],
    };
    const r = openaiCompactionOps.renderMessage(msg);
    expect(r).toContain('Exit code: 1');
    expect(r).toContain('0 tests passed');
    // The two parts must be separated — the joined text must NOT contain the
    // concatenated token 'Exit code: 10 tests passed'.
    expect(r).not.toContain('Exit code: 10 tests passed');
  });

  it('renders [image] placeholder for image parts in tool-array content (N1 regression)', () => {
    const msg: OpenAIMessage = {
      role: 'tool',
      tool_call_id: 'c',
      content: [
        { type: 'text', text: 'some text' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
      ],
    };
    const r = openaiCompactionOps.renderMessage(msg);
    expect(r).toContain('some text');
    expect(r).toContain('[image]');
    // Exactly one placeholder for exactly one image part.
    expect((r.match(/\[image\]/g) ?? []).length).toBe(1);
  });

  it('renders one [image] placeholder per image part (count)', () => {
    const msg: OpenAIMessage = {
      role: 'tool',
      tool_call_id: 'c',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,a' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,b' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,c' } },
      ],
    };
    const r = openaiCompactionOps.renderMessage(msg);
    expect((r.match(/\[image\]/g) ?? []).length).toBe(3);
  });

  it('renders a non-empty result for an image-only tool message', () => {
    // A tool message whose content is a single image part must not render as
    // an empty string — the [image] placeholder must be present.
    const msg: OpenAIMessage = {
      role: 'tool',
      tool_call_id: 'c',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }],
    };
    const r = openaiCompactionOps.renderMessage(msg);
    expect(r).toContain('[image]');
    expect(r.trim()).not.toBe('');
  });


  it('joins multi-part tool content and excerpts once (not N × TOOL_RESULT_EXCERPT_CHARS)', () => {
    // Build a tool message with two text parts each just under the excerpt
    // threshold. If excerpted separately each would pass through whole, giving
    // ~3,000 chars total. Joined they exceed the threshold so the result must
    // be capped to roughly TOOL_RESULT_EXCERPT_CHARS characters.
    const half = 'A'.repeat(1_400) + ' TAIL';
    const msg: OpenAIMessage = {
      role: 'tool',
      tool_call_id: 'x',
      content: [
        { type: 'text', text: half },
        { type: 'text', text: half },
      ],
    };
    const rendered = openaiCompactionOps.renderMessage(msg);
    // The two halves joined are ~2,810 chars which exceeds TOOL_RESULT_EXCERPT_CHARS
    // (1,500), so the renderer must elide and the output must be well under 3,000.
    expect(rendered.length).toBeLessThan(2_500);
    expect(rendered).toContain('chars elided');
    // The tail sentinel from the second part must survive (it sits at the end
    // of the joined string, which is preserved by excerptHeadTail).
    expect(rendered).toContain('TAIL');
  });
});

/** History with `n` fresh user turns interleaved with assistant replies. */
function history(): OpenAIMessage[] {
  return [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'u3' },
  ];
}

function deps(over: Partial<CompactOpenAIHistoryDeps> = {}): CompactOpenAIHistoryDeps {
  return {
    priorTurns: history(),
    summarize: async () => 'COMPRESSED',
    isClosed: false,
    isIdle: true,
    beginAbort: () => new AbortController(),
    clearAbort: () => {},
    ...over,
  };
}

/**
 * History with a complete tool round BEFORE the keep window and another INSIDE
 * it. Fresh user turns (role:'user') sit at indices 0, 3, 6 → keepLastN=2 lands
 * the boundary on u2 (index 3), so the first round (t1) is summarized away and
 * the second round (t2) must survive intact in the kept tail.
 */
function historyWithToolRounds(): OpenAIMessage[] {
  return [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'grep', arguments: '{}' } }] },
    { role: 'tool', content: 'result-1', tool_call_id: 't1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't2', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', content: 'result-2', tool_call_id: 't2' },
    { role: 'user', content: 'u3' },
  ] as unknown as OpenAIMessage[];
}

describe('compactOpenAIHistory', () => {
  it('summarizes older turns and splices the preamble in place', async () => {
    const d = deps();
    const summarize = vi.fn(async () => 'COMPRESSED');
    const result = await compactOpenAIHistory({ ...d, summarize });
    expect(result.compacted).toBe(true);
    expect(summarize).toHaveBeenCalledTimes(1);
    // keepLastN defaults to 2 → boundary at u2 (index 2). New history:
    // [user(summary), assistant(ack), u2, a2, u3]
    expect(d.priorTurns[0]?.role).toBe('user');
    expect(d.priorTurns[0]?.content).toContain(COMPACT_SUMMARY_HEADER);
    expect(d.priorTurns[0]?.content).toContain('COMPRESSED');
    expect(d.priorTurns[1]?.content).toBe(COMPACT_ACK_TEXT);
    expect(d.priorTurns[2]?.content).toBe('u2');
    expect(d.priorTurns).toHaveLength(5);
  });

  it('passes an abort signal to the summarizer', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    await compactOpenAIHistory(
      deps({
        beginAbort: () => controller,
        summarize: async (_t, signal) => {
          seen = signal;
          return 'S';
        },
      }),
    );
    expect(seen).toBe(controller.signal);
  });

  it('bails session-closed', async () => {
    const d = deps({ isClosed: true });
    const before = [...d.priorTurns];
    const result = await compactOpenAIHistory(d);
    expect(result).toMatchObject({ compacted: false, reason: 'session-closed' });
    expect(d.priorTurns).toEqual(before);
  });

  it('bails turn-in-flight when not idle', async () => {
    const result = await compactOpenAIHistory(deps({ isIdle: false }));
    expect(result).toMatchObject({ compacted: false, reason: 'turn-in-flight' });
  });

  it('no-ops history-too-short on a short session (never calls summarize)', async () => {
    const summarize = vi.fn(async () => 'S');
    const result = await compactOpenAIHistory({
      ...deps({ priorTurns: [{ role: 'user', content: 'only one' }] }),
      summarize,
    });
    expect(result).toMatchObject({ compacted: false, reason: 'history-too-short' });
    expect(summarize).not.toHaveBeenCalled();
  });

  it('refuses an empty summary (history untouched)', async () => {
    const d = deps({ summarize: async () => '  ' });
    const before = [...d.priorTurns];
    const result = await compactOpenAIHistory(d);
    expect(result).toMatchObject({ compacted: false, reason: 'empty-summary' });
    expect(d.priorTurns).toEqual(before);
  });

  it('releases the abort scope after completion', async () => {
    const clearAbort = vi.fn();
    await compactOpenAIHistory(deps({ clearAbort }));
    expect(clearAbort).toHaveBeenCalledTimes(1);
  });

  it('never splits a tool round: drops complete older rounds, keeps later rounds intact', async () => {
    const priorTurns = historyWithToolRounds();
    const result = await compactOpenAIHistory(deps({ priorTurns }));
    expect(result.compacted).toBe(true);
    // New history: [user(summary), assistant(ack), u2, assistant(t2), tool(t2), u3]
    expect(priorTurns).toHaveLength(6);
    expect(priorTurns[0]?.role).toBe('user'); // summary preamble
    expect(priorTurns[1]?.role).toBe('assistant'); // ack preamble
    expect(priorTurns[2]?.content).toBe('u2'); // kept tail starts on a fresh user turn
    // The summarized round's tool result (t1) must not survive as an orphan;
    // only the kept round's result (t2) remains.
    const toolIds = priorTurns
      .filter((m) => m.role === 'tool')
      .map((m) => (m as { tool_call_id?: string }).tool_call_id);
    expect(toolIds).toEqual(['t2']);
    // The surviving tool result must be immediately preceded by an assistant
    // turn carrying its matching tool_call id — proving the round was not split.
    const toolIdx = priorTurns.findIndex((m) => m.role === 'tool');
    const prev = priorTurns[toolIdx - 1] as { role?: string; tool_calls?: Array<{ id?: string }> };
    expect(prev.role).toBe('assistant');
    expect(prev.tool_calls?.some((tc) => tc.id === 't2')).toBe(true);
  });
});

describe('compactOpenAIHistory — microcompaction runs after successful compaction', () => {
  const KEEP = 'AFK_MICROCOMPACT_KEEP_LAST';
  const BYTES = 'AFK_MICROCOMPACT_TOOL_RESULT_BYTES';
  beforeEach(() => {
    delete process.env[KEEP];
    delete process.env[BYTES];
  });
  afterEach(() => {
    delete process.env[KEEP];
    delete process.env[BYTES];
  });

  /**
   * History with enough fresh user turns for normal compaction to succeed AND
   * a large tool result in the kept tail that microcompaction should clear.
   *
   * Shape (keepLastN=2):
   *   u1 / a1            — older turn (summarized away)
   *   u2 / a2 / tool(t1) — sits in the kept tail: t1 is large → microcompact target
   *   u3                 — second kept fresh turn
   *
   * Boundary lands on u2 (index 2), so t1 survives in the tail and is a
   * microcompaction candidate once microcompact runs after the successful splice.
   */
  function historyWithLargeTailResult(): OpenAIMessage[] {
    const bigContent = 'x'.repeat(20_000);
    return [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      } as unknown as OpenAIMessage,
      { role: 'tool', content: bigContent, tool_call_id: 't1' },
      { role: 'user', content: 'u3' },
    ];
  }

  it('clears large tool results in the kept tail even when compaction succeeds', async () => {
    // keepLast=0 → no results protected → all oversized results are candidates.
    process.env[KEEP] = '0';
    // Low threshold so our 20KB content qualifies.
    process.env[BYTES] = '100';

    const priorTurns = historyWithLargeTailResult();
    const summarize = vi.fn(async () => 'COMPRESSED');
    const result = await compactOpenAIHistory(
      deps({ priorTurns, summarize }),
    );

    // Normal compaction ran (summarizer was called).
    expect(summarize).toHaveBeenCalledTimes(1);
    // The compaction result reports success (turn-granular summarization landed).
    expect(result.compacted).toBe(true);

    // The large tool result in the kept tail was also cleared by microcompaction.
    const toolMsg = priorTurns.find((m) => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    const content = toolMsg!.content;
    const text = typeof content === 'string' ? content : '';
    expect(isMicrocompactPlaceholder(text)).toBe(true);
    // The cleared counts are reported on the success result, not dropped.
    expect(result.microcompaction?.blocksCleared).toBe(1);
    expect(result.microcompaction?.bytesReclaimed).toBeGreaterThan(0);
  });
});
