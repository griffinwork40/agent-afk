/**
 * Tests for presence.ts — Phase 2 session presence file lifecycle.
 *
 * Uses a temp directory via AFK_HOME env override to avoid writing to the
 * real ~/.afk/state/presence/ during tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

let tmpDir: string;
let origAfkHome: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-presence-test-'));
  origAfkHome = process.env['AFK_HOME'];
  process.env['AFK_HOME'] = tmpDir;
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (origAfkHome === undefined) {
    delete process.env['AFK_HOME'];
  } else {
    process.env['AFK_HOME'] = origAfkHome;
  }
});

// Dynamic import after env setup so paths.ts picks up the temp AFK_HOME.
async function getPresenceMod() {
  // Force module re-evaluation by bypassing cache via query param trick is not
  // available in ESM. Instead we rely on `getPresenceDir()` being called at
  // function-call time (not module-load time), which is how presence.ts works.
  const mod = await import('./presence.js');
  return mod;
}

const NULL_WS = { branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null };

function mkInfo(overrides: Partial<import('./presence.js').PresenceFileInfo> = {}): import('./presence.js').PresenceFileInfo {
  return {
    sessionId: 'test-session-1234',
    surface: 'cli',
    cwd: '/tmp/test-project',
    startedAt: new Date().toISOString(),
    model: { provider: 'anthropic', name: 'test-model' },
    workspace: NULL_WS,
    pid: process.pid,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('writePresenceFile + readPresenceFiles', () => {
  it('round-trips: write then read returns the record', async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    const info = mkInfo({ sessionId: 'round-trip-id' });
    await writePresenceFile(info);

    const records = await readPresenceFiles();
    expect(records).toHaveLength(1);
    expect(records[0]!.sessionId).toBe('round-trip-id');
    expect(records[0]!.surface).toBe('cli');
    expect(records[0]!.path).toMatch(/round-trip-id\.json$/);
  });

  it('includes multiple records when multiple files are present', async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'session-a' }));
    await writePresenceFile(mkInfo({ sessionId: 'session-b' }));

    const records = await readPresenceFiles();
    const ids = records.map((r) => r.sessionId).sort();
    expect(ids).toEqual(['session-a', 'session-b']);
  });

  it('round-trips the actor field when present', async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'with-actor', actor: 'main' }));

    const records = await readPresenceFiles();
    expect(records).toHaveLength(1);
    expect(records[0]!.actor).toBe('main');
  });

  it('omits actor cleanly when not set (absent on the record)', async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'no-actor' }));

    const records = await readPresenceFiles();
    expect(records).toHaveLength(1);
    expect(records[0]!.actor).toBeUndefined();
  });
});

describe('updatePresenceCwd', () => {
  it('updates the cwd field on an existing file, preserving every other field', async () => {
    const { writePresenceFile, updatePresenceCwd, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'cwd-update', cwd: '/launch/dir', actor: 'main' }));

    // Simulate a born-named worktree being created mid-session.
    await updatePresenceCwd('cwd-update', '/launch/dir/.afk-worktrees/afk-xyz');

    const records = await readPresenceFiles();
    expect(records).toHaveLength(1);
    expect(records[0]!.cwd).toBe('/launch/dir/.afk-worktrees/afk-xyz');
    // Read-modify-write must not drop the other fields.
    expect(records[0]!.sessionId).toBe('cwd-update');
    expect(records[0]!.actor).toBe('main');
    expect(records[0]!.pid).toBe(process.pid);
  });

  it('is a no-op when no presence file exists (does not throw, creates nothing)', async () => {
    const { updatePresenceCwd, readPresenceFiles } = await getPresenceMod();
    await expect(updatePresenceCwd('ghost-session', '/some/where')).resolves.toBeUndefined();
    expect(await readPresenceFiles()).toHaveLength(0);
  });
});

describe('removePresenceFile', () => {
  it('deletes the file; subsequent readPresenceFiles omits it', async () => {
    const { writePresenceFile, removePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'to-delete' }));
    expect(await readPresenceFiles()).toHaveLength(1);

    await removePresenceFile('to-delete');
    expect(await readPresenceFiles()).toHaveLength(0);
  });

  it('is a no-op on a non-existent session ID (does not throw)', async () => {
    const { removePresenceFile } = await getPresenceMod();
    await expect(removePresenceFile('does-not-exist')).resolves.toBeUndefined();
  });
});

describe('removePresenceFileSync', () => {
  it('deletes the file synchronously', async () => {
    const { writePresenceFile, removePresenceFileSync, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'sync-del' }));
    removePresenceFileSync('sync-del');

    const records = await readPresenceFiles();
    expect(records).toHaveLength(0);
  });

  it('is a no-op on a non-existent file (does not throw)', async () => {
    const { removePresenceFileSync } = await getPresenceMod();
    expect(() => removePresenceFileSync('ghost-session')).not.toThrow();
  });
});

describe('readPresenceFiles edge cases', () => {
  it('returns [] when the presence dir does not exist', async () => {
    const { readPresenceFiles } = await getPresenceMod();
    // tmpDir exists but no state/presence/ subdir was created yet.
    const records = await readPresenceFiles();
    expect(records).toHaveLength(0);
  });

  it('skips malformed JSON files silently', async () => {
    const { readPresenceFiles } = await getPresenceMod();
    // Create the presence dir manually and write a bad JSON file.
    const presenceDir = path.join(tmpDir, 'state', 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    fs.writeFileSync(path.join(presenceDir, 'bad.json'), '{ invalid json }', 'utf8');

    const records = await readPresenceFiles();
    expect(records).toHaveLength(0);
  });

  it('skips files without a sessionId field', async () => {
    const { readPresenceFiles } = await getPresenceMod();
    const presenceDir = path.join(tmpDir, 'state', 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    fs.writeFileSync(path.join(presenceDir, 'nosession.json'), JSON.stringify({ surface: 'cli' }), 'utf8');

    const records = await readPresenceFiles();
    expect(records).toHaveLength(0);
  });

  it('skips non-.json files', async () => {
    const { readPresenceFiles } = await getPresenceMod();
    const presenceDir = path.join(tmpDir, 'state', 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    fs.writeFileSync(path.join(presenceDir, 'some-file.txt'), 'hello', 'utf8');

    const records = await readPresenceFiles();
    expect(records).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Session-status contract: schema version, heartbeat, pid liveness.
//
// The bug these guard: presence cleanup runs only from
// `process.once('exit'|'SIGINT'|'SIGTERM')`, none of which fire on SIGKILL or an
// OOM kill, and nothing reaps the presence directory. A crashed session
// therefore appeared live forever to every consumer (`/watch` auto-subscribe,
// the Telegram bot, any status UI).
// ---------------------------------------------------------------------------

/**
 * A pid that is definitively not running, found WITHOUT creating a process.
 *
 * Probes downward from implausibly-high values and returns the first one the
 * kernel reports as `ESRCH` (no such process). `pid_max` differs per platform
 * (~99999 on macOS, up to 4194304 on Linux), so no single literal is portably
 * unusable — but probing finds a usable one on any platform.
 *
 * Deliberately does NOT spawn-and-reap a real process to obtain a dead pid, for
 * two reasons:
 *   1. Churning pids raises the odds of pid REUSE elsewhere in the suite. The
 *      process-group-kill test in `tools/handlers/bash.test.ts` probes a
 *      grandchild pid with `kill -0` after a 100ms reap window and fails if
 *      anything has recycled it — observed failing exactly this way in CI.
 *   2. A reaped pid can itself be recycled before the assertion runs, which
 *      would make THIS test flake in the opposite direction.
 *
 * Only `ESRCH` is accepted. `EPERM` means the process exists but belongs to
 * another user, which `isProcessAlive` correctly treats as alive.
 */
function unusedPid(): number {
  for (const candidate of [4_194_305, 4_194_304, 999_999, 99_999]) {
    try {
      process.kill(candidate, 0);
      // No throw ⇒ it exists ⇒ not usable as a dead pid. Try the next.
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return candidate;
    }
  }
  throw new Error('could not find an unused pid to test against');
}

/** Write a presence file directly, bypassing writePresenceFile's stamping. */
function writeRawPresence(sessionId: string, obj: Record<string, unknown>): void {
  const presenceDir = path.join(tmpDir, 'state', 'presence');
  fs.mkdirSync(presenceDir, { recursive: true });
  fs.writeFileSync(path.join(presenceDir, `${sessionId}.json`), JSON.stringify(obj), 'utf8');
}

describe('presence schema version', () => {
  it('writePresenceFile stamps the current schema version', async () => {
    const { writePresenceFile, readPresenceFiles, PRESENCE_SCHEMA_VERSION } = await getPresenceMod();
    await writePresenceFile(mkInfo());

    const [record] = await readPresenceFiles();
    expect(record?.schemaVersion).toBe(PRESENCE_SCHEMA_VERSION);
  });

  it('lets a caller-supplied schemaVersion win over the default', async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ schemaVersion: 99 }));

    const [record] = await readPresenceFiles();
    expect(record?.schemaVersion).toBe(99);
  });

  it('reads a legacy record with no schemaVersion or heartbeatAt (fails soft)', async () => {
    const { readPresenceFiles } = await getPresenceMod();
    // Exactly the shape written before versioning existed.
    writeRawPresence('legacy-1', {
      sessionId: 'legacy-1',
      surface: 'cli',
      cwd: '/tmp/x',
      startedAt: new Date().toISOString(),
      model: { provider: 'p', name: 'm' },
      workspace: NULL_WS,
      pid: process.pid,
    });

    const [record] = await readPresenceFiles();
    expect(record?.sessionId).toBe('legacy-1');
    expect(record?.schemaVersion).toBeUndefined();
    expect(record?.heartbeatAgeMs).toBeNull();
    // Still classifiable — a missing version must not cost us liveness.
    expect(record?.liveness).toBe('alive');
  });
});

describe('presence heartbeat', () => {
  it('writePresenceFile stamps an initial heartbeatAt', async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo());

    const [record] = await readPresenceFiles();
    expect(typeof record?.heartbeatAt).toBe('string');
    expect(record?.heartbeatAgeMs).not.toBeNull();
    expect(record!.heartbeatAgeMs!).toBeLessThan(60_000);
  });

  it('touchPresenceHeartbeat refreshes the timestamp, preserving every other field', async () => {
    const { writePresenceFile, touchPresenceHeartbeat, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'hb-1', afk: true, surface: 'telegram' }));
    const before = (await readPresenceFiles())[0]!;

    // Force a measurable gap, then backdate so the refresh is observable
    // regardless of clock granularity.
    writeRawPresence('hb-1', {
      ...before,
      path: undefined,
      liveness: undefined,
      heartbeatAgeMs: undefined,
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
    });
    const stale = (await readPresenceFiles())[0]!;
    expect(stale.heartbeatAgeMs!).toBeGreaterThan(60_000);

    await touchPresenceHeartbeat('hb-1');

    const after = (await readPresenceFiles())[0]!;
    expect(after.heartbeatAgeMs!).toBeLessThan(60_000);
    // Other fields survive the read-modify-write.
    expect(after.afk).toBe(true);
    expect(after.surface).toBe('telegram');
    expect(after.sessionId).toBe('hb-1');
  });

  it('touchPresenceHeartbeat is a no-op when no presence file exists', async () => {
    const { touchPresenceHeartbeat, readPresenceFiles } = await getPresenceMod();
    await expect(touchPresenceHeartbeat('nope')).resolves.toBeUndefined();
    expect(await readPresenceFiles()).toHaveLength(0);
  });
});

describe('presence liveness annotation', () => {
  it("classifies the current process as 'alive'", async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ pid: process.pid }));

    const [record] = await readPresenceFiles();
    expect(record?.liveness).toBe('alive');
  });

  it("classifies a nonexistent pid as 'dead'", async () => {
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ pid: unusedPid() }));

    const [record] = await readPresenceFiles();
    expect(record?.liveness).toBe('dead');
  });

  it("classifies an absent or nonsense pid as 'unknown', never 'dead'", async () => {
    const { readPresenceFiles } = await getPresenceMod();
    const base = {
      surface: 'cli',
      cwd: '/tmp/x',
      startedAt: new Date().toISOString(),
      model: { provider: 'p', name: 'm' },
      workspace: NULL_WS,
    };
    writeRawPresence('no-pid', { ...base, sessionId: 'no-pid' });
    writeRawPresence('bad-pid', { ...base, sessionId: 'bad-pid', pid: 'not-a-number' });
    writeRawPresence('zero-pid', { ...base, sessionId: 'zero-pid', pid: 0 });

    const records = await readPresenceFiles();
    expect(records).toHaveLength(3);
    for (const r of records) {
      expect(r.liveness).toBe('unknown');
    }
  });

  it('DOES NOT filter dead records out of readPresenceFiles', async () => {
    // Safety invariant. The worktree sweep decides whether a worktree is in use
    // from these records; a false 'dead' that removed one would let the sweep
    // delete a live session's worktree. Liveness is an annotation, not a filter.
    const { writePresenceFile, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'alive-1', pid: process.pid }));
    await writePresenceFile(mkInfo({ sessionId: 'dead-1', pid: unusedPid() }));

    const records = await readPresenceFiles();
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.sessionId).sort()).toEqual(['alive-1', 'dead-1']);
  });
});

describe('readLivePresenceFiles', () => {
  it("drops records proven 'dead' and keeps 'alive' ones", async () => {
    const { writePresenceFile, readLivePresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'alive-1', pid: process.pid }));
    await writePresenceFile(mkInfo({ sessionId: 'dead-1', pid: unusedPid() }));

    const live = await readLivePresenceFiles();
    expect(live.map((r) => r.sessionId)).toEqual(['alive-1']);
  });

  it("RETAINS 'unknown' records — hiding a running session is the worse failure", async () => {
    const { readLivePresenceFiles } = await getPresenceMod();
    writeRawPresence('no-pid', {
      sessionId: 'no-pid',
      surface: 'cli',
      cwd: '/tmp/x',
      startedAt: new Date().toISOString(),
      model: { provider: 'p', name: 'm' },
      workspace: NULL_WS,
    });

    const live = await readLivePresenceFiles();
    expect(live.map((r) => r.sessionId)).toEqual(['no-pid']);
  });

  it('drops stale heartbeats when maxHeartbeatAgeMs is set', async () => {
    const { readLivePresenceFiles } = await getPresenceMod();
    const base = {
      surface: 'cli',
      cwd: '/tmp/x',
      startedAt: new Date().toISOString(),
      model: { provider: 'p', name: 'm' },
      workspace: NULL_WS,
      pid: process.pid,
    };
    writeRawPresence('fresh', {
      ...base, sessionId: 'fresh', heartbeatAt: new Date().toISOString(),
    });
    writeRawPresence('stale', {
      ...base, sessionId: 'stale', heartbeatAt: new Date(Date.now() - 600_000).toISOString(),
    });

    const live = await readLivePresenceFiles({ maxHeartbeatAgeMs: 60_000 });
    expect(live.map((r) => r.sessionId)).toEqual(['fresh']);
  });

  it('keeps records with no heartbeat even when maxHeartbeatAgeMs is set', async () => {
    // Absence of a heartbeat is not evidence of death — pre-heartbeat records
    // must stay visible or upgrading afk would blank the session list.
    const { readLivePresenceFiles } = await getPresenceMod();
    writeRawPresence('no-hb', {
      sessionId: 'no-hb',
      surface: 'cli',
      cwd: '/tmp/x',
      startedAt: new Date().toISOString(),
      model: { provider: 'p', name: 'm' },
      workspace: NULL_WS,
      pid: process.pid,
    });

    const live = await readLivePresenceFiles({ maxHeartbeatAgeMs: 1 });
    expect(live.map((r) => r.sessionId)).toEqual(['no-hb']);
  });

  it('keeps a record whose heartbeatAgeMs equals maxHeartbeatAgeMs exactly (boundary is inclusive)', async () => {
    // The filter is `heartbeatAgeMs <= maxHeartbeatAgeMs`, so the boundary value
    // must be KEPT, not dropped. This pins the exact boundary condition.
    //
    // We freeze time (vi.useFakeTimers) so Date.now() inside readPresenceFiles
    // returns a known value T, then write a heartbeatAt of exactly T - THRESHOLD_MS.
    // The computed heartbeatAgeMs is then exactly THRESHOLD_MS, and the `<=`
    // assertion should keep it. A second record 1 ms older verifies the
    // boundary is not off-by-one in the other direction.
    const { readLivePresenceFiles } = await getPresenceMod();
    const THRESHOLD_MS = 60_000;
    const NOW = Date.now();

    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      // Exactly at boundary: heartbeatAgeMs === THRESHOLD_MS → must be KEPT.
      writeRawPresence('at-boundary', {
        sessionId: 'at-boundary',
        surface: 'cli',
        cwd: '/tmp/x',
        startedAt: new Date().toISOString(),
        model: { provider: 'p', name: 'm' },
        workspace: NULL_WS,
        pid: process.pid,
        heartbeatAt: new Date(NOW - THRESHOLD_MS).toISOString(),
      });
      // One millisecond over boundary: heartbeatAgeMs === THRESHOLD_MS + 1 → must be DROPPED.
      writeRawPresence('over-boundary', {
        sessionId: 'over-boundary',
        surface: 'cli',
        cwd: '/tmp/x',
        startedAt: new Date().toISOString(),
        model: { provider: 'p', name: 'm' },
        workspace: NULL_WS,
        pid: process.pid,
        heartbeatAt: new Date(NOW - THRESHOLD_MS - 1).toISOString(),
      });

      const live = await readLivePresenceFiles({ maxHeartbeatAgeMs: THRESHOLD_MS });
      const ids = live.map((r) => r.sessionId);
      // Boundary record must be kept (heartbeatAgeMs === maxHeartbeatAgeMs is inclusive).
      expect(ids).toContain('at-boundary');
      // One-ms-over record must be dropped.
      expect(ids).not.toContain('over-boundary');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// setPresenceBlocked — the blocked-on-human marker
// ---------------------------------------------------------------------------

describe('setPresenceBlocked', () => {
  it('stamps an ISO timestamp on set and removes the key on clear', async () => {
    const { writePresenceFile, setPresenceBlocked, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'blocked-1' }));

    const before = Date.now();
    await setPresenceBlocked('blocked-1', true);
    const after = Date.now();

    const set = (await readPresenceFiles())[0]!;
    expect(typeof set.blockedSince).toBe('string');
    const stamped = Date.parse(set.blockedSince!);
    expect(Number.isNaN(stamped)).toBe(false);
    // Within the call window (1s slack for clock granularity).
    expect(stamped).toBeGreaterThanOrEqual(before - 1000);
    expect(stamped).toBeLessThanOrEqual(after + 1000);

    await setPresenceBlocked('blocked-1', false);
    const cleared = (await readPresenceFiles())[0]!;
    // Absence, not a sentinel — a reader tests presence of the key.
    expect(cleared.blockedSince).toBeUndefined();
    expect(Object.hasOwn(cleared, 'blockedSince')).toBe(false);
  });

  it('preserves every other field, including afk (they are independent)', async () => {
    const { writePresenceFile, patchPresenceFile, setPresenceBlocked, readPresenceFiles } =
      await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'blocked-2', cwd: '/tmp/keepme' }));
    await patchPresenceFile('blocked-2', (r) => { r.afk = true; });

    await setPresenceBlocked('blocked-2', true);
    const rec = (await readPresenceFiles())[0]!;

    expect(rec.afk).toBe(true);                 // afk survives a blocked write
    expect(rec.blockedSince).toBeDefined();     // both can be true at once
    expect(rec.cwd).toBe('/tmp/keepme');
    expect(rec.pid).toBe(process.pid);
    expect(rec.surface).toBe('cli');
    expect(rec.schemaVersion).toBe(1);          // additive field: no version bump

    // Clearing blocked must not disturb the afk posture.
    await setPresenceBlocked('blocked-2', false);
    expect((await readPresenceFiles())[0]!.afk).toBe(true);
  });

  it('is a silent no-op for a session with no presence file (subagents)', async () => {
    const { setPresenceBlocked, readPresenceFiles } = await getPresenceMod();
    // Must not throw and must not conjure a file — an elicitation from a
    // subagent (which never has presence) still routes normally.
    await expect(setPresenceBlocked('no-such-session', true)).resolves.toBeUndefined();
    expect(await readPresenceFiles()).toHaveLength(0);
  });

  it('is idempotent and last-write-wins on a repeated set', async () => {
    const { writePresenceFile, setPresenceBlocked, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'blocked-3' }));

    await setPresenceBlocked('blocked-3', true);
    const first = (await readPresenceFiles())[0]!.blockedSince!;
    await new Promise((r) => setTimeout(r, 5));
    await setPresenceBlocked('blocked-3', true);
    const second = (await readPresenceFiles())[0]!.blockedSince!;

    expect(Date.parse(second)).toBeGreaterThanOrEqual(Date.parse(first));
    // Two clears in a row must also be safe.
    await setPresenceBlocked('blocked-3', false);
    await setPresenceBlocked('blocked-3', false);
    expect((await readPresenceFiles())[0]!.blockedSince).toBeUndefined();
  });

  it('leaves a corrupt presence file untouched instead of throwing', async () => {
    const { setPresenceBlocked } = await getPresenceMod();
    const presenceDir = path.join(tmpDir, 'state', 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    const p = path.join(presenceDir, 'corrupt.json');
    fs.writeFileSync(p, '{not json', 'utf8');

    await expect(setPresenceBlocked('corrupt', true)).resolves.toBeUndefined();
    expect(fs.readFileSync(p, 'utf8')).toBe('{not json');
  });
});

// ---------------------------------------------------------------------------
// Per-session write serialization
// ---------------------------------------------------------------------------

describe('presence write serialization', () => {
  // Invariant under test: every presence mutator is a read → modify → write
  // cycle that awaits between the read and the write. Two overlapping calls for
  // one session therefore both read the SAME pre-mutation record, and the later
  // write drops the earlier mutation unless the writes are serialized per
  // session. These assertions are deliberately cross-FIELD: whichever write
  // happens to land last, an unserialized implementation can only ever preserve
  // one of the two mutations, so the test fails 100% of the time rather than
  // flaking on fs scheduling.
  it('does not drop a concurrent mutation to a different field (lost update)', async () => {
    const { writePresenceFile, setPresenceBlocked, patchPresenceFile, readPresenceFiles } =
      await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'race-1' }));

    // Fire both WITHOUT awaiting the first, so the two read-modify-write cycles
    // overlap exactly as the elicitation router's unawaited set/clear pair does.
    await Promise.all([setPresenceBlocked('race-1', true), patchPresenceFile('race-1', (r) => { r.afk = true; })]);

    const rec = (await readPresenceFiles())[0]!;
    expect(rec.blockedSince).toBeDefined();
    expect(rec.afk).toBe(true);
  });

  it('preserves every mutation across three overlapping writers', async () => {
    const { writePresenceFile, setPresenceBlocked, patchPresenceFile, updatePresenceCwd, readPresenceFiles } =
      await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'race-2', cwd: '/tmp/before' }));

    await Promise.all([
      setPresenceBlocked('race-2', true),
      patchPresenceFile('race-2', (r) => { r.afk = true; }),
      updatePresenceCwd('race-2', '/tmp/after'),
    ]);

    const rec = (await readPresenceFiles())[0]!;
    expect(rec.blockedSince).toBeDefined();
    expect(rec.afk).toBe(true);
    expect(rec.cwd).toBe('/tmp/after');
  });

  it('applies an unawaited set then clear in call order, leaving no stale marker', async () => {
    const { writePresenceFile, setPresenceBlocked, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'race-3' }));

    // The router's exact shape: set fired and NOT awaited, clear fired while the
    // set's write is still in flight. Serialized, the clear always lands last.
    const set = setPresenceBlocked('race-3', true);
    const clear = setPresenceBlocked('race-3', false);
    await Promise.all([set, clear]);

    expect((await readPresenceFiles())[0]!.blockedSince).toBeUndefined();
  });

  it('does not let a concurrent mutator resurrect a removed presence file', async () => {
    const { writePresenceFile, removePresenceFile, setPresenceBlocked, readPresenceFiles } =
      await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'race-4' }));

    // A session exiting while a blocked-clear is still in flight: an unordered
    // unlink lets the mutator's writeFile recreate the file for a dead session.
    await Promise.all([setPresenceBlocked('race-4', true), removePresenceFile('race-4')]);

    expect(await readPresenceFiles()).toHaveLength(0);
  });

  it('patchPresenceFile does not recreate a file deleted between its read and write (no-resurrection)', async () => {
    const { writePresenceFile, patchPresenceFile, readPresenceFiles } =
      await getPresenceMod();
    const sessionId = 'race-patch-no-resurrect';
    await writePresenceFile(mkInfo({ sessionId }));

    // Delete after the read but before the patch can commit.
    const { getPresenceDir } = await import('../../paths.js');
    await patchPresenceFile(sessionId, () => {
      fs.unlinkSync(path.join(getPresenceDir(), `${sessionId}.json`));
    });

    expect(await readPresenceFiles()).toHaveLength(0);
  });

  it('serializes per session, so one session does not swallow another\'s write', async () => {
    const { writePresenceFile, setPresenceBlocked, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'race-5a' }));
    await writePresenceFile(mkInfo({ sessionId: 'race-5b' }));

    await Promise.all([setPresenceBlocked('race-5a', true), setPresenceBlocked('race-5b', true)]);

    const byId = new Map((await readPresenceFiles()).map((r) => [r.sessionId, r]));
    expect(byId.get('race-5a')!.blockedSince).toBeDefined();
    expect(byId.get('race-5b')!.blockedSince).toBeDefined();
  });

  it('keeps working after a tail drains (queue entry is evicted, not leaked)', async () => {
    const { writePresenceFile, setPresenceBlocked, readPresenceFiles } = await getPresenceMod();
    await writePresenceFile(mkInfo({ sessionId: 'race-6' }));

    await setPresenceBlocked('race-6', true);
    await setPresenceBlocked('race-6', false);
    await setPresenceBlocked('race-6', true);

    expect((await readPresenceFiles())[0]!.blockedSince).toBeDefined();
  });
});
