/**
 * Unit tests for spine-hook.ts — guard conditions and fast-exit paths.
 *
 * The hook is best-effort (wraps everything in try/catch), so these tests
 * verify the guard conditions that cause early return {} BEFORE any I/O
 * or LLM calls.
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi, beforeEach } from 'vitest';

// ── Mock MemoryStore so no real SQLite I/O happens ───────────────────────────
// History: vi.mock factories are hoisted before module-level const declarations,
// so _mockStoreFact / _mockStoreClose cannot be plain `const` vars — they would
// be undefined inside the factory. vi.hoisted() runs its callback in the hoisted
// zone (before any imports), producing stable vi.fn() references that the factory
// can close over and tests can reference directly.

const { _mockStoreFact, _mockStoreClose } = vi.hoisted(() => ({
  _mockStoreFact: vi.fn().mockReturnValue(1),
  _mockStoreClose: vi.fn(),
}));

vi.mock('../memory/memory-store.js', () => {
  class MemoryStore {
    storeFact = _mockStoreFact;
    close = _mockStoreClose;
  }
  return { MemoryStore, estimateTokens: vi.fn().mockReturnValue(0) };
});

// ── Mock the classifier so no real LLM calls happen ─────────────────────────

// MAX_DESCRIPTION_LEN is inlined here as the real production value (300).
// vi.mock factories are hoisted before module initialisation, so we cannot
// reference a module-level const from the factory. The inline literal must
// match spine-classifier.ts:MAX_DESCRIPTION_LEN — if that value changes,
// update this mock and the test body constant below.
vi.mock('./spine-classifier.js', () => ({
  classifyDiff: vi.fn().mockResolvedValue({ items: [], rawOutput: '', parsed: true }),
  MAX_DESCRIPTION_LEN: 300, // must equal spine-classifier.ts:MAX_DESCRIPTION_LEN
}));

// ── Mock Telegram push so no real network calls happen ───────────────────────

vi.mock('../operator-notify.js', () => ({
  operatorNotify: vi.fn().mockResolvedValue(undefined),
}));

// ── Mock git so no real shell commands happen ─────────────────────────────────

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn().mockReturnValue(''),
  };
});

// ── Mock spine-store to avoid real file I/O ──────────────────────────────────

vi.mock('./spine-store.js', () => ({
  readSpine: vi.fn().mockReturnValue(null),
  writeSpine: vi.fn(),
  addEntry: vi.fn().mockReturnValue('INV-001'),
  findEntry: vi.fn().mockReturnValue(undefined),
  sectionForPrefix: vi.fn(),
  serializeSpine: vi.fn().mockReturnValue(''),
}));

// ── Mock node:fs to capture pending-log writes without touching real disk ─────
// The passthrough preserves real behaviour for tests that do not care about
// fs; the appendFileSync capture is used only in the pending-log describe block.
//
// _mockFsStore provides an in-memory backing store so writeFileSync / renameSync
// round-trips are visible to readFileSync in the same test run — required by the
// duplicate-fingerprint hook-level test, which seeds via persistDiffFingerprint
// then fires the hook and expects classifyDiff to be skipped.

const _capturedAppendCalls: Array<{ path: string; data: string }> = [];
const _capturedWriteCalls: Array<{ path: string; data: string }> = [];
const _mockFsStore: Record<string, string> = {};

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(
      (path: import('node:fs').PathOrFileDescriptor, _encoding?: unknown): string => {
        const key = String(path);
        if (key in _mockFsStore) return _mockFsStore[key]!;
        // Fall through to ENOENT so callers that expect a missing file still get one.
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${key}'`), {
          code: 'ENOENT',
        });
      },
    ),
    appendFileSync: vi.fn(
      (path: import('node:fs').PathOrFileDescriptor, data: string | Uint8Array): void => {
        _capturedAppendCalls.push({ path: String(path), data: String(data) });
      },
    ),
    writeFileSync: vi.fn(
      (path: import('node:fs').PathOrFileDescriptor, data: string | Uint8Array): void => {
        const key = String(path);
        _capturedWriteCalls.push({ path: key, data: String(data) });
        _mockFsStore[key] = String(data);
      },
    ),
    renameSync: vi.fn((oldPath: string, newPath: string): void => {
      if (String(oldPath) in _mockFsStore) {
        _mockFsStore[String(newPath)] = _mockFsStore[String(oldPath)]!;
        delete _mockFsStore[String(oldPath)];
      }
    }),
    mkdirSync: vi.fn(),
  };
});

// ── Import after mocks ────────────────────────────────────────────────────────

import { createSpineSessionEndHook } from './spine-hook.js';
import { persistDiffFingerprint } from './spine-hook.diff.js';
import type { HookContext } from '../hooks.js';
import { clearRepoRootSyncCache } from '../../utils/git.js';

// Mirror of the production constant — kept in sync manually so truncation
// tests exercise the actual production length, not a stale fixture value.
// If spine-classifier.ts:MAX_DESCRIPTION_LEN changes, update BOTH the mock
// factory above and this constant.
const MAX_DESCRIPTION_LEN = 300; // must equal spine-classifier.ts:MAX_DESCRIPTION_LEN

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Shared helper: set up execFileSync so both rev-parse and diff return useful values. */
async function setupDiffMock(diffContent = 'diff --git a/foo.ts b/foo.ts\n+const x = 1;') {
  const { execFileSync } = await import('node:child_process');
  vi.mocked(execFileSync).mockImplementation((_cmd, args) => {
    const argsArr = args as string[];
    // Return .git suffix so resolveRepoRootSync (git-common-dir) → dirname → /fake/repo
    if (argsArr.includes('rev-parse')) return '/fake/repo/.git';
    if (argsArr.includes('diff')) return diffContent;
    return '';
  });
}

function makeSessionEndContext(
  overrides: Partial<{
    sessionId: string;
    parentSessionId: string;
  }> = {},
): HookContext {
  return {
    event: 'SessionEnd',
    sessionId: overrides.sessionId ?? 'test-session-id',
    ...(overrides.parentSessionId !== undefined
      ? { parentSessionId: overrides.parentSessionId }
      : {}),
  };
}

// ── Drift guard ───────────────────────────────────────────────────────────────
// Verify that the local MAX_DESCRIPTION_LEN constant (used in the mock factory
// above and in truncation tests below) matches the mocked export value.
// The vi.mock factory above must also set MAX_DESCRIPTION_LEN to the same
// value as spine-classifier.ts:MAX_DESCRIPTION_LEN — update all three sites
// together if the production value changes.
describe('MAX_DESCRIPTION_LEN drift guard', () => {
  it('local MAX_DESCRIPTION_LEN matches the mocked spine-classifier export', async () => {
    // Import the (mocked) module — the mock factory hard-codes the same
    // value as the production export. This test fails fast if either the
    // local const or the mock factory value is updated without the other.
    const mocked = await import('./spine-classifier.js');
    expect(MAX_DESCRIPTION_LEN).toBe(mocked.MAX_DESCRIPTION_LEN);
  });
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('createSpineSessionEndHook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('returns {} for non-SessionEnd events', async () => {
    const hook = createSpineSessionEndHook();
    const result = await hook({ event: 'PreToolUse', toolName: 'bash', sessionId: 'x' });
    expect(result).toEqual({});
  });

  it('skips subagent sessions (parentSessionId present)', async () => {
    const hook = createSpineSessionEndHook();
    const { classifyDiff } = await import('./spine-classifier.js');

    const result = await hook(makeSessionEndContext({ parentSessionId: 'parent-123' }));
    expect(result).toEqual({});
    expect(classifyDiff).not.toHaveBeenCalled();
  });

  it('fast-exits when AFK_DISABLE_SPINE_UPDATE=1', async () => {
    process.env['AFK_DISABLE_SPINE_UPDATE'] = '1';
    const hook = createSpineSessionEndHook();
    const { classifyDiff } = await import('./spine-classifier.js');

    const result = await hook(makeSessionEndContext());
    expect(result).toEqual({});
    expect(classifyDiff).not.toHaveBeenCalled();

    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
  });

  it('fast-exits when git diff is empty', async () => {
    const { execFileSync } = await import('node:child_process');
    vi.mocked(execFileSync).mockReturnValue('');

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    const { classifyDiff } = await import('./spine-classifier.js');

    const result = await hook(makeSessionEndContext());
    expect(result).toEqual({});
    expect(classifyDiff).not.toHaveBeenCalled();
  });

  it('calls classifyDiff when diff is non-empty', async () => {
    const { execFileSync } = await import('node:child_process');
    vi.mocked(execFileSync).mockImplementation((cmd, args) => {
      const argsArr = args as string[];
      // Return .git suffix so resolveRepoRootSync (git-common-dir) → dirname → /fake/repo
      if (argsArr.includes('rev-parse')) return '/fake/repo/.git';
      if (argsArr.includes('diff')) return 'diff --git a/foo.ts b/foo.ts\n+const x = 1;';
      return '';
    });

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    const result = await hook(makeSessionEndContext());
    expect(result).toEqual({});
    expect(classifyDiff).toHaveBeenCalled();
  });

  it('never throws — swallows errors as best-effort', async () => {
    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockRejectedValue(new Error('LLM failure'));

    const { execFileSync } = await import('node:child_process');
    vi.mocked(execFileSync).mockReturnValue('some diff content');

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    // Should not throw
    const result = await hook(makeSessionEndContext());
    expect(result).toEqual({});
  });
});

// ── Label-handling branch tests ───────────────────────────────────────────────

describe('createSpineSessionEndHook — label branches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('new-addition: calls addEntry and writeSpine', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'INV',
          description: 'All env vars go through env.ts',
          rationale: 'Because security',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { addEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(addEntry).toHaveBeenCalledWith(
      expect.any(Object),
      'INV',
      'test-session-id',
      'All env vars go through env.ts',
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    );
    expect(writeSpine).toHaveBeenCalled();
  });

  it('strengthens with valid existingId: mutates description and calls writeSpine', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-001',
          existingDescription: 'All env vars go through env.ts',
          description: 'New code also routes through env.ts',
          rationale: 'See src/config/env.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: 'All env vars go through env.ts',
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(findEntry).toHaveBeenCalledWith(expect.any(Object), 'INV-001');
    expect(mockEntry.description).toMatch(/reinforced/);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('strengthens with invalid existingId: logs to pending (no writeSpine)', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-999',
          existingDescription: 'Non-existent entry',
          description: 'Strengthens nothing',
          rationale: 'Hallucinated ID',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(undefined);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // writeSpine must NOT be called — only pending log
    expect(writeSpine).not.toHaveBeenCalled();
  });

  it('weakens with valid existingId: mutates description and calls writeSpine', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'weakens',
          existingId: 'INV-001',
          existingDescription: 'All env vars go through env.ts',
          description: 'One module bypasses env.ts for legacy reasons',
          rationale: 'See legacy-compat.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: 'All env vars go through env.ts',
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(findEntry).toHaveBeenCalledWith(expect.any(Object), 'INV-001');
    expect(mockEntry.description).toMatch(/partially weakened/);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('weakens with invalid existingId: logs to pending (no writeSpine)', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'weakens',
          existingId: 'INV-999',
          existingDescription: 'Non-existent entry',
          description: 'Weakens nothing',
          rationale: 'Hallucinated ID',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(undefined);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(writeSpine).not.toHaveBeenCalled();
  });

  it('contradicts: calls operatorNotify (mocked via best-effort)', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'contradicts',
          existingId: 'INV-001',
          existingDescription: 'All env vars go through env.ts',
          description: 'This module directly reads process.env',
          rationale: 'See legacy.ts line 42',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    const result = await hook(makeSessionEndContext());

    // contradicts does NOT write SPINE.md
    expect(writeSpine).not.toHaveBeenCalled();
    // hook still returns {} (best-effort — operatorNotify is called
    // but may fail silently in test environment)
    expect(result).toEqual({});
  });
});

// ── Idempotency guard regression tests ───────────────────────────────────────

describe('createSpineSessionEndHook — idempotency guard (strengthens)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  function makeStrengthensMock(existingDescription: string) {
    return {
      items: [
        {
          label: 'strengthens' as const,
          existingId: 'INV-001',
          existingDescription,
          description: 'Confirms the pattern',
          rationale: 'See src/foo.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    };
  }

  it('same-day idempotency: firing hook twice does not double-append', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const baseDesc = 'All env vars go through env.ts';

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: baseDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeStrengthensMock(baseDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });

    // First fire
    await hook(makeSessionEndContext());
    const afterFirst = mockEntry.description;

    // Clear the fingerprint store so the second call is not short-circuited by
    // isDuplicateDiff. Each invocation must really reach classifyDiff — otherwise
    // repeated-annotation bugs are invisible to this test.
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });

    // Second fire — findEntry still returns the (now-mutated) mockEntry
    await hook(makeSessionEndContext());
    const afterSecond = mockEntry.description;

    // Both hook calls must have reached classifyDiff.
    expect(classifyDiff).toHaveBeenCalledTimes(2);
    // The description after the second fire must equal the description after the first fire
    expect(afterSecond).toBe(afterFirst);
    // And it must contain exactly one "reinforced" annotation
    const reinforcedMatches = afterSecond.match(/\(reinforced /g) ?? [];
    expect(reinforcedMatches).toHaveLength(1);
    expect(afterSecond).toContain(`(reinforced ${today})`);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('date-rollover: replaces yesterday annotation with today annotation', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const yesterday = '2026-09-14';
    const today = new Date().toISOString().slice(0, 10);
    const baseWithYesterday = `All env vars go through env.ts (reinforced ${yesterday})`;

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: baseWithYesterday,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeStrengthensMock(baseWithYesterday));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Must contain today's annotation, not yesterday's
    expect(mockEntry.description).toContain(`(reinforced ${today})`);
    expect(mockEntry.description).not.toContain(`(reinforced ${yesterday})`);
    // Exactly one annotation
    const matches = mockEntry.description.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('truncation resilience: long base — body stays ≤ MAX_DESCRIPTION_LEN, suffix is outside the cap (#2867 Bug 1)', async () => {
    // Bug 1 fix: the suffix is appended OUTSIDE the MAX_DESCRIPTION_LEN cap so
    // that annotations never consume body text. Total length may exceed the cap
    // by exactly suffix.length — that is intentional and correct.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const yesterday = '2026-09-14';
    // Build a base whose body exactly fills MAX_DESCRIPTION_LEN after stripping
    // the old annotation. The old (truncated) description simulates what the
    // previous buggy behaviour would write: body cut to fit inside the cap.
    const todaySuffix = ` (reinforced ${new Date().toISOString().slice(0, 10)})`;
    const longBase = 'A'.repeat(MAX_DESCRIPTION_LEN); // full-length body
    // Simulate a previously-truncated description: body was cut by suffix.length
    const oldSuffix = ` (reinforced ${yesterday})`;
    const truncatedBody = longBase.slice(0, MAX_DESCRIPTION_LEN - oldSuffix.length);
    const truncatedDesc = truncatedBody + oldSuffix;
    expect(truncatedDesc).toHaveLength(MAX_DESCRIPTION_LEN);

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: truncatedDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeStrengthensMock(truncatedDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Body (without the suffix) must be ≤ MAX_DESCRIPTION_LEN — the suffix is outside the cap
    const desc = mockEntry.description;
    const suffixStart = desc.lastIndexOf(' (reinforced ');
    const bodyPart = suffixStart >= 0 ? desc.slice(0, suffixStart) : desc;
    expect(bodyPart.length).toBeLessThanOrEqual(MAX_DESCRIPTION_LEN);
    // Full annotation must be present and complete (closing paren not cut off)
    expect(desc).toMatch(/\(reinforced \d{4}-\d{2}-\d{2}\)$/);
    // Must NOT still contain the old date
    expect(desc).not.toContain(yesterday);
    // Exactly one annotation
    const matches = desc.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('truncation resilience: strips "(reinf" fragment (word truncated mid-character)', async () => {
    // Observed real-world case from goblin-portal SPINE.md:
    // description ended exactly at "(reinf" — the annotation word was sliced mid-character.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    // Construct a description that ends with " (reinf" (word truncated before "orced")
    const base = 'Single `main` branch; check-*.sh scripts.';
    const fragmentDesc = base + ' (reinf';

    const mockEntry = {
      id: 'INV-005',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: fragmentDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeStrengthensMock(fragmentDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // The "(reinf" fragment must be stripped, replaced with a fresh full annotation
    expect(mockEntry.description).not.toContain('(reinf (reinforced');
    expect(mockEntry.description).toContain(`(reinforced ${today})`);
    const matches = mockEntry.description.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('truncation resilience: strips "(reinforced 2026-09-2" fragment (date truncated mid-digit)', async () => {
    // Date was truncated mid-digit, leaving e.g. "(reinforced 2026-09-2" at end of line.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const base = 'All env vars go through env.ts';
    const fragmentDesc = base + ' (reinforced 2026-09-2'; // date cut after first day digit

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: fragmentDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeStrengthensMock(fragmentDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Fragment must be stripped, not stacked
    expect(mockEntry.description).not.toContain('(reinforced 2026-09-2 (reinforced');
    expect(mockEntry.description).toContain(`(reinforced ${today})`);
    const matches = mockEntry.description.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });
});

describe('createSpineSessionEndHook — idempotency guard (weakens)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  function makeWeakensMock(existingDescription: string) {
    return {
      items: [
        {
          label: 'weakens' as const,
          existingId: 'INV-001',
          existingDescription,
          description: 'One module bypasses env.ts for legacy reasons',
          rationale: 'See legacy-compat.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    };
  }

  it('same-day idempotency: firing hook twice does not double-append', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const baseDesc = 'All env vars go through env.ts';

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: baseDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeWeakensMock(baseDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });

    // First fire
    await hook(makeSessionEndContext());
    const afterFirst = mockEntry.description;

    // Clear the fingerprint store so the second call is not short-circuited by
    // isDuplicateDiff. Each invocation must really reach classifyDiff — otherwise
    // repeated-annotation bugs are invisible to this test.
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });

    // Second fire
    await hook(makeSessionEndContext());
    const afterSecond = mockEntry.description;

    // Both hook calls must have reached classifyDiff.
    expect(classifyDiff).toHaveBeenCalledTimes(2);
    expect(afterSecond).toBe(afterFirst);
    const weakenedMatches = afterSecond.match(/\(partially weakened /g) ?? [];
    expect(weakenedMatches).toHaveLength(1);
    expect(afterSecond).toContain(`(partially weakened ${today})`);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('date-rollover: replaces yesterday annotation with today annotation', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const yesterday = '2026-09-14';
    const today = new Date().toISOString().slice(0, 10);
    const baseWithYesterday = `All env vars go through env.ts (partially weakened ${yesterday})`;

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: baseWithYesterday,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeWeakensMock(baseWithYesterday));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(mockEntry.description).toContain(`(partially weakened ${today})`);
    expect(mockEntry.description).not.toContain(`(partially weakened ${yesterday})`);
    const matches = mockEntry.description.match(/\(partially weakened /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('truncation resilience: long base — body stays ≤ MAX_DESCRIPTION_LEN, suffix is outside the cap (#2867 Bug 1)', async () => {
    // Bug 1 fix: the suffix is appended OUTSIDE the MAX_DESCRIPTION_LEN cap so
    // that annotations never consume body text. Total length may exceed the cap
    // by exactly suffix.length — that is intentional and correct.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const yesterday = '2026-09-14';
    // Simulate a previously-truncated description: body was cut by suffix.length
    const oldSuffix = ` (partially weakened ${yesterday})`;
    const longBase = 'B'.repeat(MAX_DESCRIPTION_LEN); // full-length body
    const truncatedBody = longBase.slice(0, MAX_DESCRIPTION_LEN - oldSuffix.length);
    const truncatedDesc = truncatedBody + oldSuffix;
    expect(truncatedDesc).toHaveLength(MAX_DESCRIPTION_LEN);

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: truncatedDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeWeakensMock(truncatedDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Body (without the suffix) must be ≤ MAX_DESCRIPTION_LEN — the suffix is outside the cap
    const desc = mockEntry.description;
    const suffixStart = desc.lastIndexOf(' (partially weakened ');
    const bodyPart = suffixStart >= 0 ? desc.slice(0, suffixStart) : desc;
    expect(bodyPart.length).toBeLessThanOrEqual(MAX_DESCRIPTION_LEN);
    // Full annotation must be present and complete (closing paren not cut off)
    expect(desc).toMatch(/\(partially weakened \d{4}-\d{2}-\d{2}\)$/);
    // Must NOT still contain the old date
    expect(desc).not.toContain(yesterday);
    // Exactly one annotation
    const matches = desc.match(/\(partially weakened /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('truncation resilience: strips "(partially weakened 2026-09-2" fragment (date truncated mid-digit)', async () => {
    // Observed real-world case from goblin-portal SPINE.md:
    // "(partially weakened 2026-09-2" — date cut after first day digit.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const base = 'Prefer native SwiftTerm; GPU renderer (Metal) is optional, not default.';
    const fragmentDesc = base + ' (partially weakened 2026-09-2';

    const mockEntry = {
      id: 'TST-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: fragmentDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [mockEntry] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeWeakensMock(fragmentDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Fragment must be stripped, not stacked
    expect(mockEntry.description).not.toContain('(partially weakened 2026-09-2 (partially weakened');
    expect(mockEntry.description).toContain(`(partially weakened ${today})`);
    const matches = mockEntry.description.match(/\(partially weakened /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('truncation resilience: strips "(partial" fragment (word truncated mid-character)', async () => {
    // Annotation word truncated before "ly weakened" — only "(pa..." remains.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const base = 'All env vars go through env.ts';
    const fragmentDesc = base + ' (partial'; // truncated inside the word "partially"

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: fragmentDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue(makeWeakensMock(fragmentDesc));

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Fragment must be stripped, not stacked
    expect(mockEntry.description).not.toContain('(partial (partially weakened');
    expect(mockEntry.description).toContain(`(partially weakened ${today})`);
    const matches = mockEntry.description.match(/\(partially weakened /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });
});

// ── Pending-log write assertions (strengthens-unresolved / weakens-unresolved) ─

// These tests verify that hallucinated IDs cause a write to spine-pending.jsonl
// with the correct `type` field. appendFileSync is mocked at module level above;
// _capturedAppendCalls accumulates every call made during a test.

describe('createSpineSessionEndHook — pending-log writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    // Clear the capture array for each test.
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('strengthens-unresolved: logs to pending.jsonl with type="strengthens-unresolved"', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-999',
          existingDescription: 'Does not exist',
          description: 'Confirms non-existent pattern',
          rationale: 'Hallucinated',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(undefined);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook({ event: 'SessionEnd', sessionId: 'test-session-id' });

    // writeSpine must NOT be called for a hallucinated ID
    expect(writeSpine).not.toHaveBeenCalled();

    // At least one _capturedAppendCalls entry must include a JSON line with the expected type
    const parsed = _capturedAppendCalls
      .map((c) => c.data)
      .flatMap((l) => l.split('\n'))
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
      .filter((x): x is Record<string, unknown> => x !== null);

    const pending = parsed.find((e) => e['type'] === 'strengthens-unresolved');
    expect(pending).toBeDefined();
    expect(pending?.['sessionId']).toBe('test-session-id');
    expect(typeof pending?.['ts']).toBe('string');
  });

  it('weakens-unresolved: logs to pending.jsonl with type="weakens-unresolved"', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'weakens',
          existingId: 'INV-888',
          existingDescription: 'Also does not exist',
          description: 'Weakens nothing real',
          rationale: 'Hallucinated ID',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(undefined);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook({ event: 'SessionEnd', sessionId: 'test-session-id' });

    // writeSpine must NOT be called for a hallucinated ID
    expect(writeSpine).not.toHaveBeenCalled();

    const parsed = _capturedAppendCalls
      .map((c) => c.data)
      .flatMap((l) => l.split('\n'))
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
      .filter((x): x is Record<string, unknown> => x !== null);

    const pending = parsed.find((e) => e['type'] === 'weakens-unresolved');
    expect(pending).toBeDefined();
    expect(pending?.['sessionId']).toBe('test-session-id');
    expect(typeof pending?.['ts']).toBe('string');
  });

  it('weakens with valid ID: logs with type="weakens" (not "weakens-unresolved")', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'weakens',
          existingId: 'INV-001',
          existingDescription: 'Real entry',
          description: 'One module bypasses env.ts for legacy reasons',
          rationale: 'legacy-compat.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: 'Real entry',
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook({ event: 'SessionEnd', sessionId: 'test-session-id' });

    // writeSpine MUST be called (valid entry was mutated)
    expect(writeSpine).toHaveBeenCalled();

    const parsed = _capturedAppendCalls
      .map((c) => c.data)
      .flatMap((l) => l.split('\n'))
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
      .filter((x): x is Record<string, unknown> => x !== null);

    const pending = parsed.find((e) => e['type'] === 'weakens');
    expect(pending).toBeDefined();
    // Must NOT be the unresolved variant
    expect(parsed.find((e) => e['type'] === 'weakens-unresolved')).toBeUndefined();
  });

  it('contradicts: logs to pending.jsonl with type="contradicts"', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'contradicts',
          existingId: 'INV-001',
          existingDescription: 'All env vars go through env.ts',
          description: 'This module reads process.env directly',
          rationale: 'legacy.ts:42',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook({ event: 'SessionEnd', sessionId: 'test-session-id' });

    // SPINE.md must not be mutated for contradictions
    expect(writeSpine).not.toHaveBeenCalled();

    const parsed = _capturedAppendCalls
      .map((c) => c.data)
      .flatMap((l) => l.split('\n'))
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
      .filter((x): x is Record<string, unknown> => x !== null);

    const pending = parsed.find((e) => e['type'] === 'contradicts');
    expect(pending).toBeDefined();
    expect(pending?.['sessionId']).toBe('test-session-id');
    expect(typeof pending?.['ts']).toBe('string');
  });
});

// ── Regression tests for #2867 ────────────────────────────────────────────────

describe('createSpineSessionEndHook — #2867 regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('#2867 Bug 1 (strengthens): annotating N times never changes body text', async () => {
    // The body must be preserved at MAX_DESCRIPTION_LEN; the suffix must live
    // outside the cap. Repeated annotations must not shorten the body.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    // Body that exactly fills MAX_DESCRIPTION_LEN chars
    const body = 'X'.repeat(MAX_DESCRIPTION_LEN);

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: body,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-001',
          existingDescription: body,
          description: 'More evidence',
          rationale: 'See tests',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });

    // Fire once — classifyDiff is called; fingerprint is persisted to _mockFsStore.
    await hook(makeSessionEndContext());
    const afterFirst = mockEntry.description;

    // Clear the fingerprint store so the second call is not short-circuited by
    // isDuplicateDiff. Each invocation must really reach classifyDiff — otherwise
    // body-shrink regressions are invisible to this test.
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });

    // Fire again (description now includes annotation)
    await hook(makeSessionEndContext());
    const afterSecond = mockEntry.description;

    // Both hook calls must have reached classifyDiff.
    expect(classifyDiff).toHaveBeenCalledTimes(2);
    // Body must not shrink across invocations
    const bodyAfterFirst = afterFirst.slice(0, afterFirst.lastIndexOf(' (reinforced '));
    const bodyAfterSecond = afterSecond.slice(0, afterSecond.lastIndexOf(' (reinforced '));
    expect(bodyAfterFirst).toBe(body);
    expect(bodyAfterSecond).toBe(body);
    // Exactly one annotation each time
    expect((afterFirst.match(/\(reinforced /g) ?? []).length).toBe(1);
    expect((afterSecond.match(/\(reinforced /g) ?? []).length).toBe(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('#2867 Bug 1 (weakens): annotating N times never changes body text', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const body = 'Y'.repeat(MAX_DESCRIPTION_LEN);

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: body,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'weakens',
          existingId: 'INV-001',
          existingDescription: body,
          description: 'Counter-evidence',
          rationale: 'See logs',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });

    // Fire once — classifyDiff is called; fingerprint is persisted to _mockFsStore.
    await hook(makeSessionEndContext());
    const afterFirst = mockEntry.description;

    // Clear the fingerprint store so the second call is not short-circuited by
    // isDuplicateDiff. Each invocation must really reach classifyDiff — otherwise
    // body-shrink regressions are invisible to this test.
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });

    // Fire again (description now includes annotation)
    await hook(makeSessionEndContext());
    const afterSecond = mockEntry.description;

    // Both hook calls must have reached classifyDiff.
    expect(classifyDiff).toHaveBeenCalledTimes(2);
    const bodyAfterFirst = afterFirst.slice(0, afterFirst.lastIndexOf(' (partially weakened '));
    const bodyAfterSecond = afterSecond.slice(0, afterSecond.lastIndexOf(' (partially weakened '));
    expect(bodyAfterFirst).toBe(body);
    expect(bodyAfterSecond).toBe(body);
    expect((afterFirst.match(/\(partially weakened /g) ?? []).length).toBe(1);
    expect((afterSecond.match(/\(partially weakened /g) ?? []).length).toBe(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('#2867 Bug 2: dangling "(partially weakened " fragment is cleaned up when reinforcing', async () => {
    // Reproduces the INV-004 shape from the issue:
    // "...(SPINE.md created in this session). (partially weakened  (reinforced 2026-10-03)"
    // The "partially weakened " fragment (no date digits) was left by the old 120-char truncation.
    // Applying reinforced should strip both the old reinforced annotation AND the dangling weakened fragment.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    // Fragment: "(partially weakened " with no date — truncated at exactly label + space
    const base = 'SPINE.md created in this session.';
    // The dangling weakened fragment that isAnnotationPrefix deliberately does NOT strip
    // (no date digits present), plus a stacked reinforced annotation from the previous fix
    const fragmentDesc = `${base} (partially weakened  (reinforced 2026-10-03)`;

    const mockEntry = {
      id: 'INV-004',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: fragmentDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-004',
          existingDescription: fragmentDesc,
          description: 'Still valid',
          rationale: 'See session log',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // The dangling "(partially weakened " fragment must be gone
    expect(mockEntry.description).not.toContain('(partially weakened ');
    // A fresh complete reinforced annotation must be present
    expect(mockEntry.description).toContain(`(reinforced ${today})`);
    // Exactly one reinforced annotation
    const matches = mockEntry.description.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  // ── #2921: same-label stacks and reverse-order cross-label stacks ────────────

  it('#2921: same-label stack — buried stale annotation is fully stripped before appending', async () => {
    // Regression: `base (reinforced D1) (reinforced D2)` → only D2 was stripped,
    // leaving D1 buried. The loop fix in applyAnnotation strips until stable.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    // Two stacked reinforced annotations — both must be gone after one more fire.
    const base = 'Body text';
    const stackedDesc = `${base} (reinforced 2026-10-01) (reinforced 2026-10-02)`;

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: stackedDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-001',
          existingDescription: stackedDesc,
          description: 'Still confirmed',
          rationale: 'See session log',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Both stale annotations must be gone; exactly one fresh one remains
    expect(mockEntry.description).not.toContain('2026-10-01');
    expect(mockEntry.description).not.toContain('2026-10-02');
    expect(mockEntry.description).toContain(`(reinforced ${today})`);
    const matches = mockEntry.description.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);
    // Body text must be intact
    expect(mockEntry.description.startsWith(base)).toBe(true);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('#2921: reverse-order cross-label stack — buried reinforced annotation cleared when weakening', async () => {
    // `base (reinforced D1) (partially weakened D2)` while applying 'weakens':
    // the primary-label (weakened) pass strips D2, then otherLabel (reinforced)
    // pass must strip D1 in a subsequent loop iteration.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const base = 'All env vars go through env.ts';
    const crossDesc = `${base} (reinforced 2026-10-01) (partially weakened 2026-10-02)`;

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: crossDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'weakens',
          existingId: 'INV-001',
          existingDescription: crossDesc,
          description: 'Counter-evidence found',
          rationale: 'See legacy.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Both stale annotations cleared
    expect(mockEntry.description).not.toContain('2026-10-01');
    expect(mockEntry.description).not.toContain('2026-10-02');
    expect(mockEntry.description).toContain(`(partially weakened ${today})`);
    const matches = mockEntry.description.match(/\(partially weakened /g) ?? [];
    expect(matches).toHaveLength(1);
    // Body text must be intact
    expect(mockEntry.description.startsWith(base)).toBe(true);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('#2921: body text is preserved through multi-annotation stripping', async () => {
    // Verifies that the loop does not inadvertently eat body content — the body
    // portion before the first annotation must equal the original body exactly.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const body = 'Important invariant: no side effects in pure functions.';
    const stackedDesc = `${body} (reinforced 2026-09-28) (reinforced 2026-10-01)`;

    const mockEntry = {
      id: 'INV-002',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: stackedDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-002',
          existingDescription: stackedDesc,
          description: 'Still holds',
          rationale: 'Checked again',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // Body must be byte-for-byte identical to the original
    const desc = mockEntry.description;
    const annotationStart = desc.lastIndexOf(' (reinforced ');
    const bodyPart = annotationStart >= 0 ? desc.slice(0, annotationStart) : desc;
    expect(bodyPart).toBe(body);
    expect(desc).toContain(`(reinforced ${today})`);
    const matches = desc.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });

  it('#2867 Bug 2: dangling "(reinforced " fragment is cleaned up when weakening', async () => {
    // Mirror of the above: a truncated "(reinforced " fragment survives when
    // the label switches from strengthens to weakens.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    const today = new Date().toISOString().slice(0, 10);
    const base = 'All env vars go through env.ts';
    // Dangling reinforced fragment with no date (truncated before date digits)
    const fragmentDesc = `${base} (reinforced  (partially weakened 2026-10-01)`;

    const mockEntry = {
      id: 'TST-002',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: fragmentDesc,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [mockEntry] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'weakens',
          existingId: 'TST-002',
          existingDescription: fragmentDesc,
          description: 'Still slightly weakened',
          rationale: 'See legacy.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // The dangling "(reinforced " fragment must be gone
    expect(mockEntry.description).not.toContain('(reinforced ');
    // A fresh complete weakened annotation must be present
    expect(mockEntry.description).toContain(`(partially weakened ${today})`);
    const matches = mockEntry.description.match(/\(partially weakened /g) ?? [];
    expect(matches).toHaveLength(1);
    expect(writeSpine).toHaveBeenCalled();
  });
});


// ── Fingerprint ordering regressions ─────────────────────────────────────────

describe('createSpineSessionEndHook — fingerprint persistence ordering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    _capturedWriteCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('persists fingerprint when classifier returns a parsed empty result', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // writeJsonFile uses atomicWriteFile: writeFileSync targets a .tmp-<hex> sibling,
    // then renameSync moves it to the final path. Check either the tmp write (same dir)
    // or the mock store's final key (populated by the mock renameSync).
    const fingerprintWritten =
      _capturedWriteCalls.some((call) => call.path.includes('spine-diff-fingerprints')) ||
      Object.keys(_mockFsStore).some((k) => k.includes('spine-diff-fingerprints'));
    expect(fingerprintWritten).toBe(true);
  });

  it('does not persist fingerprint when writeSpine throws for a non-empty result', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'INV',
          description: 'All path helpers remain centralized',
          rationale: 'Regression coverage',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(writeSpine).mockImplementation(() => {
      throw new Error('disk full');
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(_capturedWriteCalls.some((call) => call.path.includes('spine-diff-fingerprints'))).toBe(false);
  });
});


// ── Hook-level duplicate-fingerprint test ─────────────────────────────────────
// Covers the integration gap noted in issue #2995 (advisory finding from #2641):
// isDuplicateDiff / persistDiffFingerprint were only unit-tested in isolation;
// no hook-level test verified that a pre-seeded fingerprint causes the hook to
// skip classifyDiff entirely.
//
// How it works:
//  1. setupDiffMock seeds execFileSync so the hook sees the default diff content.
//  2. persistDiffFingerprint is called with the fingerprint that getClassifiableDiff
//     will compute for that diff and the worktreeRoot the hook will derive
//     ("/fake/repo/.git" — what `git rev-parse --show-toplevel` returns via the mock).
//  3. The hook is fired; because isDuplicateDiff finds a matching entry in the
//     in-memory store (_mockFsStore), it returns early without calling classifyDiff.
//
// Contract: the worktreeRoot used in the seed call MUST match what resolveRepoRootSync
// returns in show-toplevel mode for the test setup (/fake/repo/.git).  If the mock
// setup ever changes the rev-parse return value, update WORKTREE_ROOT below to match.

describe('createSpineSessionEndHook — duplicate-fingerprint skips classifyDiff', () => {
  // The worktreeRoot that getClassifiableDiff resolves via show-toplevel in the
  // existing setupDiffMock (execFileSync returns "/fake/repo/.git" for all rev-parse).
  const WORKTREE_ROOT = '/fake/repo/.git';
  // The SHA-256 fingerprint of the default diff used by setupDiffMock.
  // Computed from sha256hex(filterSpineEdits(diffContent)) where diffContent is
  // the setupDiffMock default: 'diff --git a/foo.ts b/foo.ts\n+const x = 1;'.
  // filterSpineEdits is a no-op for this diff (no SPINE.md hunk), so the
  // fingerprint is sha256hex(diffContent) directly.  Computed dynamically so
  // this test stays correct if setupDiffMock's default ever changes.
  const DEFAULT_DIFF_CONTENT = 'diff --git a/foo.ts b/foo.ts\n+const x = 1;';
  const KNOWN_FINGERPRINT = createHash('sha256').update(DEFAULT_DIFF_CONTENT, 'utf8').digest('hex');

  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    _capturedWriteCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => {
      delete _mockFsStore[k];
    });
  });

  it('does not call classifyDiff when the diff fingerprint matches the persisted one', async () => {
    await setupDiffMock();

    // Seed the fingerprint store via the exported helper so the hook's
    // isDuplicateDiff check resolves true on the first call.
    persistDiffFingerprint(KNOWN_FINGERPRINT, WORKTREE_ROOT);

    const { classifyDiff } = await import('./spine-classifier.js');
    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(classifyDiff).not.toHaveBeenCalled();
  });

  it('does call classifyDiff when the fingerprint does not match (dedup guard)', async () => {
    // This test validates the inverse: when the stored fingerprint is different,
    // the hook proceeds to classification.  It also serves as the red-light check
    // that the skip logic is actually wired — removing isDuplicateDiff from the
    // hook would cause the previous test to fail.
    await setupDiffMock();

    // Seed a DIFFERENT fingerprint so isDuplicateDiff returns false.
    persistDiffFingerprint('0000000000000000000000000000000000000000000000000000000000000000', WORKTREE_ROOT);

    const { classifyDiff } = await import('./spine-classifier.js');
    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(classifyDiff).toHaveBeenCalled();
  });
});

// ── Dual-write to cross-session memory ───────────────────────────────────────
//
// Verifies that new-addition items are dual-written to MemoryStore.storeFact,
// that strengthens/contradicts items are NOT written, and that a storeFact
// failure does not prevent the SPINE.md update from completing.

describe('createSpineSessionEndHook — dual-write to memory', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // vi.clearAllMocks() resets call counts but NOT mockImplementation. Reset
    // writeSpine explicitly so a throwing implementation from a prior test
    // (e.g. "does not persist fingerprint when writeSpine throws") cannot leak
    // into these tests and prevent the post-write memory flush from running.
    const { writeSpine } = await import('./spine-store.js');
    vi.mocked(writeSpine).mockReset();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('new-addition INV: calls storeFact with category=convention and content=[id] description', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'INV',
          description: 'All env vars go through env.ts',
          rationale: 'See src/config/env.ts:1',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { addEntry, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    // addEntry mock returns 'INV-001' by default (set at module level)
    vi.mocked(addEntry).mockReturnValue('INV-001');

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(_mockStoreFact).toHaveBeenCalledOnce();
    expect(_mockStoreFact).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'convention',
        content: '[INV-001] All env vars go through env.ts',
        source_surface: 'spine-hook',
      }),
    );
    expect(_mockStoreClose).toHaveBeenCalledOnce();
  });

  it('new-addition TST: calls storeFact with category=preference', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'TST',
          description: 'Prefer named exports over default exports',
          rationale: 'Consistency',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { addEntry, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(addEntry).mockReturnValue('TST-001');

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(_mockStoreFact).toHaveBeenCalledOnce();
    expect(_mockStoreFact).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'preference',
        content: '[TST-001] Prefer named exports over default exports',
        source_surface: 'spine-hook',
      }),
    );
  });

  it('evidence field extracted from description when file:line present', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'INV',
          description: 'Atomic writes via src/utils/atomic-write.ts:12',
          rationale: 'Crash safety',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { addEntry, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(addEntry).mockReturnValue('INV-002');

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(_mockStoreFact).toHaveBeenCalledWith(
      expect.objectContaining({
        evidence: 'src/utils/atomic-write.ts:12',
      }),
    );
  });

  it('strengthens: does NOT call storeFact', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens',
          existingId: 'INV-001',
          existingDescription: 'All env vars go through env.ts',
          description: 'New code also routes through env.ts',
          rationale: 'See src/config/env.ts',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const mockEntry = {
      id: 'INV-001',
      date: '2026-09-01',
      sessionId: 'old-session',
      description: 'All env vars go through env.ts',
    };

    const { findEntry, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(_mockStoreFact).not.toHaveBeenCalled();
  });

  it('contradicts: does NOT call storeFact', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'contradicts',
          existingId: 'INV-001',
          existingDescription: 'All env vars go through env.ts',
          description: 'This module reads process.env directly',
          rationale: 'See legacy.ts:42',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(_mockStoreFact).not.toHaveBeenCalled();
  });

  it('storeFact throws: hook still succeeds and writeSpine was called (best-effort)', async () => {
    await setupDiffMock();

    _mockStoreFact.mockImplementationOnce(() => { throw new Error('DB locked'); });

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'REJ',
          description: 'Never use raw setTimeout for retry',
          rationale: 'Use backoff helper',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { addEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(addEntry).mockReturnValue('REJ-001');

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    const result = await hook(makeSessionEndContext());

    // Hook must not throw
    expect(result).toEqual({});
    // SPINE.md write still happened despite memory failure
    expect(writeSpine).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #3894 regression: reinforcing an entry >300 chars must not truncate the body
// ---------------------------------------------------------------------------

describe('createSpineSessionEndHook — #3894 regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('#3894: reinforcing a 320-char existing entry leaves the original body byte-for-byte intact', async () => {
    // Regression: applyAnnotation previously did `current.slice(0, MAX_DESCRIPTION_LEN)`,
    // which silently truncated existing entries longer than 300 chars (e.g. after a
    // manual amendment). The suffix was then appended onto the cut body, destroying
    // the tail — exactly the symptom in #3894.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    // 320-char body — 20 chars longer than MAX_DESCRIPTION_LEN (300).
    // Mirrors the issue: "... see src/agent/trace/hook-tally.ts)" was the truncated tail.
    const body320 = 'C'.repeat(285) + ' see src/agent/trace/hook-tally.ts)';
    expect(body320.length).toBe(320);

    const mockEntry = {
      id: 'INV-019',
      date: '2026-10-14',
      sessionId: 'old-session',
      description: body320,
    };

    const { findEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [mockEntry] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(findEntry).mockReturnValue(mockEntry);
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'strengthens' as const,
          existingId: 'INV-019',
          existingDescription: body320.slice(0, MAX_DESCRIPTION_LEN), // classifier capped its copy
          description: 'New evidence strengthens this invariant',
          rationale: 'See new test coverage',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    // The original 320-char body must be preserved byte-for-byte
    const desc = mockEntry.description;
    const annotationStart = desc.lastIndexOf(' (reinforced ');
    expect(annotationStart).toBeGreaterThan(0);
    const bodyPart = desc.slice(0, annotationStart);
    expect(bodyPart).toBe(body320); // must equal the full 320-char original
    expect(bodyPart.length).toBe(320); // must not have been truncated to 300

    // Annotation must be complete (closing paren present, not cut off)
    expect(desc).toMatch(/\(reinforced \d{4}-\d{2}-\d{2}\)$/);

    // Exactly one annotation
    const matches = desc.match(/\(reinforced /g) ?? [];
    expect(matches).toHaveLength(1);

    expect(writeSpine).toHaveBeenCalled();
  });
});

// ── Write-ordering: storeFact must NOT be called when writeSpine throws ───────
//
// Regression guard for the bug fixed in this PR: writeSpineFactToMemory was
// originally called inside the item loop BEFORE writeSpine(). If writeSpine
// threw (e.g. disk full), the memory fact was already committed but SPINE.md
// was never updated — permanent store divergence. The fix collects pending
// tuples during the loop and flushes them only after writeSpine succeeds.

describe('createSpineSessionEndHook — write-ordering: storeFact deferred until writeSpine succeeds', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Reset writeSpine implementation so a throwing mock from a prior test
    // cannot leak and suppress the post-write memory flush.
    const { writeSpine } = await import('./spine-store.js');
    vi.mocked(writeSpine).mockReset();
    clearRepoRootSyncCache();
    delete process.env['AFK_DISABLE_SPINE_UPDATE'];
    _capturedAppendCalls.length = 0;
    Object.keys(_mockFsStore).forEach((k) => { delete _mockFsStore[k]; });
  });

  it('storeFact is NOT called when writeSpine throws', async () => {
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'INV',
          description: 'All path helpers remain centralized in paths.ts',
          rationale: 'See src/paths.ts:1',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { addEntry, writeSpine, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(addEntry).mockReturnValue('INV-001');
    // Simulate writeSpine failure (e.g. disk full, permissions error).
    vi.mocked(writeSpine).mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device');
    });

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    // Hook must not throw (best-effort outer catch swallows it).
    const result = await hook(makeSessionEndContext());
    expect(result).toEqual({});

    // The critical assertion: storeFact must NOT have been called because
    // writeSpine threw before the flush loop ran.
    expect(_mockStoreFact).not.toHaveBeenCalled();
  });

  it('storeFact IS called when writeSpine succeeds', async () => {
    // Positive counterpart: confirms the flush loop fires on the happy path.
    await setupDiffMock();

    const { classifyDiff } = await import('./spine-classifier.js');
    vi.mocked(classifyDiff).mockResolvedValue({
      items: [
        {
          label: 'new-addition',
          prefix: 'INV',
          description: 'All path helpers remain centralized in paths.ts',
          rationale: 'See src/paths.ts:1',
        },
      ],
      rawOutput: '[]',
      parsed: true,
    });

    const { addEntry, readSpine } = await import('./spine-store.js');
    vi.mocked(readSpine).mockReturnValue({
      sections: [
        { name: 'Invariants', prefix: 'INV', entries: [] },
        { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
        { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
      ],
      trailer: '',
    });
    vi.mocked(addEntry).mockReturnValue('INV-001');
    // writeSpine succeeds (default mock — no throw).

    const hook = createSpineSessionEndHook({ repoRoot: '/fake/repo' });
    await hook(makeSessionEndContext());

    expect(_mockStoreFact).toHaveBeenCalledOnce();
    expect(_mockStoreFact).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'convention',
        content: '[INV-001] All path helpers remain centralized in paths.ts',
        source_surface: 'spine-hook',
      }),
    );
  });
});
