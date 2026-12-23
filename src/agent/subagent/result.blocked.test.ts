import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { detectBlocked, annotateIfBlocked, blockedLifecycleFields, messageText } from './result.blocked.js';
import { buildResultFromMessage } from './result.js';
import { emitSuccessfulHandoff } from './capped-handoff.js';
import type { SubagentHandleImpl } from './handle.js';
import type { Message } from '../types.js';
import type { TraceEventInput } from '../trace/types.js';
import { SubagentLifecyclePayloadSchema } from '../trace/events.js';
import { foregroundCompletionResult } from '../tools/subagent/foreground-handoff.js';
import type { SubagentHandle } from './handle.js';

const BLOCKED_TS = [
  'I looked at the repo.',
  '',
  '**Blocked**',
  '- What blocks: I have no `skill` tool on this surface',
  '- What must change to unblock: dispatch a general-purpose agent',
  '- What has already been done: read the SKILL.md',
].join('\n');

const SCOPE_JSON = [
  '```',
  '{',
  '  "findings": "The task asks me to invoke the skill tool.",',
  '  "scope_check": "requires implementation: skill tool invocation",',
  '  "boundary_flag": "none"',
  '}',
  '```',
].join('\n');

const msg = (content: string): Message => ({ role: 'assistant', content, timestamp: new Date() });

describe('detectBlocked', () => {
  it('detects a Blocked terminal state and carries its fields', () => {
    const b = detectBlocked(BLOCKED_TS);
    expect(b?.source).toBe('terminal_state');
    expect(b?.reason).toContain('no `skill` tool');
    expect(b?.unblockCondition).toContain('general-purpose');
    expect(b?.alreadyDone).toContain('SKILL.md');
  });

  it('detects the JSON-field scope_check refusal', () => {
    const b = detectBlocked(SCOPE_JSON);
    expect(b).toEqual({ source: 'scope_check', reason: 'requires implementation: skill tool invocation' });
  });

  it('detects the bare scope_check refusal form', () => {
    const b = detectBlocked('Findings: none.\n\nscope_check: "requires implementation: bash"');
    expect(b?.source).toBe('scope_check');
    expect(b?.reason).toBe('requires implementation: bash');
  });

  it('ignores prose that merely mentions scope_check', () => {
    expect(detectBlocked('The research-agent returns scope_check: "requires implementation" when blocked.')).toBeUndefined();
    expect(detectBlocked('I checked the scope_check field; it is fine.')).toBeUndefined();
  });

  it('ignores a pure-research scope_check value', () => {
    expect(detectBlocked('{\n  "scope_check": "pure research"\n}')).toBeUndefined();
  });

  it('returns undefined for a normal result', () => {
    expect(detectBlocked('Found it at src/a.ts:12.\n\n**Done**\n- What was done: read the file')).toBeUndefined();
    expect(detectBlocked('')).toBeUndefined();
  });

  it('ignores a scope_check quoted inside a fence followed by more prose', () => {
    const quoted = [
      'research-agent returns this when it is blocked:',
      '',
      '```',
      'scope_check: "requires implementation: <missing-capability>"',
      '```',
      '',
      'This task was pure research, so it does not apply here.',
    ].join('\n');
    expect(detectBlocked(quoted)).toBeUndefined();
  });

  it('ignores a scope_check field when the message ends in a Done block', () => {
    const done = [
      'scope_check: "requires implementation: bash"',
      '',
      '**Done**',
      '- What was done: documented the refusal field',
    ].join('\n');
    expect(detectBlocked(done)).toBeUndefined();
    expect(detectBlocked(`${SCOPE_JSON}\n\n**Done**\n- What was done: quoted the shape`)).toBeUndefined();
  });

  it('caps child-controlled reason text', () => {
    const b = detectBlocked(`scope_check: "requires implementation: ${'x'.repeat(2000)}"`);
    expect(b!.reason.length).toBeLessThanOrEqual(300);
  });

  // item 1 (#5934): a scope_check field inside a fence that is the LAST thing
  // in the message (no prose after the closing fence) is treated as the
  // child's own JSON return, so it IS flagged blocked.  This pins the current
  // behaviour so any future change to scopeCheckCandidates is explicit.
  it('flags a scope_check field inside a trailing fence (last fence, nothing after it)', () => {
    const trailing = [
      'Here is my structured return:',
      '',
      '```json',
      '{',
      '  "scope_check": "requires implementation: skill tool invocation"',
      '}',
      '```',
    ].join('\n');
    const b = detectBlocked(trailing);
    expect(b?.source).toBe('scope_check');
    expect(b?.reason).toContain('requires implementation: skill tool invocation');
  });

  it('ignores a scope_check field inside a fence that has non-blank prose after it (JSON-key form with trailing prose)', () => {
    const quoted = [
      'The research-agent returns this when blocked:',
      '',
      '```json',
      '{',
      '  "scope_check": "requires implementation: skill tool invocation"',
      '}',
      '```',
      '',
      'Because this task is pure research, that field does not apply.',
    ].join('\n');
    expect(detectBlocked(quoted)).toBeUndefined();
  });
});

describe('messageText', () => {
  it('joins text blocks with newlines and ignores others', () => {
    expect(messageText([{ type: 'thinking' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('a\nb');
    expect(messageText(undefined)).toBe('');
  });
});

describe('buildResultFromMessage — blocked', () => {
  it('tags a scope_check refusal as blocked while keeping status succeeded', () => {
    const r = buildResultFromMessage('c1', 'succeeded', msg(SCOPE_JSON), undefined);
    expect(r.status).toBe('succeeded');
    expect(r.blocked?.source).toBe('scope_check');
  });

  it('tags a Blocked terminal state', () => {
    const r = buildResultFromMessage('c1', 'succeeded', msg(BLOCKED_TS), undefined);
    expect(r.blocked?.source).toBe('terminal_state');
  });

  it('leaves a normal result untagged', () => {
    const r = buildResultFromMessage('c1', 'succeeded', msg('All good.'), undefined);
    expect(r).not.toHaveProperty('blocked');
  });

  it('still fails schema validation for a blocked child, with blocked attached', () => {
    const r = buildResultFromMessage('c1', 'succeeded', msg(BLOCKED_TS), z.object({ ok: z.boolean() }));
    expect(r.status).toBe('failed');
    expect(r.blocked?.source).toBe('terminal_state');
  });
});

describe('annotateIfBlocked', () => {
  it('prepends a BLOCKED banner with reason and unblock condition', () => {
    const b = detectBlocked(BLOCKED_TS);
    const out = annotateIfBlocked('body', b);
    expect(out).toMatch(/^\[⚠ BLOCKED — the subagent reported it could NOT do the task: /);
    expect(out).toContain('To unblock: dispatch a general-purpose agent');
    expect(out).toContain('Do not treat the text below as a completed result');
    expect(out.endsWith('\n\nbody')).toBe(true);
  });

  it('is a no-op when not blocked', () => {
    expect(annotateIfBlocked('body', undefined)).toBe('body');
  });
});

describe('foregroundCompletionResult — blocked banner', () => {
  const args = {
    handle: { id: 'child-1' } as unknown as SubagentHandle<unknown>,
    identity: {},
    parentSessionId: 'p', depth: 1, model: 'sonnet' as const, parentModel: 'sonnet' as const,
    idPrefix: undefined, childCwd: undefined,
  };
  it('prepends the banner and does not set incomplete', () => {
    const result = buildResultFromMessage('child-1', 'succeeded', msg(SCOPE_JSON), undefined);
    const tr = foregroundCompletionResult(args, result, Date.now());
    expect(tr.content).toContain('[⚠ BLOCKED');
    expect(tr.content).toContain('requires implementation: skill tool invocation');
    expect(tr.isError).toBeUndefined();
    expect(tr.incomplete).toBeUndefined();
  });

  it('leaves a clean result without the banner', () => {
    const result = buildResultFromMessage('child-1', 'succeeded', msg('Done.'), undefined);
    expect(foregroundCompletionResult(args, result, Date.now()).content).not.toContain('BLOCKED');
  });
});

describe('succeeded lifecycle payload — blocked', () => {
  function fakeHandle(): { handle: SubagentHandleImpl<unknown>; events: TraceEventInput[] } {
    const events: TraceEventInput[] = [];
    const handle = {
      id: 'child-1',
      _traceWriter: { write: async (e: TraceEventInput) => { events.push(e); } },
      _currentTrace: { turnCount: 1 },
      _lastStopReason: 'end_turn',
      _billingContext: { total: undefined },
    } as unknown as SubagentHandleImpl<unknown>;
    return { handle, events };
  }

  it('stamps blocked + blockedReason (not incomplete) on a blocked child', async () => {
    const { handle, events } = fakeHandle();
    await emitSuccessfulHandoff(handle, msg(SCOPE_JSON), Date.now());
    const p = events[0]?.payload as Record<string, unknown>;
    expect(p['transition']).toBe('succeeded');
    expect(p['blocked']).toBe(true);
    expect(p['blockedReason']).toBe('scope_check: requires implementation: skill tool invocation');
    expect(p['incomplete']).toBeUndefined();
    expect(SubagentLifecyclePayloadSchema.safeParse(p).success).toBe(true);
  });

  it('omits the fields for a clean child', async () => {
    const { handle, events } = fakeHandle();
    await emitSuccessfulHandoff(handle, msg('All good.'), Date.now());
    expect(events[0]?.payload).not.toHaveProperty('blocked');
    expect(blockedLifecycleFields('All good.')).toEqual({});
  });
});
