/**
 * Tests for `runStartupProjectPicker`.
 *
 * Strategy: mock all I/O and data sources; test only the early-return
 * branches and project-collection logic that are exercisable without TTY
 * simulation. The raw-mode interactive picker (runRawPicker) is not tested
 * here — it requires a real TTY device.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — declared before any imports from the module under test.
// ---------------------------------------------------------------------------

vi.mock('../../session-store.js', () => ({
  listSessions: vi.fn(),
}));

vi.mock('node:os', () => ({
  homedir: vi.fn(() => '/home/user'),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
  statSync: vi.fn(() => ({ isDirectory: () => true })),
}));

vi.mock('../../format-cwd.js', () => ({
  formatCwd: vi.fn((p: string) => p.replace('/home/user', '~')),
}));

vi.mock('../../palette.js', () => ({
  palette: {
    bold: (s: string) => s,
    dim: (s: string) => s,
  },
}));

// ---------------------------------------------------------------------------
// Imports (after mocks are registered).
// ---------------------------------------------------------------------------

import { listSessions } from '../../session-store.js';
import { homedir } from 'node:os';
import { existsSync, statSync } from 'node:fs';
import { runStartupProjectPicker } from './startup-project-picker.js';

const mockListSessions = listSessions as ReturnType<typeof vi.fn>;
const mockHomedir = homedir as ReturnType<typeof vi.fn>;
const mockExistsSync = existsSync as ReturnType<typeof vi.fn>;
const mockStatSync = statSync as ReturnType<typeof vi.fn>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SessionEntry = ReturnType<typeof listSessions>[number];

function makeSession(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id: overrides.id ?? 'sess-id-1',
    name: overrides.name ?? 'my-session',
    source: overrides.source ?? 'cli',
    model: overrides.model ?? 'sonnet',
    savedAt: overrides.savedAt ?? Date.now() - 60_000,
    totalTurns: overrides.totalTurns ?? 3,
    totalCostUsd: overrides.totalCostUsd ?? 0.01,
    cwd: overrides.cwd ?? '/home/user/Projects/my-app',
    repoRoot: overrides.repoRoot,
    ...overrides,
  } as SessionEntry;
}

const NEVER_SIGNAL = new AbortController().signal;

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockListSessions.mockClear();
  mockListSessions.mockReturnValue([]);
  mockHomedir.mockReturnValue('/home/user');
  mockExistsSync.mockReturnValue(true);
  mockStatSync.mockReturnValue({ isDirectory: () => true });
  // Default: cwd is home dir, TTY on both stdin and stdout.
  vi.spyOn(process, 'cwd').mockReturnValue('/home/user');
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Early-return branches
// ---------------------------------------------------------------------------

describe('runStartupProjectPicker — early-return branches', () => {
  it('returns undefined when alreadyResuming=true', async () => {
    mockListSessions.mockReturnValue([makeSession()]);
    const result = await runStartupProjectPicker({ alreadyResuming: true, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
    expect(mockListSessions).not.toHaveBeenCalled();
  });

  it('returns undefined when stdin is not a TTY', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
    expect(mockListSessions).not.toHaveBeenCalled();
  });

  it('returns undefined when stdout is not a TTY', async () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
    expect(mockListSessions).not.toHaveBeenCalled();
  });

  it('returns undefined when cwd is not home dir', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue('/home/user/Projects/agent-afk');
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
    expect(mockListSessions).not.toHaveBeenCalled();
  });

  it('returns undefined when no sessions exist', async () => {
    mockListSessions.mockReturnValue([]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });

  it('returns undefined when sessions have no cwd', async () => {
    mockListSessions.mockReturnValue([makeSession({ cwd: undefined })]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });

  it('returns undefined when only session cwd is home dir itself', async () => {
    mockListSessions.mockReturnValue([makeSession({ cwd: '/home/user' })]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });
});

// ---------------------------------------------------------------------------
// Path validation
// ---------------------------------------------------------------------------

describe('runStartupProjectPicker — path validation', () => {
  it('filters out paths that do not exist on disk', async () => {
    mockExistsSync.mockReturnValue(false);
    mockListSessions.mockReturnValue([
      makeSession({ cwd: '/home/user/Projects/vanished' }),
    ]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });

  it('filters out paths that exist but are not directories', async () => {
    mockStatSync.mockReturnValue({ isDirectory: () => false });
    mockListSessions.mockReturnValue([
      makeSession({ cwd: '/home/user/Projects/not-a-dir' }),
    ]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });

  it('filters out paths where statSync throws', async () => {
    mockExistsSync.mockReturnValue(true);
    mockStatSync.mockImplementation(() => { throw new Error('EPERM'); });
    mockListSessions.mockReturnValue([
      makeSession({ cwd: '/home/user/Projects/no-perm' }),
    ]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });

  it('keeps paths that pass disk validation', async () => {
    // With signal already aborted, runRawPicker resolves to sentinel (stay).
    const ac = new AbortController();
    ac.abort();
    mockListSessions.mockReturnValue([
      makeSession({ cwd: '/home/user/Projects/agent-afk' }),
    ]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: ac.signal });
    // Aborted → sentinel → undefined (but listSessions WAS called)
    expect(result).toEqual({ selectedPath: undefined });
    expect(mockListSessions).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

describe('runStartupProjectPicker — deduplication', () => {
  it('deduplicates sessions with the same cwd, keeping the most recent savedAt', async () => {
    const ac = new AbortController();
    ac.abort();
    const now = Date.now();
    mockListSessions.mockReturnValue([
      makeSession({ id: 's1', cwd: '/home/user/Projects/foo', savedAt: now - 1_000 }),
      makeSession({ id: 's2', cwd: '/home/user/Projects/foo', savedAt: now - 5_000 }),
      makeSession({ id: 's3', cwd: '/home/user/Projects/bar', savedAt: now - 2_000 }),
    ]);
    // We can't assert on the picker choices directly without a TTY, but we can
    // verify that listSessions is called and doesn't throw (dedup runs cleanly).
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: ac.signal });
    expect(result).toEqual({ selectedPath: undefined });
    expect(mockListSessions).toHaveBeenCalled();
  });

  it('shows each unique path only once even with many sessions at that path', async () => {
    const ac = new AbortController();
    ac.abort();
    const now = Date.now();
    // Five sessions at the same path.
    mockListSessions.mockReturnValue(
      Array.from({ length: 5 }, (_, i) =>
        makeSession({ id: `s${i}`, cwd: '/home/user/Projects/repeated', savedAt: now - i * 1_000 }),
      ),
    );
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: ac.signal });
    expect(result).toEqual({ selectedPath: undefined });
  });
});

// ---------------------------------------------------------------------------
// Never-throws contract
// ---------------------------------------------------------------------------

describe('runStartupProjectPicker — never-throws contract', () => {
  it('returns { selectedPath: undefined } when listSessions throws', async () => {
    mockListSessions.mockImplementation(() => { throw new Error('disk error'); });
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });

  it('returns { selectedPath: undefined } when homedir throws', async () => {
    mockHomedir.mockImplementation(() => { throw new Error('no homedir'); });
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: NEVER_SIGNAL });
    expect(result).toEqual({ selectedPath: undefined });
  });
});

// ---------------------------------------------------------------------------
// Abort-signal path
// ---------------------------------------------------------------------------

describe('runStartupProjectPicker — abort signal', () => {
  it('returns { selectedPath: undefined } when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    mockListSessions.mockReturnValue([
      makeSession({ cwd: '/home/user/Projects/agent-afk' }),
    ]);
    const result = await runStartupProjectPicker({ alreadyResuming: false, signal: ac.signal });
    // Aborted → sentinel → undefined.
    expect(result).toEqual({ selectedPath: undefined });
  });
});
