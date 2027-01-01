/**
 * Tests for the readonly-git-surface module after the sandbox-readonly-bash
 * rework. The module is now deprecated: all swap/substitution functions are
 * no-ops. The OS-level sandbox in spawnBashProcess enforces filesystem
 * read-only at the kernel level instead of swapping tools.
 *
 * AFK_READONLY_GIT_TOOL is deprecated and has no effect on tool lists.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readOnlyBashDenialOverride,
  withGitReadSubstitution,
  swapBashForGitRead,
  readOnlyGitSchemas,
  applyReadOnlyGitPermissions,
} from './readonly-git-surface.js';
import { builtinAgents } from '../agents/builtins.js';

const FLAG = 'AFK_READONLY_GIT_TOOL';
let saved: string | undefined;

beforeEach(() => { saved = process.env[FLAG]; });
afterEach(() => {
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

describe('swapBashForGitRead — always a no-op (deprecated)', () => {
  it('returns a copy unchanged when bash is present', () => {
    expect(swapBashForGitRead(['bash', 'read_file', 'grep'])).toEqual(['bash', 'read_file', 'grep']);
  });

  it('returns a copy unchanged when bash is absent', () => {
    expect(swapBashForGitRead(['read_file', 'grep'])).toEqual(['read_file', 'grep']);
  });

  it('never injects git_read regardless of flag', () => {
    process.env[FLAG] = '1';
    expect(swapBashForGitRead(['bash', 'read_file'])).not.toContain('git_read');
  });
});

describe('withGitReadSubstitution — always returns body unchanged (deprecated)', () => {
  it('returns body unchanged when flag is off', () => {
    delete process.env[FLAG];
    expect(withGitReadSubstitution('body')).toBe('body');
  });

  it('returns body unchanged when flag is on', () => {
    process.env[FLAG] = '1';
    expect(withGitReadSubstitution('body')).toBe('body');
  });

  it('git-investigator prompt has no substitution notice regardless of flag', () => {
    process.env[FLAG] = '1';
    const prompt = builtinAgents().get('git-investigator')?.definition.prompt ?? '';
    expect(prompt).not.toContain('Tool substitution by this runtime');
    expect(prompt).not.toContain('Bash is NOT available');
  });
});

describe('readOnlyGitSchemas — always returns empty array (deprecated)', () => {
  it('returns empty array when flag is off', () => {
    delete process.env[FLAG];
    expect(readOnlyGitSchemas()).toEqual([]);
  });

  it('returns empty array when flag is on', () => {
    process.env[FLAG] = '1';
    expect(readOnlyGitSchemas()).toEqual([]);
  });
});

describe('applyReadOnlyGitPermissions — always returns permissions unchanged (deprecated)', () => {
  it('returns undefined unchanged', () => {
    expect(applyReadOnlyGitPermissions(undefined, true)).toBeUndefined();
  });

  it('returns permissions reference unchanged', () => {
    const perms = { allowedTools: ['bash', 'read_file'] };
    expect(applyReadOnlyGitPermissions(perms, true)).toBe(perms);
  });

  it('does not remove bash even when readOnlyBash=true and flag is on', () => {
    process.env[FLAG] = '1';
    const perms = { allowedTools: ['bash', 'read_file'] };
    const result = applyReadOnlyGitPermissions(perms, true);
    expect(result?.allowedTools).toContain('bash');
    expect(result?.allowedTools).not.toContain('git_read');
  });
});

describe('readOnlyBashDenialOverride — returns undefined (flag is deprecated no-op)', () => {
  it('returns undefined when flag is off', () => {
    delete process.env[FLAG];
    expect(readOnlyBashDenialOverride('bash', true)).toBeUndefined();
  });

  it('returns undefined when flag is on (no-op)', () => {
    process.env[FLAG] = '1';
    expect(readOnlyBashDenialOverride('bash', true)).toBeUndefined();
  });

  it('returns undefined for non-bash tools', () => {
    expect(readOnlyBashDenialOverride('workspace_publish', true)).toBeUndefined();
    expect(readOnlyBashDenialOverride('read_file', false)).toBeUndefined();
  });
});

describe('research-agent: git_read never granted (flag is deprecated)', () => {
  it('excludes git_read from tools when flag is off', () => {
    delete process.env[FLAG];
    const tools = builtinAgents().get('research-agent')?.definition.tools ?? [];
    expect(tools).not.toContain('git_read');
  });

  it('excludes git_read from tools even when flag is on (deprecated no-op)', () => {
    process.env[FLAG] = '1';
    const tools = builtinAgents().get('research-agent')?.definition.tools ?? [];
    expect(tools).not.toContain('git_read');
  });
});
