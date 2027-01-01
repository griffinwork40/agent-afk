import { describe, expect, it } from 'vitest';
import { contacts, imsg } from '../../../../../tests/cli-import/corpus.js';
import { isSubcommandToken, resolveLimits, sanitizeText } from './grammar.js';
import { observedTokens, parseHelp, parseUsage } from './parse-help.js';
import { classifyRisk, proposeLocal } from './propose.js';

describe('parseHelp', () => {
  it('parses commands and options', () => {
    const root = parseHelp(imsg.help['']!);
    expect(root.commands.map(c => c.name)).toEqual(['chats', 'history', 'send']);
    const history = parseHelp(imsg.help['history']!);
    expect(history.options.map(o => [o.flag, o.value])).toEqual([['--chat-id', '<id>'], ['--limit', '<count>'], ['--json', null]]);
  });

  it('parses usage flags, literals, positionals and optional brackets', () => {
    expect(parseUsage('contacts search <name> --format json')).toMatchObject({
      words: ['search'], positionals: [{ name: 'name', optional: false }],
      flags: [{ flag: '--format', literal: 'json', optional: false }], unknown: [],
    });
    const u = parseUsage('x get [--verbose] [--page <n>] [<id>] $(evil)');
    expect(u.flags).toEqual([
      { flag: '--verbose', placeholder: null, literal: null, optional: true },
      { flag: '--page', placeholder: 'n', literal: null, optional: true },
    ]);
    expect(u.positionals).toEqual([{ name: 'id', optional: true }]);
    expect(u.unknown).toEqual(['$(evil)']);
  });

  it('observed tokens ignore free-text prose', () => {
    const t = observedTokens(parseHelp('Usage: imsg send --to <r>\nAlso try --delete-all and imsg nuke'));
    expect([...t.flags]).toEqual(['--to']);
    expect(t.words.has('nuke')).toBe(false);
  });
});

describe('proposeLocal', () => {
  it('quarantines rather than guesses', () => {
    expect(proposeLocal(['x'], parseHelp('Usage: tool x <a> -f\n'), 'List things')).toMatchObject({ ok: false });
    expect(proposeLocal(['x'], parseHelp('Usage: tool y\n'), 'List')).toMatchObject({ ok: false, reasons: [expect.stringMatching(/does not match/)] });
    expect(proposeLocal(['frob'], parseHelp('Usage: tool frob\n'), 'Frobnicate widgets')).toMatchObject({ ok: false, risk: null });
    expect(proposeLocal(['x'], parseHelp('Usage: tool x\nUsage: tool x <y>\n'), 'List')).toMatchObject({ ok: false });
  });

  it('builds lookup with a bounded positional', () => {
    const r = proposeLocal(['lookup'], parseHelp(contacts.help['lookup']!), 'Read one contact by ID');
    expect(r).toMatchObject({ ok: true, entry: { risk: 'read', args: { id: { positional: 0, length: { maxLength: 512 } } } } });
  });

  it('classifies send above write above read', () => {
    expect(classifyRisk(['send'], 'Send a message')).toBe('send');
    expect(classifyRisk(['list'], 'Delete and list')).toBe('write');
    expect(classifyRisk(['chats'], 'List recent chats')).toBe('read');
  });
});

describe('grammar', () => {
  it('fixed subcommand token grammar', () => {
    for (const ok of ['chats', 'chat-id', 'a1']) expect(isSubcommandToken(ok)).toBe(true);
    for (const bad of ['--help', '-x', 'Send', 'a;b', 'a b', '../x', '', 'a'.repeat(33), 'x--y']) expect(isSubcommandToken(bad)).toBe(false);
  });

  it('sanitizes ANSI and controls and caps length', () => {
    expect(sanitizeText('\x1b[31mred\x1b[0m\r\nok\x07', 100)).toBe('red\nok');
    expect(sanitizeText('abcdef', 3)).toBe('abc\n… (3 more chars)');
  });

  it('marker:false — over-length text is sliced without a newline or "more chars" suffix', () => {
    // A displayName over 64 chars must not gain a trailing newline or prose marker.
    const long = 'a'.repeat(80);
    const result = sanitizeText(long, 64, { marker: false });
    expect(result.length).toBe(64);
    expect(result).not.toContain('\n');
    expect(result).not.toContain('more chars');
  });

  it('marker:false — control characters are still stripped before the slice', () => {
    // Even with marker:false the sanitization step must run first so control
    // chars never appear in the output.
    const input = 'ab\x01cd\x07ef'.repeat(20); // 160 chars after stripping → 'abcdef'.repeat(20)
    const result = sanitizeText(input, 10, { marker: false });
    expect(result).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    expect(result.length).toBe(10);
    expect(result).not.toContain('more chars');
  });

  it('marker:false — text at or under the limit is returned unchanged (no regression)', () => {
    expect(sanitizeText('short', 10, { marker: false })).toBe('short');
    expect(sanitizeText('exact12345', 10, { marker: false })).toBe('exact12345');
  });

  it('ignores invalid limit overrides', () => {
    expect(resolveLimits({ maxDepth: -1, maxProbes: 1.5 })).toMatchObject({ maxDepth: 3, maxProbes: 32 });
  });
});
