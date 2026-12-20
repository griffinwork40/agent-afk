/**
 * Tests for `extractOutputText` — the blocked-banner path on the background
 * job result helper.  Item 4 of #5934: no test previously covered the blocked
 * banner on the background / `/bgsub` / compose / skill-fork result paths;
 * this file pins the behaviour of the shared helper used by all of them.
 */

import { describe, it, expect } from 'vitest';
import { extractOutputText } from './background-registry.result.js';
import { buildResultFromMessage } from './subagent/result.js';
import type { Message } from './types.js';

function msg(content: string): Message {
  return { role: 'assistant', content, timestamp: new Date() };
}

const SCOPE_JSON = [
  '```',
  '{',
  '  "findings": "The task asks me to invoke the skill tool.",',
  '  "scope_check": "requires implementation: skill tool invocation",',
  '  "boundary_flag": "none"',
  '}',
  '```',
].join('\n');

const BLOCKED_TS = [
  'I looked at the repo.',
  '',
  '**Blocked**',
  '- What blocks: I have no `skill` tool on this surface',
  '- What must change to unblock: dispatch a general-purpose agent',
  '- What has already been done: read the SKILL.md',
].join('\n');

describe('extractOutputText — blocked banner (item 4, #5934)', () => {
  it('prepends the BLOCKED banner for a scope_check refusal on a completed job', () => {
    const result = buildResultFromMessage('sub-1', 'succeeded', msg(SCOPE_JSON), undefined);
    const out = extractOutputText(result, 'completed');
    expect(out).toMatch(/^\[⚠ BLOCKED/);
    expect(out).toContain('requires implementation: skill tool invocation');
    expect(out).toContain(SCOPE_JSON);
  });

  it('prepends the BLOCKED banner for a Blocked terminal-state refusal on a completed job', () => {
    const result = buildResultFromMessage('sub-1', 'succeeded', msg(BLOCKED_TS), undefined);
    const out = extractOutputText(result, 'completed');
    expect(out).toMatch(/^\[⚠ BLOCKED/);
    expect(out).toContain('no `skill` tool');
    expect(out).toContain('Do not treat the text below as a completed result');
    expect(out).toContain('To unblock:');
  });

  it('does NOT prepend the BLOCKED banner for a clean completed job', () => {
    const result = buildResultFromMessage('sub-1', 'succeeded',
      msg('All findings are here.\n\n**Done**\n- What was done: read files'), undefined);
    const out = extractOutputText(result, 'completed');
    expect(out).not.toContain('BLOCKED');
    expect(out).toContain('All findings are here.');
  });

  it('returns the error string for a failed job and ignores blocked detection', () => {
    const result = buildResultFromMessage('sub-fail', 'failed', msg(''), undefined);
    // Override with a real error field (buildResultFromMessage doesn't set error on 'failed' status)
    const withError = { ...result, error: { name: 'Error', message: 'something went wrong' } };
    const out = extractOutputText(withError, 'failed');
    expect(out).toContain('Subagent failed');
    expect(out).toContain('something went wrong');
    expect(out).not.toContain('BLOCKED');
  });

  it('stacks BLOCKED and PARTIAL banners when the job also hit the tool-use cap', () => {
    // Build a result that is both blocked (scope_check) and incomplete (capped).
    const base = buildResultFromMessage('sub-capped', 'succeeded', msg(SCOPE_JSON), undefined);
    const cappedResult = { ...base, stopReason: 'tool_use_loop_capped' };
    const out = extractOutputText(cappedResult, 'completed');
    expect(out).toContain('BLOCKED');
    expect(out).toContain('PARTIAL RESULT');
  });
});
