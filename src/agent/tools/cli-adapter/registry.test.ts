/**
 * Registry tests: a test-only second driver works with Gmail disabled and
 * alongside Gmail under a restrictive account allowlist, using its own
 * binary, flags and parser, with no change to shared execution code (#5773).
 *
 * @module agent/tools/cli-adapter/registry.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../utils/exec-file.js', () => ({
  execFileAsync: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
}));

import { CLI_TOOL_REGISTRY, enabledCliBindings, enabledCliToolSchemas } from './registry.js';
import { createCliAdapterHandlers } from './handler-factory.js';
import { buildCliToolSchemas } from './schema-builder.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';
import { GOG_DRIVER } from './drivers/gog.js';
import { execFileAsync } from '../../../utils/exec-file.js';
import { access } from 'node:fs/promises';
import type { CliDriver, CliToolBinding, CliToolManifest } from './types.js';

const mockExecFile = vi.mocked(execFileAsync);
const mockAccess = vi.mocked(access);

// ── Test-only second CLI ─────────────────────────────────────────────────────

const NOTES_MANIFEST: CliToolManifest = {
  entries: [
    {
      name: 'notes_find',
      description: 'Find notes',
      cmd: ['find'],
      risk: 'read',
      forcedFlags: ['--format=tsv'],
      args: {
        text: { type: 'string', required: true, positional: true },
        folder: { type: 'string', required: false, flag: '--folder' },
        account: { type: 'string', required: false, flag: '--profile' },
      },
    },
    {
      name: 'notes_share',
      description: 'Share a note',
      cmd: ['share'],
      risk: 'send',
      forcedFlags: [],
      args: { id: { type: 'string', required: true, positional: true } },
    },
  ],
};

let notesEnabled = true;
const notesPrepare = vi.fn<CliDriver['prepare']>((entry) => ({
  ok: true,
  invocation: { cmd: entry.cmd, extraArgs: ['--quiet'] },
}));

const NOTES_DRIVER: CliDriver = {
  displayName: 'notescli',
  isEnabled: () => notesEnabled,
  resolveBinary: () => '/fake/bin/notescli',
  binaryHint: 'Install notescli.',
  enableHint: 'Enable notescli.',
  driverArgs: [],
  prepare: notesPrepare,
  parseOutput: (stdout) => stdout.split('\n').map((line) => line.split('\t').join(' | ')).join('\n'),
};

const NOTES: CliToolBinding = { manifest: NOTES_MANIFEST, driver: NOTES_DRIVER };
const GMAIL: CliToolBinding = { manifest: GMAIL_MANIFEST, driver: GOG_DRIVER };
const REGISTRY = [GMAIL, NOTES];

const GMAIL_ONLY_FLAGS = ['--account', '--dry-run', '--gmail-no-send', '--json', '--no-input', '--wrap-untrusted'];
const GMAIL_ENV = ['AFK_GOG_BIN', 'AFK_GMAIL_ALLOW_SEND', 'AFK_GMAIL_NO_SEND', 'AFK_GMAIL_ACCOUNTS', 'AFK_GMAIL_DEFAULT_ACCOUNT'];

const signal = (): AbortSignal => new AbortController().signal;
const names = (registry: readonly CliToolBinding[]): string[] => enabledCliToolSchemas(registry).map((s) => s.name);

function expectNotesSpawn(argv: readonly string[]): void {
  expect(mockExecFile).toHaveBeenCalledOnce();
  const [binary, actual] = mockExecFile.mock.calls[0]!;
  expect(binary).toBe('/fake/bin/notescli');
  expect(actual).toEqual(argv);
  for (const flag of GMAIL_ONLY_FLAGS) expect(actual).not.toContain(flag);
}

describe('CLI tool registry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const name of GMAIL_ENV) vi.stubEnv(name, undefined);
    notesEnabled = true;
    mockAccess.mockResolvedValue(undefined);
    mockExecFile.mockResolvedValue({ stdout: 'a\tb\nc\td', stderr: '' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('production registry holds exactly the gmail/gog binding', () => {
    expect(CLI_TOOL_REGISTRY).toEqual([GMAIL]);
  });

  it('advertises nothing when every driver is disabled', () => {
    notesEnabled = false;
    expect(enabledCliBindings(REGISTRY)).toEqual([]);
    expect(enabledCliToolSchemas(REGISTRY)).toEqual([]);
  });

  it('advertises gmail schemas unchanged when gog is enabled', () => {
    vi.stubEnv('AFK_GOG_BIN', '/fake/bin/gog');
    expect(enabledCliToolSchemas([GMAIL])).toEqual(buildCliToolSchemas(GMAIL_MANIFEST));
  });

  it('rejects duplicate tool names across bindings', () => {
    expect(() => createCliAdapterHandlers([NOTES, NOTES])).toThrow(/Duplicate CLI-adapter tool name: notes_find/);
  });

  describe('second driver with gmail disabled', () => {
    it('advertises only the second driver', () => {
      expect(names(REGISTRY)).toEqual(['notes_find', 'notes_share']);
    });

    it('runs with its own binary, flags and parser', async () => {
      const result = await createCliAdapterHandlers(REGISTRY).get('notes_find')!(
        { text: 'groceries', folder: 'home', account: 'personal' },
        signal(),
      );
      expect(result.isError).toBeFalsy();
      expect(result.content).toBe('a | b\nc | d');
      // `account` is an ordinary manifest arg here: no Gmail resolution applies.
      expectNotesSpawn(['find', '--format=tsv', '--quiet', '--folder', 'home', '--profile', 'personal', '--', 'groceries']);
    });

    it('send-risk entries do not inherit the gmail send gate', async () => {
      const result = await createCliAdapterHandlers(REGISTRY).get('notes_share')!({ id: 'n1' }, signal());
      expect(result.isError).toBeFalsy();
      expectNotesSpawn(['share', '--quiet', '--', 'n1']);
    });

    it('gmail handlers stay registered but refuse without spawning', async () => {
      const result = await createCliAdapterHandlers(REGISTRY).get('gmail_search')!({ query: 'x' }, signal());
      expect(result.isError).toBe(true);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('a disabled second driver refuses without spawning', async () => {
      notesEnabled = false;
      const result = await createCliAdapterHandlers(REGISTRY).get('notes_find')!({ text: 'x' }, signal());
      expect(result).toMatchObject({ isError: true });
      expect(notesPrepare).not.toHaveBeenCalled();
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  describe('second driver alongside gmail with a restrictive allowlist', () => {
    beforeEach(() => {
      vi.stubEnv('AFK_GOG_BIN', '/fake/bin/gog');
      vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'only@example.com');
      vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'only@example.com');
    });

    it('advertises both, gmail first, in registry order', () => {
      expect(names(REGISTRY)).toEqual([
        'gmail_search', 'gmail_read', 'gmail_send', 'gmail_reply', 'gmail_forward',
        'notes_find', 'notes_share',
      ]);
    });

    it('the gmail allowlist still denies gmail calls', async () => {
      const result = await createCliAdapterHandlers(REGISTRY).get('gmail_search')!(
        { query: 'x', account: 'other@example.com' },
        signal(),
      );
      expect(result.isError).toBe(true);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('the second driver ignores the gmail allowlist and default account', async () => {
      const result = await createCliAdapterHandlers(REGISTRY).get('notes_find')!(
        { text: 'groceries', account: 'other@example.com' },
        signal(),
      );
      expect(result.isError).toBeFalsy();
      expectNotesSpawn(['find', '--format=tsv', '--quiet', '--profile', 'other@example.com', '--', 'groceries']);
    });
  });
});
