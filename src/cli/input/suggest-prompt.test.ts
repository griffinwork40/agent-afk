/**
 * Tests for `src/cli/input/suggest-prompt.ts` — the empty-prompt suggestion
 * prompt builder and its acceptance guard. Pure: no provider, no REPL, no env.
 */

import { describe, it, expect } from 'vitest';
import {
  buildPromptSuggestionSystem,
  buildPromptSuggestionUser,
  hasSuggestionGrounding,
  isEchoOfLastInput,
  isValidPromptSuggestion,
  normalizePromptSuggestion,
  extractOutcome,
} from './suggest-prompt.js';
import { createSuggestEngine } from './suggest.js';
import type { SuggestContext } from './suggest.js';

function makeCtx(overrides: Partial<SuggestContext> = {}): SuggestContext {
  return {
    model: 'claude-sonnet-4-5',
    cwd: '/home/user/my-project',
    getHistory: () => [],
    getDropdownTopCandidate: () => null,
    getTranscriptTail: () => '',
    getRecentCommands: () => [],
    llmEnabled: () => true,
    promptSuggestEnabled: () => true,
    ...overrides,
  };
}

describe('buildPromptSuggestionSystem', () => {
  it('allows a question, a request or silence without assuming approval', () => {
    const sys = buildPromptSuggestionSystem();
    expect(sys).toMatch(/one short question or request/i);
    expect(sys).not.toMatch(/imperative|no trailing punctuation/i);
    expect(sys).toMatch(/do not treat an agent recommendation as user approval/i);
    expect(sys).toMatch(/empty string/);
  });

  it('references session arc and outcome in the system prompt', () => {
    const sys = buildPromptSuggestionSystem();
    expect(sys).toMatch(/session arc/);
    expect(sys).toMatch(/outcome/);
  });
});

describe('buildPromptSuggestionUser', () => {
  it('includes the cwd basename, not the full path', () => {
    const user = buildPromptSuggestionUser(makeCtx({ cwd: '/home/user/my-project' }));
    expect(user).toContain('cwd: my-project');
    expect(user).not.toContain('/home/user');
  });

  it('includes user arc and outcome when structured access is available', () => {
    const user = buildPromptSuggestionUser(
      makeCtx({
        getUserArc: () => ['fix the parser', 'run the tests'],
        getLastAssistantResponse: () => 'I fixed it.\n\n**Done**\n- Parser fixed\n- Tests pass',
        getTranscriptTail: () => 'user: run the tests\nassistant: done',
      }),
    );
    expect(user).toContain('session so far:');
    expect(user).toContain('fix the parser');
    expect(user).toContain('last request: run the tests');
    expect(user).toContain('**Done**');
  });

  it('falls back to transcript tail when structured access is absent', () => {
    const user = buildPromptSuggestionUser(
      makeCtx({
        getRecentCommands: () => ['/review', '/ship'],
        getTranscriptTail: () => 'user: fix the parser\nassistant: done',
      }),
    );
    expect(user).toContain('/review');
    expect(user).toContain('fix the parser');
  });

  it('omits empty sections rather than emitting blank labels', () => {
    const user = buildPromptSuggestionUser(makeCtx());
    expect(user).not.toContain('recent commands:');
    expect(user).not.toContain('what just happened:');
    expect(user).not.toContain('session so far:');
    expect(user).not.toContain('outcome:');
  });

  it('caps how many recent commands are sent in fallback path', () => {
    const many = Array.from({ length: 20 }, (_, i) => `/cmd${i}`);
    const user = buildPromptSuggestionUser(makeCtx({ getRecentCommands: () => many }));
    expect(user).toContain('/cmd4');
    expect(user).not.toContain('/cmd5');
  });

  it('caps a very long latest request with bounded head and tail excerpts', () => {
    const longInput = `${'head'.repeat(500)}tail-tail-tail`;
    const user = buildPromptSuggestionUser(
      makeCtx({
        getUserArc: () => [longInput],
        getLastAssistantResponse: () => 'Short response',
        getTranscriptTail: () => `user: ${longInput}\nassistant: Short response`,
      }),
    );
    const line = user.split('\n').find((entry) => entry.startsWith('last request: '))!;
    const request = line.slice('last request: '.length);
    expect(line.length).toBeLessThanOrEqual('last request: '.length + 1_000);
    expect(request.startsWith('head'.repeat(125))).toBe(true);
    expect(user).not.toContain('session so far:');
    expect(request.endsWith('tail-tail-tail')).toBe(true);
    expect(request).toContain(' … ');
  });

  it('preserves the original request, recent chronology, and bounded assistant substance', () => {
    const first = 'build the dashboard and keep the widget layout stable';
    const latest = 'ship the dashboard now';
    const user = buildPromptSuggestionUser(
      makeCtx({
        getUserArc: () => [first, 'investigate the widget', 'test the widget', latest],
        getLastAssistantResponse: () => 'The widget now preserves layout state.\n\n**Done**\nDashboard shipped',
        getTranscriptTail: () => `user: ${latest}\nassistant: Dashboard shipped`,
      }),
    );
    const arc = user.split('\n').find((entry) => entry.startsWith('session so far: '))!;
    expect(arc).toBe(`session so far: ${first} → investigate the widget → test the widget`);
    expect(arc).not.toContain(latest);
    expect(user).toContain(`last request: ${latest}`);
    expect(user).toContain('The widget now preserves layout state.');
    expect(user).toContain('**Done**');
  });

  it('re-exports extractOutcome from suggest-prompt.context', () => {
    // Verify the re-export works for backward compat.
    expect(typeof extractOutcome).toBe('function');
  });

  it('passes secrets through in egress', () => {
    const leaked = 'user: deploy with sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const user = buildPromptSuggestionUser(makeCtx({ getTranscriptTail: () => leaked }));
    expect(user).toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  });
});

describe('hasSuggestionGrounding', () => {
  it('is false at the startup prompt (no completed turn yet)', () => {
    expect(hasSuggestionGrounding(makeCtx({ getTranscriptTail: () => '' }))).toBe(false);
  });

  it('is false when the transcript tail is only whitespace', () => {
    expect(hasSuggestionGrounding(makeCtx({ getTranscriptTail: () => '  \n ' }))).toBe(false);
  });

  it('ignores cross-session history — a stale ring alone is not grounding', () => {
    // The history ring is loaded from disk at startup, so it holds the PREVIOUS
    // session's commands. It must not by itself unlock a suggestion.
    const ctx = makeCtx({
      getTranscriptTail: () => '',
      getRecentCommands: () => ['/review', '/ship'],
      getHistory: () => ['/review', '/ship'],
    });
    expect(hasSuggestionGrounding(ctx)).toBe(false);
  });

  it('is true once a turn has completed in this session', () => {
    const ctx = makeCtx({ getTranscriptTail: () => 'user: fix the parser\nassistant: done' });
    expect(hasSuggestionGrounding(ctx)).toBe(true);
  });
});

describe('isValidPromptSuggestion', () => {
  const accepted = [
    'run the failing tests',
    '/review the open PR',
    'explain why the daemon restarts',
  ];
  for (const s of accepted) {
    it(`accepts ${JSON.stringify(s)}`, () => {
      expect(isValidPromptSuggestion(s)).toBe(true);
    });
  }

  const rejected: [string, string][] = [
    ['', 'empty'],
    ['   ', 'whitespace only'],
    [' leading space', 'leading whitespace would render detached from the caret'],
    ['line one\nline two', 'multi-line cannot render on one input row'],
    ['fix the bug\u2028rm -rf /tmp/x', 'U+2028 is a line terminator many terminals render as a break'],
    ['para one\u2029para two', 'U+2029 is a line terminator many terminals render as a break'],
    ['a'.repeat(121), 'over the length ceiling'],
    ["I cannot suggest anything useful", 'refusal'],
    ['Sorry, there is nothing to do', 'refusal'],
    ['N/A', 'refusal'],
  ];
  for (const [s, why] of rejected) {
    it(`rejects ${JSON.stringify(s.slice(0, 24))} — ${why}`, () => {
      expect(isValidPromptSuggestion(s)).toBe(false);
    });
  }
});

describe('normalizePromptSuggestion', () => {
  it('trims surrounding whitespace', () => {
    expect(normalizePromptSuggestion('  run the tests  ')).toBe('run the tests');
  });

  it('unwraps a fully double-quoted reply', () => {
    expect(normalizePromptSuggestion('"run the tests"')).toBe('run the tests');
  });

  it('unwraps a fully single-quoted reply', () => {
    expect(normalizePromptSuggestion("'run the tests'")).toBe('run the tests');
  });

  it('drops a single trailing period', () => {
    expect(normalizePromptSuggestion('run the tests.')).toBe('run the tests');
  });

  it('keeps a trailing question mark', () => {
    expect(normalizePromptSuggestion('why did the daemon restart?')).toBe(
      'why did the daemon restart?',
    );
  });

  it('does not strip an internal quote', () => {
    expect(normalizePromptSuggestion('grep for "TODO"')).toBe('grep for "TODO"');
  });

  it('returns null for a refusal', () => {
    expect(normalizePromptSuggestion('I cannot help with that')).toBeNull();
  });

  it('returns null for an empty reply', () => {
    expect(normalizePromptSuggestion('   ')).toBeNull();
  });

  it('returns null for a multi-line reply', () => {
    expect(normalizePromptSuggestion('do this\nthen that')).toBeNull();
  });
});

describe('isEchoOfLastInput', () => {
  it('returns true when suggestion matches the last user message (case-insensitive)', () => {
    const ctx = makeCtx({
      getTranscriptTail: () =>
        'user: fix the parser\nassistant: done',
    });
    expect(isEchoOfLastInput('fix the parser', ctx)).toBe(true);
    // Case-insensitive
    expect(isEchoOfLastInput('FIX THE PARSER', ctx)).toBe(true);
    // Leading/trailing whitespace trimmed
    expect(isEchoOfLastInput('  fix the parser  ', ctx)).toBe(true);
  });

  it('returns false when suggestion differs from the last user message', () => {
    const ctx = makeCtx({
      getTranscriptTail: () =>
        'user: fix the parser\nassistant: done',
    });
    expect(isEchoOfLastInput('run the tests', ctx)).toBe(false);
    expect(isEchoOfLastInput('fix the parser now', ctx)).toBe(false);
  });

  it('returns false when the transcript is empty', () => {
    const ctx = makeCtx({ getTranscriptTail: () => '' });
    expect(isEchoOfLastInput('fix the parser', ctx)).toBe(false);
  });

  it('extracts the newest user message from multi-turn transcripts (newest-first order)', () => {
    // getTranscriptTail() emits turns newest-first. The FIRST "user: " line
    // in the string is therefore the most-recent turn; isEchoOfLastInput
    // scans forward and matches it — NOT the last (oldest) "user: " line.
    const ctx = makeCtx({
      getTranscriptTail: () =>
        'user: newest message\nassistant: newest reply\nuser: older message\nassistant: older reply',
    });
    // The newest (first) "user: " line is "newest message" — echo guard fires.
    expect(isEchoOfLastInput('newest message', ctx)).toBe(true);
    // The older (later) "user: " line is NOT the target — no echo guard.
    expect(isEchoOfLastInput('older message', ctx)).toBe(false);
  });

  it('compares against newest turn in newest-first transcript (regression)', () => {
    // Explicit regression test: with a newest-first transcript, the forward scan
    // must find the FIRST "user: " line (newest), not the LAST (oldest). If the
    // scan were reversed, 'older msg' would match and 'newest msg' would not.
    const ctx = makeCtx({
      getTranscriptTail: () =>
        'user: newest msg\nassistant: reply\nuser: older msg\nassistant: reply',
    });
    expect(isEchoOfLastInput('newest msg', ctx)).toBe(true);
    expect(isEchoOfLastInput('older msg', ctx)).toBe(false);
  });
});

describe('generatePromptSuggestion — echo guard', () => {
  function enabledCtx(overrides: Partial<SuggestContext> = {}): SuggestContext {
    return makeCtx({
      llmEnabled: () => true,
      promptSuggestEnabled: () => true,
      getTranscriptTail: () => 'user: fix the parser\nassistant: done',
      ...overrides,
    });
  }

  it('preserves a conversational question including its punctuation', async () => {
    const question = 'which inputs still fail?';
    const engine = createSuggestEngine({ completeFn: async () => question });
    await engine.primePromptSuggestion(enabledCtx({
      getTranscriptTail: () => 'user: check the parser\nassistant: some inputs still fail',
    }));
    expect(engine.peekPromptSuggestion()).toBe(question);
  });

  it('returns null when the model echoes the last user input', async () => {
    // The model returns the exact last user message — the echo guard must discard it.
    const engine = createSuggestEngine({
      completeFn: async () => 'fix the parser',
    });
    await engine.primePromptSuggestion(enabledCtx());
    expect(engine.peekPromptSuggestion()).toBeNull();
  });

  it('returns the suggestion when it differs from the last user input', async () => {
    // A different, valid suggestion should still be stored.
    const engine = createSuggestEngine({
      completeFn: async () => 'run the failing tests',
    });
    await engine.primePromptSuggestion(enabledCtx());
    expect(engine.peekPromptSuggestion()).toBe('run the failing tests');
  });

  it('drops the cut-off final word when the proposal hit the token cap', async () => {
    const engine = createSuggestEngine({
      completeFn: async () => ({ text: 'run the failing tests in suggest-tie', stopReason: 'max_tokens' as const }),
    });
    await engine.primePromptSuggestion(enabledCtx());
    expect(engine.peekPromptSuggestion()).toBe('run the failing tests in');
  });
});
