/**
 * Unit tests for `collectWorktreeContext` in `foreground-handoff.ts`.
 *
 * Uses vi.mock to intercept `execFileSync` so no real git processes are spawned.
 * Tests cover: happy path (all three fields), partial failures (branch missing,
 * sha missing, status missing), relative-cwd guard, and the dirtyCount=0 case.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoist the mock before any imports so foreground-handoff.ts sees it.
// Spread importOriginal so other consumers (e.g. exec-file.ts → execFile) are unaffected.
const execFileSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: execFileSyncMock };
});

import { collectWorktreeContext } from './foreground-handoff.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Set up execFileSync to return for the new 2-call structure:
 *   call 1: `git status --porcelain=v1 -b` → header line + dirty lines
 *   call 2: `git rev-parse HEAD` → sha
 */
function mockGitSuccess(branch: string, sha: string, statusOutput: string): void {
  // statusOutput is the porcelain dirty lines (after the header), e.g. '' or ' M foo.ts\n'
  let callIdx = 0;
  execFileSyncMock.mockImplementation(() => {
    callIdx += 1;
    if (callIdx === 1) return `## ${branch}\n${statusOutput}`;
    return `${sha}\n`;
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('collectWorktreeContext', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  it('returns cwd-only immediately for a relative path (no git calls)', () => {
    const result = collectWorktreeContext('relative/path');
    expect(result).toEqual({ cwd: 'relative/path' });
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('includes all four fields when all git calls succeed (clean tree)', () => {
    mockGitSuccess('afk/my-branch', 'abc123def456', '');
    const result = collectWorktreeContext('/workspace/repo');
    expect(result).toEqual({
      cwd: '/workspace/repo',
      branch: 'afk/my-branch',
      headSha: 'abc123def456',
      dirtyCount: 0,
    });
    // Now 2 calls: status --porcelain=v1 -b (branch+dirty) + rev-parse HEAD (sha).
    expect(execFileSyncMock).toHaveBeenCalledTimes(2);
  });

  it('includes dirtyCount > 0 when status has lines', () => {
    mockGitSuccess('main', 'deadbeef', ' M src/foo.ts\n?? src/bar.ts\n');
    const result = collectWorktreeContext('/workspace/repo');
    expect(result.dirtyCount).toBe(2);
  });

  it('omits branch for detached HEAD (branch === "HEAD")', () => {
    let callIdx = 0;
    execFileSyncMock.mockImplementation(() => {
      callIdx += 1;
      // status -b header for detached HEAD: "## HEAD (no branch)"
      if (callIdx === 1) return '## HEAD (no branch)\n';
      return 'abc123\n';
    });
    const result = collectWorktreeContext('/workspace/repo');
    expect(result.branch).toBeUndefined();
    expect(result.headSha).toBe('abc123');
    expect(result.dirtyCount).toBe(0);
  });

  it('omits branch and dirtyCount when first git call (status -b) throws', () => {
    let callIdx = 0;
    execFileSyncMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) throw new Error('not a git repo');
      return 'abc123\n';
    });
    const result = collectWorktreeContext('/workspace/repo');
    expect(result.branch).toBeUndefined();
    expect(result.dirtyCount).toBeUndefined();
    expect(result.headSha).toBe('abc123');
  });

  it('omits headSha when second git call (rev-parse) throws', () => {
    let callIdx = 0;
    execFileSyncMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) return '## my-branch\n';
      throw new Error('rev-parse failed');
    });
    const result = collectWorktreeContext('/workspace/repo');
    expect(result.branch).toBe('my-branch');
    expect(result.headSha).toBeUndefined();
    expect(result.dirtyCount).toBe(0);
  });

  it('returns cwd-only when both calls throw', () => {
    execFileSyncMock.mockImplementation(() => { throw new Error('no git'); });
    const result = collectWorktreeContext('/workspace/repo');
    expect(result).toEqual({ cwd: '/workspace/repo' });
  });

  it('uses GIT_TIMEOUT_MS of 750ms (not 3000ms) for each call', () => {
    mockGitSuccess('main', 'abc123', '');
    collectWorktreeContext('/abs/path');
    expect(execFileSyncMock).toHaveBeenCalledTimes(2);
    for (const call of execFileSyncMock.mock.calls) {
      const opts = call[2] as { timeout?: number };
      expect(opts.timeout).toBe(750);
    }
  });

  it('extracts dotted branch name with upstream (release/2.0.1...origin/release/2.0.1)', () => {
    mockGitSuccess('release/2.0.1...origin/release/2.0.1', 'abc123', '');
    const result = collectWorktreeContext('/workspace/repo');
    expect(result.branch).toBe('release/2.0.1');
  });

  it('extracts dotted branch name with no upstream (v1.2.3-hotfix)', () => {
    // git status -b with no upstream: "## v1.2.3-hotfix" (no "...")
    let callIdx = 0;
    execFileSyncMock.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) return '## v1.2.3-hotfix\n';
      return 'deadbeef\n';
    });
    const result = collectWorktreeContext('/workspace/repo');
    expect(result.branch).toBe('v1.2.3-hotfix');
  });

  it('trims whitespace from sha (branch is parsed from header, not trimmed separately)', () => {
    let callIdx = 0;
    execFileSyncMock.mockImplementation(() => {
      callIdx += 1;
      // status call: branch header with no extra whitespace
      if (callIdx === 1) return '## feature/foo\n';
      // rev-parse call: sha with trailing newline
      return '  cafebabe  \n';
    });
    const result = collectWorktreeContext('/abs/path');
    expect(result.branch).toBe('feature/foo');
    expect(result.headSha).toBe('cafebabe');
  });
});

// ---------------------------------------------------------------------------
// #5548 L3-07 regression: foregroundCompletionResult must append a tool-failure
// notice when the succeeded child had tool calls that all errored, so the parent
// is not misled into trusting an unsupported completion claim.
// ---------------------------------------------------------------------------

import { foregroundCompletionResult } from './foreground-handoff.js';
import type { SubagentResult } from '../../subagent/result.js';
import type { SubagentHandle } from '../../subagent/handle.js';
import type { IAgentSession } from '../../types/session-types.js';

function makeHandle(id = 'child-1'): SubagentHandle<unknown> {
  return { id } as unknown as SubagentHandle<unknown>;
}

function makeResult(overrides: Partial<SubagentResult<unknown>> = {}): SubagentResult<unknown> {
  return {
    id: 'child-1',
    status: 'succeeded',
    message: { role: 'assistant', content: 'Task complete.', timestamp: new Date() },
    trace: { toolCalls: [], toolResults: [], thinkingPresent: false, turnCount: 1 },
    ...overrides,
  } as SubagentResult<unknown>;
}

const IDENTITY = {
  sessionId: 'sess-1',
  userId: undefined,
  platform: 'cli' as const,
};

const BASE_ARGS = {
  handle: makeHandle(),
  identity: IDENTITY,
  parentSessionId: 'parent-1',
  depth: 1,
  model: 'sonnet' as const,
  parentModel: 'sonnet' as const,
  idPrefix: undefined,
  childCwd: undefined,
};

describe('L3-07 (#5548) — foregroundCompletionResult appends tool-failure notice', () => {
  it('no notice when there are no tool calls', () => {
    const result = makeResult({
      trace: { toolCalls: [], toolResults: [], thinkingPresent: false, turnCount: 1 },
    });
    const tr = foregroundCompletionResult(BASE_ARGS, result, Date.now());
    expect(tr.content).not.toContain('tool-failure notice');
  });

  it('no notice when all tool calls succeeded', () => {
    const result = makeResult({
      trace: {
        toolCalls: [{ id: 't1', name: 'bash' }],
        toolResults: [{ toolUseId: 't1', isError: false }],
        thinkingPresent: false,
        turnCount: 1,
      },
    });
    const tr = foregroundCompletionResult(BASE_ARGS, result, Date.now());
    expect(tr.content).not.toContain('tool-failure notice');
  });

  it('appends notice when at least one tool call errored', () => {
    const result = makeResult({
      trace: {
        toolCalls: [{ id: 't1', name: 'bash' }, { id: 't2', name: 'edit_file' }],
        toolResults: [
          { toolUseId: 't1', isError: true },
          { toolUseId: 't2', isError: false },
        ],
        thinkingPresent: false,
        turnCount: 1,
      },
    });
    const tr = foregroundCompletionResult(BASE_ARGS, result, Date.now());
    expect(tr.content).toContain('tool-failure notice');
    expect(tr.content).toContain('1 of 2 tool call(s) returned errors');
    expect(tr.content).toContain('Task complete.');
  });

  it('notice counts all errored tool calls when all errored', () => {
    const result = makeResult({
      trace: {
        toolCalls: [{ id: 't1', name: 'bash' }, { id: 't2', name: 'bash' }],
        toolResults: [
          { toolUseId: 't1', isError: true },
          { toolUseId: 't2', isError: true },
        ],
        thinkingPresent: false,
        turnCount: 1,
      },
    });
    const tr = foregroundCompletionResult(BASE_ARGS, result, Date.now());
    expect(tr.content).toContain('2 of 2 tool call(s) returned errors');
  });

  it('no notice when trace is absent', () => {
    const result = makeResult({ trace: undefined });
    const tr = foregroundCompletionResult(BASE_ARGS, result, Date.now());
    expect(tr.content).not.toContain('tool-failure notice');
  });
});
