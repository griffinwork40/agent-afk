import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { clearTurnTitle, createTranslatorState, extractSessionTitle, finishTurn, translateOutputEvent } from './acp.translate.js';
import { checked } from './__test-utils__/acp-schema.js';
import type { OutputEvent } from '../../agent/types/session-types.js';
import type { MessageChunk } from '../../agent/types/message-types.js';
import type { TranslatorState, TurnMetadata } from './acp.wire.js';
import type { DiffPayload } from '../../utils/diff.js';

const cwd = path.resolve('workspace');
const detail = (name = 'read_file', id = 't', raw = '{"file_path":"a.txt","offset":1}'): MessageChunk => ({ type: 'tool_use_detail', toolUseId: id, toolName: name, toolInput: 'human summary', toolInputRaw: raw });
const diff: DiffPayload = { addedLines: 1, removedLines: 1, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: '-', text: 'old' }, { kind: '+', text: 'new' }] }] };
function emit(st: TranslatorState, chunk: MessageChunk) { return checked(translateOutputEvent({ type: 'chunk', chunk }, st, { cwd })); }
function finish(st: TranslatorState, meta?: TurnMetadata) { const result = finishTurn(st, meta); checked(result.updates); return result; }

describe('ACP stream translation', () => {
  it('creates independent session state', () => {
    const a = createTranslatorState(); const b = createTranslatorState();
    expect(a.cancelled).toBe(false); expect(a.tools).toBeInstanceOf(Map); expect(a.tools).not.toBe(b.tools);
  });
  it('emits only actual text and thinking chunks, not tool summaries or final message duplicates', () => {
    const st = createTranslatorState();
    expect(emit(st, { type: 'content', content: 'Hello' })).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } }]);
    expect(emit(st, { type: 'thinking', content: 'Reasoning' })).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Reasoning' } }]);
    // Empty chunks are dropped, never sent.
    expect(emit(st, { type: 'content', content: '' })).toEqual([]);
    expect(emit(st, { type: 'thinking', content: '' })).toEqual([]);
    expect(emit(st, { type: 'content', content: ' ' })).toHaveLength(1);
    expect(emit(st, { type: 'tool_use', content: 'Using tool', metadata: { precedingToolUseIds: ['t'] } })).toEqual([]);
    for (const event of [
      { type: 'message', message: { role: 'assistant', content: 'Hello' } },
      { type: 'notice', kind: 'refusal', text: 'Refused' },
      { type: 'error', error: new Error('secret') }, { type: 'stream_retry' },
      { type: 'subagent_lifecycle', subagentId: 'child', status: 'started' },
    ] satisfies OutputEvent[]) expect(checked(translateOutputEvent(event, st, { cwd }))).toEqual([]);
  });
  it('suppresses placeholder details, emits one read start, caches parsed input and name', () => {
    const st = createTranslatorState();
    expect(emit(st, { ...detail(), pending: true } as MessageChunk)).toEqual([]);
    expect(st.tools.size).toBe(0);
    expect(emit(st, detail())).toEqual([{ sessionUpdate: 'tool_call', toolCallId: 't', title: `read_file ${path.join(cwd, 'a.txt')}`, name: 'read_file', kind: 'read', status: 'in_progress', content: [], locations: [{ path: path.join(cwd, 'a.txt'), line: 1 }], rawInput: { file_path: 'a.txt', offset: 1 } }]);
    expect(emit(st, detail())).toEqual([]);
    expect(emit(st, { type: 'tool_result', toolUseId: 't', content: 'old\n' })).toEqual([{ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', rawOutput: 'old\n', content: [{ type: 'content', content: { type: 'text', text: 'old\n' } }] }]);
    expect(st.tools.get('t')?.name).toBe('read_file');
  });
  it('starts consent tools pending and never regresses already approved permission state', () => {
    const st = createTranslatorState();
    expect(emit(st, detail('bash'))[0]).toMatchObject({ status: 'pending', kind: 'execute' });
    st.tools.set('edit', { name: 'edit_file', input: { file_path: 'a.txt', offset: 1 }, announced: true, status: 'in_progress', content: [] });
    expect(emit(st, detail('edit_file', 'edit'))).toEqual([]);
    expect(st.tools.get('edit')?.status).toBe('in_progress');
    expect(emit(st, { type: 'tool_result', toolUseId: 'edit', content: 'Permission denied: rejected', isError: true })[0]).toMatchObject({ status: 'failed' });
    expect(finish(st).stopReason).toBe('end_turn');
  });
  it('starts a call in_progress when the session reports it needs no consent (remembered grant, skip, auto-allow)', () => {
    const st = createTranslatorState();
    const asked: Array<[string, unknown]> = [];
    st.requiresConsent = (name, input) => { asked.push([name, input]); return name === 'bash'; };
    expect(emit(st, detail('write_file', 'w', '{"file_path":"a.txt"}'))[0]).toMatchObject({ status: 'in_progress', kind: 'edit' });
    expect(asked).toEqual([['write_file', { file_path: 'a.txt' }]]);
    expect(emit(st, detail('bash', 'b', '{"command":"ls"}'))[0]).toMatchObject({ status: 'pending' });
    // Missing names must never be presented as already approved.
    expect(emit(st, detail('', 'x', '{}'))[0]).toMatchObject({ status: 'pending' });
  });
  it('drops missing ids, defaults missing names, uses cached names, never parses the summary', () => {
    const st = createTranslatorState();
    expect(emit(st, detail('bash', ''))).toEqual([]);
    expect(emit(st, { type: 'tool_result', toolUseId: '', content: 'x' })).toEqual([]);
    expect(emit(st, { type: 'tool_diff', toolUseId: '', diff })).toEqual([]);
    expect(emit(st, detail('', 'unknown', '{'))[0]).toEqual({ sessionUpdate: 'tool_call', toolCallId: 'unknown', title: 'Tool call', kind: 'other', status: 'pending', content: [], locations: [] });
    st.tools.set('cached', { name: 'read_file', input: { file_path: 'a.txt' }, announced: false, status: 'in_progress', content: [] });
    expect(emit(st, detail('', 'cached', '{'))[0]).toMatchObject({ name: 'read_file', rawInput: { file_path: 'a.txt' } });
    expect(emit(st, detail('read_file', 'bad', '{'))[0]).not.toHaveProperty('rawInput');
  });
  it('announces generic orphan results before their terminal update and drops unknown diffs', () => {
    const st = createTranslatorState();
    const updates = emit(st, { type: 'tool_result', toolUseId: 'orphan', content: 'result' });
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ sessionUpdate: 'tool_call', toolCallId: 'orphan', title: 'Tool call', kind: 'other' });
    expect(updates[1]).toMatchObject({ sessionUpdate: 'tool_call_update', status: 'completed' });
    expect(emit(st, { type: 'tool_diff', toolUseId: 'unknown', diff })).toEqual([]);
  });
  it('retains earlier diffs with result replacement content and supports late diffs without status regression', () => {
    const st = createTranslatorState(); emit(st, detail('edit_file'));
    const rendered = { type: 'diff', path: path.join(cwd, 'a.txt'), oldText: 'old', newText: 'new' };
    expect(emit(st, { type: 'tool_diff', toolUseId: 't', diff })).toEqual([{ sessionUpdate: 'tool_call_update', toolCallId: 't', content: [rendered] }]);
    expect(emit(st, { type: 'tool_result', toolUseId: 't', content: 'OK' })[0]).toMatchObject({ status: 'completed', content: [rendered, { type: 'content', content: { type: 'text', text: 'OK' } }] });
    const late = emit(st, { type: 'tool_diff', toolUseId: 't', diff });
    expect(late[0]).not.toHaveProperty('status');
    expect(st.tools.get('t')?.status).toBe('completed');
    expect(st.tools.get('t')?.content).toHaveLength(3);
  });
  it('bounds UTF-8 results including marker, does not emit image blocks', () => {
    const st = createTranslatorState(); emit(st, detail('view_image'));
    const updates = emit(st, { type: 'tool_result', toolUseId: 't', content: '😀'.repeat(20000) });
    const terminal = updates[updates.length - 1]!;
    expect(terminal).toHaveProperty('rawOutput');
    if ('rawOutput' in terminal && terminal.rawOutput !== undefined) {
      expect(Buffer.byteLength(terminal.rawOutput)).toBeLessThanOrEqual(65536);
      expect(terminal.rawOutput).toMatch(/\n\[truncated\]$/);
      expect(terminal.rawOutput).not.toContain('�');
      expect(terminal.content).toEqual([{ type: 'content', content: { type: 'text', text: terminal.rawOutput } }]);
    }
  });
  it('omits oversize escaped rawInput and replaces oversize accumulated diffs with bounded text', () => {
    const st = createTranslatorState();
    const start = emit(st, detail('edit_file', 't', JSON.stringify({ file_path: 'a.txt', content: '\u0000'.repeat(200000) })))[0]!;
    expect(start).not.toHaveProperty('rawInput');
    const huge = { ...diff, hunks: [{ ...diff.hunks[0]!, lines: [{ kind: '+' as const, text: '\u0000'.repeat(200000) }] }] };
    const updates = emit(st, { type: 'tool_diff', toolUseId: 't', diff: huge });
    expect(updates[0]).toMatchObject({ content: [{ type: 'content', content: { type: 'text', text: 'Diff omitted: exceeds transport limit' } }] });
    const final = emit(st, { type: 'tool_result', toolUseId: 't', content: 'OK' });
    expect(JSON.stringify(final)).not.toContain('newText');
    expect(Buffer.byteLength(JSON.stringify(final[0]))).toBeLessThan(1048576);
  });
});

describe('ACP transport edge cases', () => {
  it('bounds start display metadata for huge file paths and patch location collections', () => {
    for (const [name, input] of [
      ['read_file', { file_path: 'x'.repeat(1100000) }],
      ['patch_apply', { changes: Array.from({ length: 20000 }, (_, i) => ({ path: `${i}-${'x'.repeat(100)}` })) }],
    ] as const) {
      const updates = emit(createTranslatorState(), detail(name, 't', JSON.stringify(input)));
      for (const update of updates) expect(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update } }))).toBeLessThan(1048576);
    }
  });
  it('keeps one sticky diff omission marker across multiple overflows and later results', () => {
    const st = createTranslatorState(); emit(st, detail('edit_file'));
    const huge = { ...diff, hunks: [{ ...diff.hunks[0]!, lines: [{ kind: '+' as const, text: 'x'.repeat(200000) }] }] };
    emit(st, { type: 'tool_diff', toolUseId: 't', diff: huge });
    emit(st, { type: 'tool_diff', toolUseId: 't', diff });
    emit(st, { type: 'tool_diff', toolUseId: 't', diff: huge });
    const final = emit(st, { type: 'tool_result', toolUseId: 't', content: 'OK' });
    expect(final[0]).toMatchObject({ content: [
      { type: 'content', content: { type: 'text', text: 'Diff omitted: exceeds transport limit' } },
      { type: 'content', content: { type: 'text', text: 'OK' } },
    ] });
  });
  it('fits a final frame with maximum escaped result text and retained diffs', () => {
    const st = createTranslatorState(); emit(st, detail('edit_file'));
    const large = { ...diff, hunks: [{ ...diff.hunks[0]!, lines: [{ kind: '+' as const, text: 'x'.repeat(130000) }] }] };
    emit(st, { type: 'tool_diff', toolUseId: 't', diff: large });
    for (const update of emit(st, { type: 'tool_result', toolUseId: 't', content: '\u0000'.repeat(65536) })) {
      expect(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update } }))).toBeLessThan(1048576);
    }
  });
  it('preserves valid scalar raw JSON and drops malformed/nonfinite values', () => {
    for (const raw of ['null', 'true', '42', '"hello"', '[1,2]']) {
      expect(emit(createTranslatorState(), detail('unknown', 't', raw))[0]).toHaveProperty('rawInput', JSON.parse(raw));
    }
    for (const raw of ['{', '1e400', '{"value":1e400}']) expect(emit(createTranslatorState(), detail('read_file', 't', raw))[0]).not.toHaveProperty('rawInput');
  });
});

describe('ACP final usage and stop reason', () => {
  it('uses context occupancy and accumulates per-turn measured costs exactly once', () => {
    const st = createTranslatorState(); st.contextWindowSize = 200000;
    const meta = { totalCostUsd: 0.01, usage: { context_window_tokens: 1024, input_tokens: 9999, output_tokens: 9999 }, costUsd: 900 };
    expect(checked(translateOutputEvent({ type: 'done', metadata: meta }, st, { cwd }))).toEqual([]);
    expect(finish(st).updates).toEqual([{ sessionUpdate: 'usage_update', used: 1024, size: 200000, cost: { amount: 0.01, currency: 'USD' } }]);
    expect(finish(st, { ...meta, totalCostUsd: 0.02 }).updates[0]).toMatchObject({ cost: { amount: 0.03 } });
    expect(finish(st).updates).toEqual([]);
  });
  it('omits usage unless both context counts are safe nonnegative integers', () => {
    for (const value of [undefined, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '1024']) {
      const st = createTranslatorState(); st.contextWindowSize = 200000;
      expect(finish(st, { usage: { context_window_tokens: value } }).updates).toEqual([]);
    }
    for (const size of [undefined, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const st = createTranslatorState(); if (size !== undefined) st.contextWindowSize = size;
      expect(finish(st, { usage: { context_window_tokens: 0 } }).updates).toEqual([]);
    }
    const st = createTranslatorState(); st.contextWindowSize = 0;
    expect(finish(st, { totalCostUsd: 0, usage: { context_window_tokens: 0 } }).updates).toEqual([{ sessionUpdate: 'usage_update', used: 0, size: 0, cost: { amount: 0, currency: 'USD' } }]);
  });
  it('cost is omitted forever after missing/invalid measurement or incomplete restore', () => {
    for (const cost of [undefined, NaN, Infinity, -1]) {
      const st = createTranslatorState(); st.contextWindowSize = 100;
      finish(st, cost === undefined ? {} : { totalCostUsd: cost });
      expect(finish(st, { totalCostUsd: 1, usage: { context_window_tokens: 5 } }).updates[0]).not.toHaveProperty('cost');
    }
    const st = createTranslatorState(); st.costIncomplete = true; st.contextWindowSize = 100;
    expect(finish(st, { totalCostUsd: 1, usage: { context_window_tokens: 5 } }).updates[0]).not.toHaveProperty('cost');
  });
  for (const [reason, expected] of [
    ['end_turn', 'end_turn'], ['stop', 'end_turn'], ['max_tokens', 'max_tokens'], ['length', 'max_tokens'], ['max_output_tokens', 'max_tokens'],
    ['tool_use_loop_capped', 'max_turn_requests'], ['max_turn_requests', 'max_turn_requests'], ['refusal', 'refusal'], ['content_filter', 'refusal'], ['interrupted', 'cancelled'],
  ]) it(`maps ${reason} to ${expected}, with cancellation taking precedence`, () => {
    const st = createTranslatorState(); expect(finish(st, { stopReason: reason }).stopReason).toBe(expected);
    st.cancelled = true; expect(finish(st, { stopReason: reason }).stopReason).toBe('cancelled');
  });
  it('maps max-turn result subtype and does not clear tool history on finish', () => {
    const st = createTranslatorState(); emit(st, detail());
    expect(finish(st, { resultSubtype: 'error_max_turns' }).stopReason).toBe('max_turn_requests');
    expect(st.tools.size).toBe(1);
  });
});

describe('turn-end closing of announced tool calls', () => {
  it('fails each open call once and suppresses a late real result or diff', async () => {
    const { closeOpenToolCalls } = await import('./acp.translate.terminal.js');
    const st = createTranslatorState();
    emit(st, detail('bash', 'open', '{"command":"ls"}'));
    emit(st, detail('read_file', 'done'));
    emit(st, { type: 'tool_result', toolUseId: 'done', content: 'ok' } as MessageChunk);
    const closing = checked(closeOpenToolCalls(st));
    expect(closing).toHaveLength(1);
    expect(closing[0]).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: 'open', status: 'failed' });
    expect(closeOpenToolCalls(st)).toEqual([]);
    expect(emit(st, { type: 'tool_result', toolUseId: 'open', content: 'late' } as MessageChunk)).toEqual([]);
    expect(emit(st, { type: 'tool_diff', toolUseId: 'open', diff } as MessageChunk)).toEqual([]);
    expect(st.tools.get('open')?.status).toBe('failed');
  });
});

describe('A3: session title from first assistant message', () => {
  describe('extractSessionTitle', () => {
    it('returns the first sentence when it ends with a period', () => {
      expect(extractSessionTitle('Hello, world. More text here.')).toBe('Hello, world.');
    });
    it('returns the first sentence when it ends with ? or !', () => {
      expect(extractSessionTitle('What is this? More text.')).toBe('What is this?');
      expect(extractSessionTitle('Great! Well done.')).toBe('Great!');
    });
    it('returns undefined when no sentence boundary is found', () => {
      expect(extractSessionTitle('No sentence boundary here')).toBeUndefined();
      expect(extractSessionTitle('')).toBeUndefined();
    });
    it('returns undefined for a bare punctuation with no leading text', () => {
      expect(extractSessionTitle('.')).toBeUndefined();
      expect(extractSessionTitle(' . ')).toBeUndefined();
    });
    it('returns a title for valid short replies', () => {
      expect(extractSessionTitle('Hi!')).toBe('Hi!');
      expect(extractSessionTitle('OK.')).toBe('OK.');
      expect(extractSessionTitle('No.')).toBe('No.');
      expect(extractSessionTitle('Done!')).toBe('Done!');
      expect(extractSessionTitle('Sure.')).toBe('Sure.');
      expect(extractSessionTitle('Really?')).toBe('Really?');
    });
    it('extracts only the first sentence and does not merge across boundaries', () => {
      expect(extractSessionTitle('No. Here is the answer.')).toBe('No.');
      expect(extractSessionTitle('Yes. I can help with that.')).toBe('Yes.');
      expect(extractSessionTitle('Hi! This is done.')).toBe('Hi!');
    });
    it('skips abbreviation periods and finds the real sentence end', () => {
      expect(extractSessionTitle('Dr. Smith is here.')).toBe('Dr. Smith is here.');
      expect(extractSessionTitle('e.g. something here.')).toBe('e.g. something here.');
      expect(extractSessionTitle('i.e. the first option.')).toBe('i.e. the first option.');
      expect(extractSessionTitle('Mr. Jones left.')).toBe('Mr. Jones left.');
    });
    it('skips decimal and list-marker periods', () => {
      expect(extractSessionTitle('Version 1.0 is out.')).toBe('Version 1.0 is out.');
      expect(extractSessionTitle('1. First item.')).toBe('1. First item.');
      expect(extractSessionTitle('23. Another item.')).toBe('23. Another item.');
    });
    it('handles sentences that end in a number correctly', () => {
      // A period after a mid-sentence number is not a list marker — only a
      // leading bare digit token (before.trim() === token) is skipped.
      expect(extractSessionTitle('The answer is 42.')).toBe('The answer is 42.');
      expect(extractSessionTitle('I found 3 bugs in 2026. Here they are.')).toBe('I found 3 bugs in 2026.');
      expect(extractSessionTitle('There are 0 items.')).toBe('There are 0 items.');
    });
    it('truncates sentences longer than 120 characters with an ellipsis', () => {
      const long = 'x'.repeat(130) + '.';
      const result = extractSessionTitle(long);
      expect(result).toBeDefined();
      expect(result).toBe('x'.repeat(117) + '\u2026');
      expect(result!.length).toBe(118);
    });
    it('preserves sentences exactly at the 120-character limit', () => {
      const exact = 'x'.repeat(119) + '.';
      expect(extractSessionTitle(exact)).toBe(exact);
    });
    it('truncates long titles at 117 code points, not bytes (emoji)', () => {
      // 10 ASCII + 112 emoji + '.' = 123 code points, 235 UTF-16 units — must truncate at 117 cp
      const long = 'x'.repeat(10) + '\u{1F600}'.repeat(112) + '.';
      const result = extractSessionTitle(long);
      expect(result).toBeDefined();
      expect([...(result ?? '')].length).toBe(118); // 117 cp + ellipsis
      expect(result).toMatch(/\u2026$/);
      expect(result).toBe('x'.repeat(10) + '\u{1F600}'.repeat(107) + '\u2026');
    });
    it('regression: emoji sentence <=120 code points but >120 UTF-16 units must NOT get ellipsis', () => {
      // 100 ASCII + 15 emoji + '.' = 116 code points, 131 UTF-16 units.
      // The old bug: candidate.length (131) > 120 triggered spurious truncation.
      const input = 'x'.repeat(100) + '\u{1F600}'.repeat(15) + '.';
      const result = extractSessionTitle(input);
      expect(result).toBeDefined();
      expect(result).toBe(input); // returned whole, no ellipsis
      expect(result).not.toMatch(/\u2026$/);
    });
    it('returns a title for non-ASCII scripts (Unicode letter check)', () => {
      expect(extractSessionTitle('H\u00e9llo! World.')).toBe('H\u00e9llo!');
      expect(extractSessionTitle('\u00d1o\u00f1o. Rest.')).toBe('\u00d1o\u00f1o.');
      expect(extractSessionTitle('caf\u00e9. Rest.')).toBe('caf\u00e9.');
    });
    it('treats CJK full-width terminators \u3002\uff01\uff1f as sentence ends', () => {
      expect(extractSessionTitle('\u65e5\u672c\u8a9e\u306e\u6587\u3067\u3059\u3002\u6b21\u3002')).toBe('\u65e5\u672c\u8a9e\u306e\u6587\u3067\u3059\u3002');
      expect(extractSessionTitle('\u3053\u3093\u306b\u3061\u306f\uff01\u6b21\u3002')).toBe('\u3053\u3093\u306b\u3061\u306f\uff01');
      expect(extractSessionTitle('\u672c\u5f53\u306b\uff1f\u6b21\u3002')).toBe('\u672c\u5f53\u306b\uff1f');
    });
    it('treats terminator followed by closing quote/bracket as sentence end', () => {
      expect(extractSessionTitle('He said "hi." Then left.')).toBe('He said "hi."');
      expect(extractSessionTitle("She said 'bye.' Then left.")).toBe("She said 'bye.'");
      expect(extractSessionTitle('Done.] More text.')).toBe('Done.]');
    });
    it('item1: scan cap — input longer than 2000 chars is not scanned past the cap', () => {
      // A real sentence beyond the 2000-char cap must NOT be returned.
      const beyond = 'x'.repeat(2010) + '. Found this.';
      expect(extractSessionTitle(beyond)).toBeUndefined();
      // A sentence within the cap is still found.
      const within = 'Hello world. ' + 'x'.repeat(2010);
      expect(extractSessionTitle(within)).toBe('Hello world.');
    });
    it('item1: scan cap — worst-case quadratic input completes in linear time', () => {
      // 'Dr. ' repeated 25 000 times = 100 000 chars. Without the 2000-char cap
      // this takes ~3 s. With the cap it must finish well under 100 ms.
      const text = 'Dr. '.repeat(25000);
      const start = Date.now();
      extractSessionTitle(text);
      expect(Date.now() - start).toBeLessThan(100);
    });
    it('item2: truncation uses grapheme clusters — ZWJ emoji is never split', () => {
      // family ZWJ emoji = U+1F468 U+200D U+1F469 U+200D U+1F466 (5 code points, 1 grapheme)
      // 116 ASCII + ZWJ-family (5 cp, 1 grapheme) + 10 'y' + '.' = 128 graphemes total.
      // Slice at 117 graphemes lands on the ZWJ cluster (grapheme 116, 0-based).
      // Old code-point-based cut would split it; new grapheme-based cut keeps it whole.
      const zwj = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F466}';
      const input = 'x'.repeat(116) + zwj + 'y'.repeat(10) + '.';
      const result = extractSessionTitle(input);
      expect(result).toBeDefined();
      expect(result).toMatch(/\u2026$/);
      // The grapheme immediately before '…' must be the intact ZWJ cluster.
      const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
      const graphemes = [...seg.segment(result ?? '')].map(s => s.segment);
      const beforeEllipsis = graphemes[graphemes.length - 2] ?? '';
      expect(beforeEllipsis).toBe(zwj);
    });
    it('item2: truncation trims trailing space before ellipsis', () => {
      // 116 'x' + ' ' + 'y'.repeat(10) + '.' = 128 graphemes; slice at 117 graphemes
      // lands on the space, so without trimEnd() the result would be 'xxx… ' before '…'.
      const input2 = 'x'.repeat(116) + ' ' + 'y'.repeat(10) + '.';
      const result2 = extractSessionTitle(input2);
      expect(result2).toBeDefined();
      expect(result2).toMatch(/\u2026$/);
      expect(result2).not.toMatch(/ \u2026$/); // no space immediately before ellipsis
    });
  });

  describe('translateOutputEvent session_info_update emission', () => {
    it('emits session_info_update alongside the first agent_message_chunk that completes a sentence', () => {
      const st = createTranslatorState();
      const updates = checked(emit(st, { type: 'content', content: 'Hello, world. More to follow.' }));
      expect(updates).toHaveLength(2);
      expect(updates[0]).toEqual({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello, world. More to follow.' } });
      expect(updates[1]).toEqual({ sessionUpdate: 'session_info_update', title: 'Hello, world.' });
      expect(st.titleEmitted).toBe(true);
    });
    it('does not emit session_info_update when no sentence boundary is present in the first chunk', () => {
      const st = createTranslatorState();
      const first = checked(emit(st, { type: 'content', content: 'No boundary yet' }));
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ sessionUpdate: 'agent_message_chunk' });
      expect(st.titleEmitted).toBeUndefined();
    });
    it('does not emit session_info_update a second time after it was already emitted', () => {
      const st = createTranslatorState();
      checked(emit(st, { type: 'content', content: 'First sentence. Done.' }));
      expect(st.titleEmitted).toBe(true);
      const second = checked(emit(st, { type: 'content', content: 'Another sentence. More.' }));
      expect(second).toHaveLength(1);
      expect(second[0]).toMatchObject({ sessionUpdate: 'agent_message_chunk' });
    });
    it('does not emit session_info_update for thinking chunks', () => {
      const st = createTranslatorState();
      const updates = checked(emit(st, { type: 'thinking', content: 'Thinking. About things.' }));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ sessionUpdate: 'agent_thought_chunk' });
      expect(st.titleEmitted).toBeUndefined();
    });
    it('emits session_info_update on the first content chunk that has a sentence, even if earlier chunks lacked one', () => {
      const st = createTranslatorState();
      // A tool call separates the two texts, so they are never joined.
      checked(emit(st, { type: 'content', content: 'Still going' }));
      checked(emit(st, detail()));
      const updates = checked(emit(st, { type: 'content', content: 'Now done. Rest follows.' }));
      expect(updates).toHaveLength(2);
      expect(updates[1]).toEqual({ sessionUpdate: 'session_info_update', title: 'Now done.' });
    });
    it('does not emit session_info_update when neither chunk contains a complete sentence', () => {
      // 'Hello, world and more' has no sentence terminator.
      const st = createTranslatorState();
      expect(checked(emit(st, { type: 'content', content: 'Hello, world' }))).toHaveLength(1);
      expect(st.titleEmitted).toBeUndefined();
      const updates = checked(emit(st, { type: 'content', content: ' and more' }));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ sessionUpdate: 'agent_message_chunk' });
      expect(st.titleEmitted).toBeUndefined();
    });
    const text = (content: string): MessageChunk => ({ type: 'content', content });
    const titles = (updates: ReturnType<typeof emit>) =>
      updates.flatMap(u => (u.sessionUpdate === 'session_info_update' ? [u.title] : []));
    it('item5: joins a sentence split across small streamed chunks', () => {
      const st = createTranslatorState();
      const seen = ['The', ' bug', ' is', ' fixed.', ' More', ' text.'].flatMap(c => titles(emit(st, text(c))));
      expect(seen).toEqual(['The bug is fixed.']);
    });
    it('item5: a period at the end of a chunk is not a boundary until more text arrives', () => {
      const st = createTranslatorState();
      const seen = ['Version 3.', '5 reads foo.', 'ts now. Next.'].flatMap(c => titles(emit(st, text(c))));
      expect(seen).toEqual(['Version 3.5 reads foo.ts now.']);
    });
    it('item5: a one-sentence reply gets its title when the turn ends', () => {
      const st = createTranslatorState();
      expect(titles(emit(st, text('All tests pass.')))).toEqual([]);
      expect(titles(finish(st).updates)).toEqual(['All tests pass.']);
      expect(titles(finish(st).updates)).toEqual([]);
    });
    it.each<[string, MessageChunk]>([
      ['a tool call', detail()],
      ['a tool result', { type: 'tool_result', toolUseId: 't', content: 'ok' }],
      ['thinking', { type: 'thinking', content: 'Hmm.' }],
    ])('item5: never joins text from before and after %s', (_name, between) => {
      const st = createTranslatorState();
      expect(titles(emit(st, text('Let me check the file:')))).toEqual([]);
      expect(titles(emit(st, between))).toEqual([]);
      expect(titles(emit(st, text('Found it. Done.')))).toEqual(['Found it.']);
    });
    it('item5: a sentence completed by a following tool call becomes the title', () => {
      const st = createTranslatorState();
      emit(st, text('Let me look.'));
      expect(emit(st, detail())[0]).toEqual({ sessionUpdate: 'session_info_update', title: 'Let me look.' });
    });
    it('item5: text from an unfinished turn or a retried stream does not reach the title', () => {
      const st = createTranslatorState();
      emit(st, text('Hello'));
      finish(st);
      emit(st, text('The bug'));
      expect(checked(translateOutputEvent({ type: 'stream_retry' }, st, { cwd }))).toEqual([]);
      expect(titles(emit(st, text('The bug is fixed. Bye.')))).toEqual(['The bug is fixed.']);
    });
    it('item3: clearTurnTitle discards accumulated text so a failed turn does not bleed into the next', () => {
      // Simulates: turn 1 fails (finishTurn never called), turn 2 starts.
      // clearTurnTitle is what runPromptTurn calls on the failed-turn path.
      const st = createTranslatorState();
      emit(st, text('Partial accum'));        // builds titleAccum, no sentence
      expect(st.titleAccum).toBeTruthy();
      clearTurnTitle(st);                     // failed-turn path: finishTurn skipped
      expect(st.titleAccum).toBeUndefined();
      // Turn 2: starts clean, picks up its own sentence normally.
      expect(titles(emit(st, text('Fresh start. Done.')))).toEqual(['Fresh start.']);
    });
    it('titleEmitted is sticky across turns — session_info_update is never re-emitted on a subsequent turn', () => {
      // A3 invariant: one title per session lifetime. Even after finishTurn resets
      // other per-turn state, titleEmitted must survive and suppress re-emission.
      const st = createTranslatorState();
      // Turn 1: title emitted
      checked(emit(st, { type: 'content', content: 'First sentence. Done.' }));
      expect(st.titleEmitted).toBe(true);
      finish(st);
      // titleEmitted must still be true after turn boundary
      expect(st.titleEmitted).toBe(true);
      // Turn 2: no second session_info_update
      const turn2 = checked(emit(st, { type: 'content', content: 'Second sentence. Follows.' }));
      expect(turn2).toHaveLength(1);
      expect(turn2[0]).toMatchObject({ sessionUpdate: 'agent_message_chunk' });
      expect(turn2.some(u => u.sessionUpdate === 'session_info_update')).toBe(false);
    });
  });
});

describe('A4: plan-mode current_mode_update emission', () => {
  it('emits current_mode_update when entering plan mode', () => {
    const st = createTranslatorState();
    const updates = checked(translateOutputEvent({ type: 'plan_mode', mode: 'plan' }, st, { cwd }));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
  });
  it('emits current_mode_update when exiting plan mode (restoring default)', () => {
    const st = createTranslatorState();
    const updates = checked(translateOutputEvent({ type: 'plan_mode', mode: 'default' }, st, { cwd }));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({ sessionUpdate: 'current_mode_update', currentModeId: 'default' });
  });
  it('emits current_mode_update for every plan_mode transition', () => {
    const st = createTranslatorState();
    checked(translateOutputEvent({ type: 'plan_mode', mode: 'plan' }, st, { cwd }));
    const exit = checked(translateOutputEvent({ type: 'plan_mode', mode: 'bypassPermissions' }, st, { cwd }));
    expect(exit[0]).toEqual({ sessionUpdate: 'current_mode_update', currentModeId: 'bypassPermissions' });
  });
  it('does not emit current_mode_update for non-plan_mode events', () => {
    const st = createTranslatorState();
    expect(checked(translateOutputEvent({ type: 'subagent_lifecycle', subagentId: 'x', status: 'started' }, st, { cwd }))).toEqual([]);
    expect(checked(translateOutputEvent({ type: 'done' }, st, { cwd }))).toEqual([]);
  });
});
