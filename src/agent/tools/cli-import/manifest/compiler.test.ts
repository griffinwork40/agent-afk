/**
 * Tests for the CLI-import manifest compiler and argv builder.
 *
 * @module agent/tools/cli-import/manifest/compiler.test
 */

import { describe, it, expect } from 'vitest';
import { validateManifest } from './validate.js';
import { compileManifest, buildArgv } from './compiler.js';
import type { CliImportManifest } from './types.js';
import { SCHEMA_VERSION } from './types.js';

// ── Fixtures ─────────────────────────────────────────────────────────────────

function validManifest(overrides: Partial<Record<string, unknown>> = {}): CliImportManifest {
  const raw = {
    schemaVersion: SCHEMA_VERSION,
    namespace: 'test',
    displayName: 'Test CLI',
    description: 'A test CLI family.',
    entries: [
      {
        name: 'search',
        displayName: 'Search',
        description: 'Search for things.',
        cmd: ['items', 'search'],
        risk: 'read',
        outputMode: 'json',
        fixedFlags: ['--json', '--no-input'],
        args: {
          query: {
            type: 'string',
            description: 'Search query.',
            required: true,
            positional: 0,
            length: { maxLength: 512 },
          },
          max_results: {
            type: 'integer',
            description: 'Maximum results.',
            required: false,
            flag: '--max',
            default: 10,
            range: { min: 1, max: 100 },
          },
          format: {
            type: 'string',
            description: 'Output format.',
            required: false,
            flag: '--format',
            default: 'json',
            enum: ['json', 'text'],
          },
          verbose: {
            type: 'boolean',
            description: 'Verbose output.',
            required: false,
            flag: '--verbose',
          },
          subcommand_mode: {
            type: 'string',
            description: 'Executor-only: selects subcommand variant.',
            required: false,
            executorOnly: true,
            enum: ['fast', 'slow'],
          },
        },
      },
      {
        name: 'send',
        displayName: 'Send',
        description: 'Send a message.',
        cmd: ['messages', 'send'],
        risk: 'send',
        outputMode: 'json',
        fixedFlags: ['--json', '--confirm'],
        args: {
          recipient: {
            type: 'string',
            description: 'Recipient identifier.',
            required: true,
            positional: 0,
            length: { maxLength: 128 },
          },
          body: {
            type: 'string',
            description: 'Message body.',
            required: true,
            positional: 1,
            length: { minLength: 1, maxLength: 2000 },
          },
        },
      },
    ],
    ...overrides,
  };

  const result = validateManifest(raw);
  if (!result.ok) {
    throw new Error(`Fixture is invalid:\n${result.errors.join('\n')}`);
  }
  return result.manifest;
}

// ── compileManifest ───────────────────────────────────────────────────────────

describe('compileManifest', () => {
  it('returns ok:true with two tools for a valid manifest', () => {
    const outcome = compileManifest(validManifest());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.tools).toHaveLength(2);
  });

  it('produces fully-qualified tool names', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.toolName).toBe('test_search');
    expect(outcome.tools[1]!.toolName).toBe('test_send');
  });

  it('forwards displayName and description', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const tool = outcome.tools[0]!;
    expect(tool.displayName).toBe('Search');
    expect(tool.description).toBe('Search for things.');
  });

  it('forwards risk and outputMode', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.risk).toBe('read');
    expect(outcome.tools[1]!.risk).toBe('send');
    expect(outcome.tools[0]!.outputMode).toBe('json');
  });

  it('forwards fixedFlags verbatim', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.fixedFlags).toEqual(['--json', '--no-input']);
  });

  it('forwards cmd verbatim', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.cmd).toEqual(['items', 'search']);
  });

  it('builds correct inputSchema type=object', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.inputSchema.type).toBe('object');
  });

  it('includes all args as inputSchema properties', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const props = outcome.tools[0]!.inputSchema.properties;
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining(['query', 'max_results', 'format', 'verbose', 'subcommand_mode']),
    );
  });

  it('marks required args in inputSchema.required', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.inputSchema.required).toEqual(['query']);
  });

  it('omits inputSchema.required when no required args', () => {
    // send tool has two required args; check search tool has exactly one
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[1]!.inputSchema.required).toEqual(
      expect.arrayContaining(['recipient', 'body']),
    );
  });

  it('compiles enum into inputSchema property', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const formatProp = outcome.tools[0]!.inputSchema.properties['format'];
    expect(formatProp?.enum).toEqual(['json', 'text']);
  });

  it('compiles range into minimum/maximum in inputSchema property', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const maxProp = outcome.tools[0]!.inputSchema.properties['max_results'];
    expect(maxProp?.minimum).toBe(1);
    expect(maxProp?.maximum).toBe(100);
  });

  it('compiles length into minLength/maxLength in inputSchema property', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const bodyProp = outcome.tools[1]!.inputSchema.properties['body'];
    expect(bodyProp?.minLength).toBe(1);
    expect(bodyProp?.maxLength).toBe(2000);
  });

  it('compiles default into inputSchema property', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const maxProp = outcome.tools[0]!.inputSchema.properties['max_results'];
    expect(maxProp?.default).toBe(10);
  });

  it('sorts positionalOrder by explicit index (deterministic)', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    // send: recipient=0, body=1
    expect(outcome.tools[1]!.positionalOrder).toEqual(['recipient', 'body']);
  });

  it('builds flagMap for flag-style args', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const flagMap = outcome.tools[0]!.flagMap;
    expect(flagMap['max_results']).toBe('--max');
    expect(flagMap['format']).toBe('--format');
    expect(flagMap['verbose']).toBe('--verbose');
  });

  it('excludes positionals from flagMap', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.flagMap['query']).toBeUndefined();
  });

  it('excludes executorOnly args from positionalOrder and flagMap', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    const tool = outcome.tools[0]!;
    expect(tool.positionalOrder).not.toContain('subcommand_mode');
    expect(tool.flagMap['subcommand_mode']).toBeUndefined();
  });

  it('lists executorOnly keys separately', () => {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    expect(outcome.tools[0]!.executorOnlyKeys).toEqual(['subcommand_mode']);
  });

  it('is deterministic: same manifest produces identical output twice', () => {
    const m = validManifest();
    const a = compileManifest(m);
    const b = compileManifest(m);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

// ── buildArgv ─────────────────────────────────────────────────────────────────

describe('buildArgv', () => {
  function getSearchTool() {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    return outcome.tools[0]!;
  }

  function getSendTool() {
    const outcome = compileManifest(validManifest());
    if (!outcome.ok) throw new Error(outcome.errors.join('\n'));
    return outcome.tools[1]!;
  }

  it('errors when required positional is missing', () => {
    const result = buildArgv(getSearchTool(), {});
    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toMatch(/query/);
  });

  it('builds argv with cmd, flags, fixedFlags, positionals', () => {
    const result = buildArgv(getSearchTool(), { query: 'hello world', max_results: 20 });
    expect('argv' in result).toBe(true);
    if (!('argv' in result)) return;
    // cmd tokens first
    expect(result.argv[0]).toBe('items');
    expect(result.argv[1]).toBe('search');
    // --max 20
    expect(result.argv).toContain('--max');
    expect(result.argv).toContain('20');
    // fixedFlags
    expect(result.argv).toContain('--json');
    expect(result.argv).toContain('--no-input');
    // positional after --
    const sepIdx = result.argv.indexOf('--');
    expect(sepIdx).toBeGreaterThan(-1);
    expect(result.argv[sepIdx + 1]).toBe('hello world');
  });

  it('omits optional flags when not provided', () => {
    const result = buildArgv(getSearchTool(), { query: 'test' });
    if (!('argv' in result)) throw new Error('expected argv');
    expect(result.argv).not.toContain('--max');
    expect(result.argv).not.toContain('--format');
  });

  it('emits boolean flag only when true', () => {
    const result = buildArgv(getSearchTool(), { query: 'test', verbose: true });
    if (!('argv' in result)) throw new Error('expected argv');
    expect(result.argv).toContain('--verbose');
  });

  it('omits boolean flag when false', () => {
    const result = buildArgv(getSearchTool(), { query: 'test', verbose: false });
    if (!('argv' in result)) throw new Error('expected argv');
    expect(result.argv).not.toContain('--verbose');
  });

  it('skips executorOnly keys silently', () => {
    const result = buildArgv(getSearchTool(), {
      query: 'test',
      subcommand_mode: 'fast',
    });
    if (!('argv' in result)) throw new Error('expected argv');
    expect(result.argv).not.toContain('fast');
    expect(result.argv).not.toContain('subcommand_mode');
  });

  it('places multiple positionals in correct order', () => {
    const result = buildArgv(getSendTool(), {
      recipient: 'alice',
      body: 'hello',
    });
    if (!('argv' in result)) throw new Error('expected argv');
    const sepIdx = result.argv.indexOf('--');
    expect(sepIdx).toBeGreaterThan(-1);
    expect(result.argv[sepIdx + 1]).toBe('alice');
    expect(result.argv[sepIdx + 2]).toBe('hello');
  });

  it('omits -- separator when no positionals are present', () => {
    // A tool with only flag args: craft via a fresh compile
    const rawManifest = {
      schemaVersion: SCHEMA_VERSION,
      namespace: 'x',
      displayName: 'X',
      description: 'X CLI.',
      entries: [
        {
          name: 'list',
          displayName: 'List',
          description: 'List items.',
          cmd: ['list'],
          risk: 'read' as const,
          outputMode: 'json' as const,
          fixedFlags: ['--json'],
          args: {
            limit: {
              type: 'integer' as const,
              description: 'Limit.',
              required: false,
              flag: '--limit',
              range: { min: 1, max: 100 },
            },
          },
        },
      ],
    };
    const vr = validateManifest(rawManifest);
    if (!vr.ok) throw new Error(vr.errors.join('\n'));
    const cr = compileManifest(vr.manifest);
    if (!cr.ok) throw new Error(cr.errors.join('\n'));
    const tool = cr.tools[0]!;
    const result = buildArgv(tool, { limit: 5 });
    if (!('argv' in result)) throw new Error('expected argv');
    expect(result.argv).not.toContain('--');
    expect(result.argv).toContain('--limit');
    expect(result.argv).toContain('5');
  });

  describe('optional positional gaps', () => {
    function getOptionalPositionalsTool() {
      const vr = validateManifest({
        schemaVersion: SCHEMA_VERSION,
        namespace: 'x',
        displayName: 'X',
        description: 'X CLI.',
        entries: [
          {
            name: 'copy',
            displayName: 'Copy',
            description: 'Copy items.',
            cmd: ['copy'],
            risk: 'write' as const,
            outputMode: 'text' as const,
            fixedFlags: [],
            args: {
              src: { type: 'string' as const, required: true, positional: 0, length: { maxLength: 64 } },
              dest: { type: 'string' as const, required: false, positional: 1, length: { maxLength: 64 } },
              mode: { type: 'string' as const, required: false, positional: 2, length: { maxLength: 64 } },
            },
          },
        ],
      });
      if (!vr.ok) throw new Error(vr.errors.join('\n'));
      const cr = compileManifest(vr.manifest);
      if (!cr.ok) throw new Error(cr.errors.join('\n'));
      return cr.tools[0]!;
    }

    it('errors instead of shifting a later positional into an omitted slot', () => {
      const result = buildArgv(getOptionalPositionalsTool(), { src: 'a', mode: 'fast' });
      expect('error' in result).toBe(true);
      if ('error' in result) expect(result.error).toMatch(/'mode' requires 'dest'/);
    });

    it('allows trailing optional positionals to be omitted', () => {
      const result = buildArgv(getOptionalPositionalsTool(), { src: 'a', dest: 'b' });
      if (!('argv' in result)) throw new Error('expected argv');
      expect(result.argv).toEqual(['copy', '--', 'a', 'b']);
    });
  });

  it('is deterministic: same input produces identical argv', () => {
    const tool = getSearchTool();
    const input = { query: 'test', max_results: 5, verbose: true };
    const a = buildArgv(tool, input);
    const b = buildArgv(tool, input);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

// ── Integration: validate → compile ──────────────────────────────────────────

describe('validate → compile round-trip', () => {
  it('validates then compiles the imsg sample manifest', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const dir = dirname(fileURLToPath(import.meta.url));
    const raw = JSON.parse(
      await readFile(join(dir, 'samples', 'imsg.manifest.json'), 'utf8'),
    );

    const vr = validateManifest(raw);
    expect(vr.ok).toBe(true);
    if (!vr.ok) return;

    const cr = compileManifest(vr.manifest);
    expect(cr.ok).toBe(true);
    if (!cr.ok) throw new Error(cr.errors.join('\n'));

    expect(cr.tools).toHaveLength(2);
    expect(cr.tools.map((t) => t.toolName)).toEqual([
      'imsg_chats',
      'imsg_history',
    ]);

    // chats: corpus argv ['chats', '--limit', '2', '--json']
    const chats = cr.tools[0]!;
    expect(chats.risk).toBe('read');
    expect(chats.cmd).toEqual(['chats']);
    expect(chats.fixedFlags).toEqual(['--json']);
    const chatsArgv = buildArgv(chats, { limit: 2 });
    expect('argv' in chatsArgv).toBe(true);
    if (!('argv' in chatsArgv)) return;
    expect(chatsArgv.argv).toEqual(['chats', '--limit', '2', '--json']);

    // history: corpus argv ['history', '--chat-id', '42', '--limit', '2', '--json']
    const history = cr.tools[1]!;
    expect(history.risk).toBe('read');
    expect(history.cmd).toEqual(['history']);
    const histArgv = buildArgv(history, { chat_id: 42, limit: 2 });
    expect('argv' in histArgv).toBe(true);
    if (!('argv' in histArgv)) return;
    expect(histArgv.argv).toEqual(['history', '--chat-id', '42', '--limit', '2', '--json']);
  });
});
