/**
 * Tests for the CLI-import manifest validator.
 *
 * TDD strict: every validation rule has at least one passing and one failing
 * fixture. Tests are ordered by the rule they exercise.
 *
 * @module agent/tools/cli-import/manifest/validate.test
 */

import { describe, it, expect } from 'vitest';
import { validateManifest } from './validate.js';
import type { CliImportManifest } from './types.js';
import { SCHEMA_VERSION } from './types.js';

// ── Minimal valid manifest ────────────────────────────────────────────────────

function minimalManifest(overrides: Record<string, unknown> = {}): unknown {
  return {
    schemaVersion: SCHEMA_VERSION,
    namespace: 'test',
    displayName: 'Test CLI',
    description: 'A test CLI family.',
    entries: [
      {
        name: 'do_thing',
        displayName: 'Do Thing',
        description: 'Does a thing.',
        cmd: ['do', 'thing'],
        risk: 'read',
        outputMode: 'json',
        fixedFlags: ['--json'],
        args: {
          query: {
            type: 'string',
            description: 'Search query.',
            required: true,
            positional: 0,
            length: { maxLength: 512 },
          },
        },
      },
    ],
    ...overrides,
  };
}

function minimalEntry(overrides: Record<string, unknown> = {}): unknown {
  return {
    name: 'do_thing',
    displayName: 'Do Thing',
    description: 'Does a thing.',
    cmd: ['do', 'thing'],
    risk: 'read',
    outputMode: 'json',
    fixedFlags: [],
    args: {},
    ...overrides,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function expectOk(raw: unknown): CliImportManifest {
  const result = validateManifest(raw);
  if (!result.ok) {
    throw new Error(`Expected valid manifest but got errors:\n${result.errors.join('\n')}`);
  }
  return result.manifest;
}

function expectErrors(raw: unknown, ...fragments: string[]): void {
  const result = validateManifest(raw);
  expect(result.ok, `Expected validation failure but it passed`).toBe(false);
  if (!result.ok) {
    for (const frag of fragments) {
      const matched = result.errors.some((e) => e.includes(frag));
      if (!matched) {
        throw new Error(
          `Expected an error containing '${frag}' but got:\n${result.errors.join('\n')}`,
        );
      }
    }
  }
}

// ── Top-level: schema version ────────────────────────────────────────────────

describe('schemaVersion', () => {
  it('accepts schemaVersion 1', () => {
    expectOk(minimalManifest());
  });

  it('rejects schemaVersion 2', () => {
    expectErrors(minimalManifest({ schemaVersion: 2 }), 'schemaVersion');
  });

  it('rejects missing schemaVersion', () => {
    const m = minimalManifest() as Record<string, unknown>;
    delete m['schemaVersion'];
    expectErrors(m, 'schemaVersion');
  });

  it('rejects string schemaVersion', () => {
    expectErrors(minimalManifest({ schemaVersion: '1' }), 'schemaVersion');
  });
});

// ── Top-level: unknown fields ────────────────────────────────────────────────

describe('unknown top-level fields', () => {
  it('rejects extra top-level field', () => {
    expectErrors(minimalManifest({ injected: true }), "unknown field 'injected'");
  });

  it('accepts exactly the known fields', () => {
    expectOk(minimalManifest());
  });
});

// ── Top-level: namespace ─────────────────────────────────────────────────────

describe('namespace', () => {
  it('accepts valid namespace', () => {
    expectOk(minimalManifest({ namespace: 'imsg' }));
  });

  it('rejects uppercase namespace', () => {
    expectErrors(minimalManifest({ namespace: 'Imsg' }), 'namespace');
  });

  it('rejects namespace with hyphen', () => {
    expectErrors(minimalManifest({ namespace: 'my-cli' }), 'namespace');
  });

  it('rejects empty namespace', () => {
    expectErrors(minimalManifest({ namespace: '' }), 'namespace');
  });

  it('rejects numeric-leading namespace', () => {
    expectErrors(minimalManifest({ namespace: '1abc' }), 'namespace');
  });
});

// ── Top-level: displayName ───────────────────────────────────────────────────

describe('manifest displayName', () => {
  it('accepts valid displayName', () => {
    expectOk(minimalManifest({ displayName: 'My CLI' }));
  });

  it('rejects empty displayName', () => {
    expectErrors(minimalManifest({ displayName: '' }), 'displayName');
  });

  it('rejects displayName over 128 chars', () => {
    expectErrors(minimalManifest({ displayName: 'a'.repeat(129) }), 'displayName');
  });
});

// ── Top-level: description ───────────────────────────────────────────────────

describe('manifest description', () => {
  it('accepts valid description', () => {
    expectOk(minimalManifest({ description: 'A CLI tool.' }));
  });

  it('rejects empty description', () => {
    expectErrors(minimalManifest({ description: '' }), 'description');
  });

  it('rejects description over 1024 chars', () => {
    expectErrors(minimalManifest({ description: 'x'.repeat(1025) }), 'description');
  });
});

// ── Top-level: executable path fields strictly rejected ──────────────────────

describe('executable path fields rejected', () => {
  it('rejects defaultBinary', () => {
    expectErrors(minimalManifest({ defaultBinary: '/usr/bin/cli' }), "field 'defaultBinary' is not allowed");
  });

  it('rejects binary', () => {
    expectErrors(minimalManifest({ binary: '/usr/bin/cli' }), "field 'binary' is not allowed");
  });

  it('rejects executable', () => {
    expectErrors(minimalManifest({ executable: '/usr/bin/cli' }), "field 'executable' is not allowed");
  });

  it('rejects executablePath', () => {
    expectErrors(minimalManifest({ executablePath: '/usr/bin/cli' }), "field 'executablePath' is not allowed");
  });

  it('rejects binaryPath', () => {
    expectErrors(minimalManifest({ binaryPath: '/usr/bin/cli' }), "field 'binaryPath' is not allowed");
  });
});

// ── Top-level: entries count ─────────────────────────────────────────────────

describe('entries count', () => {
  it('accepts single entry', () => {
    expectOk(minimalManifest());
  });

  it('rejects empty entries', () => {
    expectErrors(minimalManifest({ entries: [] }), 'entries');
  });

  it('rejects non-array entries', () => {
    expectErrors(minimalManifest({ entries: {} }), 'entries');
  });
});

// ── Entry: name ───────────────────────────────────────────────────────────────

describe('entry name', () => {
  it('accepts valid lowercase_underscore name', () => {
    expectOk(minimalManifest({ entries: [minimalEntry({ name: 'my_tool_42' })] }));
  });

  it('rejects uppercase name', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ name: 'My_Tool' })] }),
      'name',
    );
  });

  it('rejects name with hyphen', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ name: 'my-tool' })] }),
      'name',
    );
  });

  it('rejects name starting with digit', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ name: '1tool' })] }),
      'name',
    );
  });

  it('rejects duplicate entry names', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry(), minimalEntry()] }),
      'duplicate',
    );
  });
});

// ── Entry: unknown fields ─────────────────────────────────────────────────────

describe('entry unknown fields', () => {
  it('rejects unknown entry field', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ extra: true })] }),
      "unknown field 'extra'",
    );
  });
});

// ── Entry: cmd ────────────────────────────────────────────────────────────────

describe('entry cmd', () => {
  it('accepts valid cmd tokens', () => {
    expectOk(minimalManifest({ entries: [minimalEntry({ cmd: ['messages', 'list'] })] }));
  });

  it('rejects empty cmd', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ cmd: [] })] }),
      'cmd',
    );
  });

  it('rejects cmd token with shell metacharacter', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ cmd: ['msg;rm -rf /'] })] }),
      'metacharacter',
    );
  });

  it('rejects cmd token over 64 chars', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ cmd: ['a'.repeat(65)] })] }),
      'cmd token',
    );
  });
});

// ── Entry: risk ───────────────────────────────────────────────────────────────

describe('entry risk', () => {
  it('accepts read', () => { expectOk(minimalManifest({ entries: [minimalEntry({ risk: 'read' })] })); });
  it('accepts write', () => { expectOk(minimalManifest({ entries: [minimalEntry({ risk: 'write' })] })); });
  it('accepts send', () => { expectOk(minimalManifest({ entries: [minimalEntry({ risk: 'send' })] })); });

  it('rejects unknown risk', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ risk: 'admin' })] }),
      'risk',
    );
  });
});

// ── Entry: outputMode ─────────────────────────────────────────────────────────

describe('entry outputMode', () => {
  it('accepts json', () => { expectOk(minimalManifest({ entries: [minimalEntry({ outputMode: 'json' })] })); });
  it('accepts jsonl', () => { expectOk(minimalManifest({ entries: [minimalEntry({ outputMode: 'jsonl' })] })); });
  it('accepts text', () => { expectOk(minimalManifest({ entries: [minimalEntry({ outputMode: 'text' })] })); });

  it('rejects unknown outputMode', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ outputMode: 'xml' })] }),
      'outputMode',
    );
  });
});

// ── Entry: fixedFlags ─────────────────────────────────────────────────────────

describe('entry fixedFlags', () => {
  it('accepts valid long-form flags', () => {
    expectOk(
      minimalManifest({ entries: [minimalEntry({ fixedFlags: ['--json', '--no-input'] })] }),
    );
  });

  it('rejects single-dash flag', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ fixedFlags: ['-j'] })] }),
      "single-dash",
    );
  });

  it('rejects flag with shell metacharacter', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ fixedFlags: ['--flag=$(evil)'] })] }),
      'metacharacter',
    );
  });

  it('rejects flag over 128 chars', () => {
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ fixedFlags: ['--' + 'a'.repeat(127)] })] }),
      'fixedFlag',
    );
  });
});

// ── Arg: type ─────────────────────────────────────────────────────────────────

describe('arg type', () => {
  function entryWithArg(argOverrides: Record<string, unknown>): unknown {
    return minimalManifest({
      entries: [
        minimalEntry({
          args: {
            myarg: {
              type: 'string',
              required: false,
              positional: 0,
              length: { maxLength: 100 },
              ...argOverrides,
            },
          },
        }),
      ],
    });
  }

  it('accepts string type', () => { expectOk(entryWithArg({ type: 'string' })); });
  it('accepts number type', () => { expectOk(entryWithArg({ type: 'number', length: undefined, range: { min: 0, max: 1000 } })); });
  it('accepts integer type', () => { expectOk(entryWithArg({ type: 'integer', length: undefined, range: { min: 1, max: 100 } })); });
  it('accepts boolean type', () => { expectOk(entryWithArg({ type: 'boolean', length: undefined })); });

  it('rejects unknown type', () => {
    expectErrors(entryWithArg({ type: 'array' }), 'type');
  });
});

// ── Arg: positional / flag mutex ──────────────────────────────────────────────

describe('arg positional/flag mutex', () => {
  function entryWithArg(argOverrides: Record<string, unknown>): unknown {
    return minimalManifest({
      entries: [minimalEntry({ args: { myarg: { type: 'string', required: false, length: { maxLength: 100 }, ...argOverrides } } })],
    });
  }

  it('accepts positional-only', () => {
    expectOk(entryWithArg({ positional: 0 }));
  });

  it('accepts flag-only', () => {
    expectOk(entryWithArg({ flag: '--my-arg' }));
  });

  it('rejects both positional and flag', () => {
    expectErrors(entryWithArg({ positional: 0, flag: '--my-arg' }), 'mutually exclusive');
  });

  it('rejects neither positional nor flag', () => {
    expectErrors(entryWithArg({}), 'must have exactly one of');
  });

  it('accepts executorOnly with no positional or flag', () => {
    expectOk(entryWithArg({ executorOnly: true }));
  });

  it('rejects executorOnly with positional', () => {
    expectErrors(entryWithArg({ executorOnly: true, positional: 0 }), 'executorOnly');
  });

  it('rejects executorOnly with flag', () => {
    expectErrors(entryWithArg({ executorOnly: true, flag: '--x' }), 'executorOnly');
  });
});

// ── Arg: flag syntax ──────────────────────────────────────────────────────────

describe('arg flag syntax', () => {
  function entryWithFlag(flag: string): unknown {
    return minimalManifest({
      entries: [minimalEntry({ args: { myarg: { type: 'string', required: false, flag, length: { maxLength: 100 } } } })],
    });
  }

  it('accepts --long-form flag', () => { expectOk(entryWithFlag('--my-flag')); });
  it('rejects -short flag', () => { expectErrors(entryWithFlag('-f'), "must start with '--'"); });
  it('rejects flag with backtick', () => { expectErrors(entryWithFlag('--flag`x`'), 'metacharacter'); });
});

// ── Arg: enum ─────────────────────────────────────────────────────────────────

describe('arg enum', () => {
  function entryWithEnum(enumVal: unknown): unknown {
    return minimalManifest({
      entries: [minimalEntry({ args: { myarg: { type: 'string', required: false, flag: '--format', enum: enumVal } } })],
    });
  }

  it('accepts valid enum', () => {
    expectOk(entryWithEnum(['json', 'text']));
  });

  it('rejects empty enum', () => {
    expectErrors(entryWithEnum([]), 'non-empty');
  });

  it('rejects duplicate enum values', () => {
    expectErrors(entryWithEnum(['a', 'a']), 'duplicate');
  });

  it('rejects non-string enum values', () => {
    expectErrors(entryWithEnum([1, 2]), 'strings');
  });

  it.each(['integer', 'number', 'boolean'])('rejects enum on %s type', (type) => {
    expectErrors(
      minimalManifest({
        entries: [minimalEntry({ args: { myarg: { type, required: false, flag: '--n', enum: ['1', '2'] } } })],
      }),
      "'enum' is only valid for string type",
    );
  });
});

// ── Arg: range ────────────────────────────────────────────────────────────────

describe('arg range', () => {
  function entryWithRange(type: string, range: unknown): unknown {
    return minimalManifest({
      entries: [minimalEntry({ args: { myarg: { type, required: false, flag: '--n', range } } })],
    });
  }

  it('accepts valid range on integer', () => {
    expectOk(entryWithRange('integer', { min: 1, max: 100 }));
  });

  it('accepts range with only min', () => {
    expectOk(entryWithRange('number', { min: 0 }));
  });

  it('rejects range on string type', () => {
    expectErrors(entryWithRange('string', { min: 0, max: 10 }), 'range');
  });

  it('rejects range with min > max', () => {
    expectErrors(entryWithRange('integer', { min: 10, max: 5 }), 'min');
  });

  it('rejects range with no min or max', () => {
    expectErrors(entryWithRange('integer', {}), 'at least one of min/max');
  });

  it('rejects unknown range field', () => {
    expectErrors(entryWithRange('integer', { min: 0, step: 2 }), "unknown field 'step'");
  });
});

// ── Arg: length ───────────────────────────────────────────────────────────────

describe('arg length', () => {
  function entryWithLength(type: string, length: unknown): unknown {
    return minimalManifest({
      entries: [minimalEntry({ args: { myarg: { type, required: false, flag: '--s', length } } })],
    });
  }

  it('accepts valid length on string', () => {
    expectOk(entryWithLength('string', { maxLength: 500 }));
  });

  it('rejects length on integer type', () => {
    expectErrors(entryWithLength('integer', { maxLength: 10 }), 'length');
  });

  it('rejects length with minLength > maxLength', () => {
    expectErrors(entryWithLength('string', { minLength: 100, maxLength: 10 }), 'minLength');
  });

  it('rejects length with no minLength or maxLength', () => {
    expectErrors(entryWithLength('string', {}), 'at least one of minLength/maxLength');
  });

  it('rejects unknown length field', () => {
    expectErrors(entryWithLength('string', { maxLength: 10, exactLength: 5 }), "unknown field 'exactLength'");
  });
});

// ── Arg: unbounded string guard ───────────────────────────────────────────────

describe('unbounded string guard', () => {
  function entryWithStringArg(extras: Record<string, unknown>): unknown {
    return minimalManifest({
      entries: [minimalEntry({ args: { myarg: { type: 'string', required: false, flag: '--s', ...extras } } })],
    });
  }

  it('rejects string with no enum or maxLength', () => {
    expectErrors(entryWithStringArg({}), 'unbounded');
  });

  it('accepts string with enum', () => {
    expectOk(entryWithStringArg({ enum: ['a', 'b'] }));
  });

  it('accepts string with length.maxLength', () => {
    expectOk(entryWithStringArg({ length: { maxLength: 256 } }));
  });

  it('accepts executorOnly string with no bound (executor consumes it, not argv)', () => {
    // Build without the stray `flag` that the shared helper injects
    expectOk(
      minimalManifest({
        entries: [
          minimalEntry({
            args: {
              myarg: { type: 'string', required: false, executorOnly: true },
            },
          }),
        ],
      }),
    );
  });
});

// ── Arg: default validation ───────────────────────────────────────────────────

describe('arg default validation', () => {
  function entryWithDefault(argPartial: Record<string, unknown>): unknown {
    return minimalManifest({
      entries: [minimalEntry({ args: { myarg: { type: 'string', required: false, flag: '--s', length: { maxLength: 100 }, ...argPartial } } })],
    });
  }

  it('accepts default within enum', () => {
    expectOk(entryWithDefault({ enum: ['a', 'b'], default: 'a' }));
  });

  it('rejects default not in enum', () => {
    expectErrors(entryWithDefault({ enum: ['a', 'b'], default: 'c' }), "default");
  });

  it('accepts default within range', () => {
    expectOk(minimalManifest({
      entries: [minimalEntry({ args: { n: { type: 'integer', required: false, flag: '--n', range: { min: 1, max: 10 }, default: 5 } } })],
    }));
  });

  it('rejects default below range.min', () => {
    expectErrors(
      minimalManifest({
        entries: [minimalEntry({ args: { n: { type: 'integer', required: false, flag: '--n', range: { min: 1, max: 10 }, default: 0 } } })],
      }),
      'below range.min',
    );
  });

  it('rejects default above range.max', () => {
    expectErrors(
      minimalManifest({
        entries: [minimalEntry({ args: { n: { type: 'integer', required: false, flag: '--n', range: { min: 1, max: 10 }, default: 11 } } })],
      }),
      'above range.max',
    );
  });
});

// ── Positional index uniqueness ───────────────────────────────────────────────

describe('positional index uniqueness', () => {
  it('rejects duplicate positional indices', () => {
    expectErrors(
      minimalManifest({
        entries: [
          minimalEntry({
            args: {
              a: { type: 'string', required: true, positional: 0, length: { maxLength: 100 } },
              b: { type: 'string', required: true, positional: 0, length: { maxLength: 100 } },
            },
          }),
        ],
      }),
      'positional index 0',
    );
  });

  it('rejects a required positional after an optional one', () => {
    expectErrors(
      minimalManifest({
        entries: [
          minimalEntry({
            args: {
              a: { type: 'string', required: false, positional: 0, length: { maxLength: 100 } },
              b: { type: 'string', required: true, positional: 1, length: { maxLength: 100 } },
            },
          }),
        ],
      }),
      "required positional 'b' (index 1) follows optional positional 'a' (index 0)",
    );
  });

  it('accepts optional positionals after required ones', () => {
    expectOk(
      minimalManifest({
        entries: [
          minimalEntry({
            args: {
              a: { type: 'string', required: true, positional: 0, length: { maxLength: 100 } },
              b: { type: 'string', required: false, positional: 1, length: { maxLength: 100 } },
            },
          }),
        ],
      }),
    );
  });

  it('rejects non-contiguous positional indices', () => {
    expectErrors(
      minimalManifest({
        entries: [
          minimalEntry({
            args: {
              a: { type: 'string', required: true, positional: 0, length: { maxLength: 100 } },
              b: { type: 'string', required: true, positional: 2, length: { maxLength: 100 } },
            },
          }),
        ],
      }),
      'contiguous',
    );
  });

  it('accepts contiguous positional indices 0,1', () => {
    expectOk(
      minimalManifest({
        entries: [
          minimalEntry({
            args: {
              a: { type: 'string', required: true, positional: 0, length: { maxLength: 100 } },
              b: { type: 'string', required: false, positional: 1, length: { maxLength: 100 } },
            },
          }),
        ],
      }),
    );
  });
});

// ── Flag collision ────────────────────────────────────────────────────────────

describe('flag collision', () => {
  it('rejects two args with the same flag', () => {
    expectErrors(
      minimalManifest({
        entries: [
          minimalEntry({
            args: {
              a: { type: 'string', required: false, flag: '--format', enum: ['json'] },
              b: { type: 'string', required: false, flag: '--format', enum: ['text'] },
            },
          }),
        ],
      }),
      "both use flag '--format'",
    );
  });
});

// ── Namespace + name collision / length ───────────────────────────────────────

describe('fully-qualified name length', () => {
  it('rejects when namespace_name exceeds 64 chars', () => {
    // namespace=test (4) + _ (1) + name (60) = 65
    expectErrors(
      minimalManifest({ entries: [minimalEntry({ name: 'a'.repeat(60) })] }),
      'exceeds',
    );
  });
});

// ── Full sample: imsg manifest ────────────────────────────────────────────────

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

describe('imsg sample manifest', () => {
  it('validates the imsg sample manifest', async () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const raw = JSON.parse(
      await readFile(join(dir, 'samples', 'imsg.manifest.json'), 'utf8'),
    );
    const result = validateManifest(raw);
    if (!result.ok) {
      throw new Error(`imsg sample failed validation:\n${result.errors.join('\n')}`);
    }
    expect(result.manifest.namespace).toBe('imsg');
    expect(result.manifest.entries).toHaveLength(2);
  });

  it('imsg sample has no defaultBinary field', async () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const raw = JSON.parse(
      await readFile(join(dir, 'samples', 'imsg.manifest.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw['defaultBinary']).toBeUndefined();
    expect(raw['binary']).toBeUndefined();
    expect(raw['executable']).toBeUndefined();
  });
});
