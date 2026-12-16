import { describe, expect, it, vi } from 'vitest';
import type { OutputEvent } from '../../agent/types.js';
import type { CompleteRequest } from '../input/suggest-types.js';
import { createLiveNarrator } from './live-narrator.js';
import {
  buildNarrationUser, emptyEvidence, pushTool, appendAssistant, markToolResult,
  redactNarrationText, validateNarration, NARRATE_LINE_MAX, NARRATE_TOOL_WINDOW,
} from './narration-context.js';
import {
  decideNarration, isNarrationFresh, shouldNarrate, NARRATE_GRACE_MS, NARRATE_MIN_INTERVAL_MS,
  NARRATE_MIN_TURN_MS, NARRATE_SESSION_CALL_CAP,
} from './narration-policy.js';

const toolUse = (id: string, name = 'grep', input = '{"pattern":"retry"}'): OutputEvent => ({
  type: 'chunk',
  chunk: { type: 'tool_use_detail', toolUseId: id, toolName: name, toolInput: input },
} as OutputEvent);
const toolResult = (id: string, isError = false): OutputEvent => ({
  type: 'chunk',
  chunk: { type: 'tool_result', toolUseId: id, content: 'ok', isError },
} as OutputEvent);
const content = (text: string): OutputEvent => ({
  type: 'chunk',
  chunk: { type: 'content', content: text },
} as OutputEvent);

const flush = () => new Promise((r) => setImmediate(r));

describe('shouldNarrate', () => {
  const base = {
    now: 100_000, turnStartedAt: 100_000 - NARRATE_MIN_TURN_MS, lastCallAt: undefined as number | undefined,
    inFlight: false, callsThisSession: 0, evidenceVersion: 1, lastCallVersion: undefined as number | undefined,
  };
  it('fires once the turn is old enough', () => {
    expect(shouldNarrate(base)).toBe(true);
  });
  it('waits for the minimum turn age', () => {
    expect(shouldNarrate({ ...base, turnStartedAt: base.now - NARRATE_MIN_TURN_MS + 1 })).toBe(false);
  });
  it('never fires without an active turn', () => {
    expect(shouldNarrate({ ...base, turnStartedAt: undefined })).toBe(false);
  });
  it('enforces the minimum interval', () => {
    expect(shouldNarrate({ ...base, lastCallAt: base.now - NARRATE_MIN_INTERVAL_MS + 1 })).toBe(false);
    expect(shouldNarrate({ ...base, lastCallAt: base.now - NARRATE_MIN_INTERVAL_MS })).toBe(true);
  });
  it('allows one call in flight', () => {
    expect(shouldNarrate({ ...base, inFlight: true })).toBe(false);
  });
  it('honours the session cap of 500 (B5)', () => {
    expect(NARRATE_SESSION_CALL_CAP).toBe(500);
    expect(shouldNarrate({ ...base, callsThisSession: NARRATE_SESSION_CALL_CAP - 1 })).toBe(true);
    expect(shouldNarrate({ ...base, callsThisSession: NARRATE_SESSION_CALL_CAP })).toBe(false);
  });
  it('waits for the earliest allowed moment when a gate holds a trigger back (B2)', () => {
    expect(decideNarration({ ...base, now: base.turnStartedAt + 1_000 }))
      .toEqual({ kind: 'wait', until: base.turnStartedAt + NARRATE_MIN_TURN_MS });
    const lastCallAt = base.now - 5_000;
    expect(decideNarration({ ...base, lastCallAt, lastCallVersion: 0 }))
      .toEqual({ kind: 'wait', until: lastCallAt + NARRATE_MIN_INTERVAL_MS });
  });
  it('never fires when the evidence has not changed since the last call (B4)', () => {
    expect(decideNarration({ ...base, lastCallVersion: base.evidenceVersion })).toEqual({ kind: 'skip' });
    expect(decideNarration({ ...base, now: 0, lastCallVersion: base.evidenceVersion })).toEqual({ kind: 'skip' });
  });
  it('keeps a line while its evidence is current, then a grace period (B3)', () => {
    expect(isNarrationFresh(undefined, 10 * 60_000)).toBe(true);
    expect(isNarrationFresh(0, NARRATE_GRACE_MS - 1)).toBe(true);
    expect(isNarrationFresh(0, NARRATE_GRACE_MS)).toBe(false);
  });
});

describe('narration context', () => {
  it('redacts token-shaped and NAME=value secrets plus control chars', () => {
    const key = 'sk-ant-' + 'a'.repeat(30);
    const gh = 'ghp_' + 'b'.repeat(36);
    const out = redactNarrationText(`use ${key} and ${gh} OPENAI_API_KEY=${'c'.repeat(20)} \x1b[2Jx\u202e`);
    expect(out).not.toContain(key);
    expect(out).not.toContain(gh);
    expect(out).not.toContain('c'.repeat(20));
    expect(out).toContain('[REDACTED:anthropic]');
    expect(out).not.toMatch(/[\x00-\x1f\u202e]/);
  });
  it('builds a bounded, redacted user message', () => {
    const ev = emptyEvidence(`  fix it with token ${'sk-ant-' + 'z'.repeat(30)}  `);
    for (let i = 0; i < 6; i++) pushTool(ev, { id: `t${i}`, name: 'bash', input: `{"command":"${'x'.repeat(200)}"}` });
    markToolResult(ev, 't5', true);
    appendAssistant(ev, 'y'.repeat(1000) + ' TAIL');
    expect(ev.tools).toHaveLength(NARRATE_TOOL_WINDOW);
    const msg = buildNarrationUser(ev);
    expect(msg).not.toContain('z'.repeat(30));
    expect(msg).toContain('[error]');
    expect(msg).toContain('TAIL');
    expect(msg).not.toContain('t0');
    const toolLines = msg.split('\n').filter((l) => l.startsWith('- '));
    for (const l of toolLines) expect(l.length).toBeLessThan(110);
    expect(msg.length).toBeLessThan(1000);
  });
  it('validates replies', () => {
    expect(validateNarration('NONE')).toBeUndefined();
    expect(validateNarration('none.')).toBeUndefined();
    expect(validateNarration('   ')).toBeUndefined();
    expect(validateNarration('"Tracing the retry layer."\nextra')).toBe('Tracing the retry layer');
    expect(validateNarration('Reading \x1b[31mconfig\x1b[0m files')).toBe('Reading config files');
    const long = validateNarration('Reading ' + 'a'.repeat(200));
    expect(long?.length).toBe(NARRATE_LINE_MAX);
    expect(long?.endsWith('…')).toBe(true);
  });
});

describe('createLiveNarrator', () => {
  function setup(reply: string | (() => Promise<string>) = 'Tracing the retry layer', enabled = true) {
    let t = 0;
    const calls: CompleteRequest[] = [];
    const completeFn = vi.fn(async (req: CompleteRequest) => {
      calls.push(req);
      return typeof reply === 'string' ? reply : reply();
    });
    const pushed: (string | undefined)[] = [];
    const narrator = createLiveNarrator({
      enabled: () => enabled,
      getModel: () => ({ model: 'gpt-4o-mini' }),
      completeFn,
      now: () => t,
      onNarration: (s) => pushed.push(s),
    });
    return { narrator, completeFn, calls, pushed, advance: (ms: number) => { t += ms; } };
  }

  it('makes no calls when the toggle is off', async () => {
    const createCompleter = vi.fn();
    let clock = 0;
    const narrator = createLiveNarrator({
      enabled: () => false, getModel: () => ({ model: 'm' }), createCompleter, now: () => clock,
    });
    narrator.beginTurn('do it');
    clock = NARRATE_MIN_TURN_MS * 10;
    narrator.observe(toolUse('a'));
    narrator.observe(toolResult('a'));
    await flush();
    expect(createCompleter).not.toHaveBeenCalled();
    expect(narrator.current()).toBeUndefined();
  });

  it('fires on a tool boundary after the min turn age, then shows the line', async () => {
    const s = setup();
    s.narrator.beginTurn('why does usage double count');
    s.narrator.observe(content('Let me look.'));
    s.narrator.observe(toolUse('a'));
    s.narrator.observe(toolResult('a'));
    await flush();
    expect(s.completeFn).not.toHaveBeenCalled();
    s.advance(NARRATE_MIN_TURN_MS);
    s.narrator.observe(content('more text'));
    await flush();
    expect(s.completeFn).not.toHaveBeenCalled();
    s.narrator.observe(toolResult('a'));
    await flush();
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    expect(s.calls[0]?.user).toContain('why does usage double count');
    expect(s.narrator.current()).toBe('Tracing the retry layer');
    expect(s.pushed).toEqual(['Tracing the retry layer']);
    s.advance(NARRATE_GRACE_MS * 10);
    expect(s.narrator.current()).toBe('Tracing the retry layer');
    s.narrator.observe(toolUse('b'));
    s.advance(NARRATE_GRACE_MS);
    expect(s.narrator.current()).toBeUndefined();
    s.narrator.endTurn();
    expect(s.pushed.at(-1)).toBeUndefined();
  });

  it('drops a late reply after the turn ends and aborts the call', async () => {
    let resolveReply: (v: string) => void = () => {};
    const s = setup(() => new Promise<string>((r) => { resolveReply = r; }));
    s.narrator.beginTurn('x');
    s.advance(NARRATE_MIN_TURN_MS);
    s.narrator.observe(toolResult('a'));
    await flush();
    const signal = s.calls[0]?.signal;
    s.narrator.endTurn();
    expect(signal?.aborted).toBe(true);
    resolveReply('Late narration');
    await flush();
    expect(s.narrator.current()).toBeUndefined();
    s.narrator.beginTurn('y');
    await flush();
    expect(s.narrator.current()).toBeUndefined();
  });

  it('rejects NONE replies and swallows completer errors', async () => {
    const s = setup('NONE');
    s.narrator.beginTurn('x');
    s.advance(NARRATE_MIN_TURN_MS);
    s.narrator.observe(toolResult('a'));
    await flush();
    expect(s.narrator.current()).toBeUndefined();

    const onError = vi.fn();
    let clock = 0;
    const n = createLiveNarrator({
      enabled: () => true, getModel: () => ({ model: 'm' }), now: () => clock,
      completeFn: async () => { throw new Error('boom'); }, onError,
    });
    n.beginTurn('x');
    clock = NARRATE_MIN_TURN_MS;
    n.observe(toolResult('a'));
    await flush();
    expect(onError).toHaveBeenCalled();
    expect(n.current()).toBeUndefined();
    n.dispose();
  });

  it('throttles subsequent calls by the min interval', async () => {
    const s = setup();
    s.narrator.beginTurn('x');
    s.advance(NARRATE_MIN_TURN_MS);
    s.narrator.observe(toolResult('a'));
    await flush();
    s.advance(NARRATE_MIN_INTERVAL_MS - 1);
    s.narrator.observe(toolResult('b'));
    await flush();
    expect(s.completeFn).toHaveBeenCalledTimes(1);
    s.advance(1);
    s.narrator.observe(toolResult('c'));
    await flush();
    s.narrator.observe(toolResult('c'));
    await flush();
    expect(s.completeFn).toHaveBeenCalledTimes(2);
    s.narrator.dispose();
  });
});
