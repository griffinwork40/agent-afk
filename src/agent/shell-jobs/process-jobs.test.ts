import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTraceWriter } from '../trace/writer.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProcessJobCapError, ProcessJobRegistry, isProcessJobId } from './process-jobs.js';
import { enforceSessionQuota, sweepProcessJobDirs } from './process-jobs.sweep.js';
import { ProcessLogSink } from './process-log-sink.js';
import { rmSyncRetry } from '../../__test-utils__/rm-sync-retry.js';

// Real processes: these tests exercise process groups, signals and pipes.
// POSIX-shaped commands run under the resolved shell (Git Bash on Windows).

let dir: string;
let reg: ProcessJobRegistry;

function makeRegistry(extra: Partial<ConstructorParameters<typeof ProcessJobRegistry>[0]> = {}): ProcessJobRegistry {
  return new ProcessJobRegistry({
    logDir: dir, sweep: false, cancelGraceMs: 300, closeGraceMs: 200, reapGraceMs: 200, ...extra,
  });
}

// POSIX has process groups (probe `-pgid`); Windows has none, so the job's
// reach there is the leader's tree and the probe is the leader pid. This picks
// a probe, it does not skip anything: every assertion runs on every platform.
const HAS_PROCESS_GROUPS = process.platform !== 'win32';

function groupAlive(pgid: number): boolean {
  try { process.kill(HAS_PROCESS_GROUPS ? -pgid : pgid, 0); return true; } catch { return false; }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-proc-jobs-'));
  reg = makeRegistry();
});

afterEach(async () => {
  await reg.killAll();
  rmSyncRetry(dir);
});

describe('ProcessJobRegistry', () => {
  it('returns immediately with a proc- id and a running status', () => {
    const t0 = Date.now();
    const job = reg.start({ command: 'sleep 5', env: process.env });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(isProcessJobId(job.id)).toBe(true);
    expect(job.status).toBe('running');
    expect(job.pid).toBeGreaterThan(0);
    expect(job.logPath.startsWith(dir)).toBe(true);
  });

  it('records completed with exit 0 and writes output to the log', async () => {
    const job = reg.start({ command: 'echo hello-log; echo err-line 1>&2', env: process.env });
    const done = await reg.waitFor(job.id);
    expect(done?.status).toBe('completed');
    expect(done?.exitCode).toBe(0);
    const log = fs.readFileSync(job.logPath, 'utf8');
    expect(log).toContain('hello-log');
    expect(log).toContain('err-line');
    expect(reg.tail(job.id, 100)).toContain('hello-log');
  });

  it('records failed with the real exit code', async () => {
    const job = reg.start({ command: 'exit 3', env: process.env });
    const done = await reg.waitFor(job.id);
    expect(done?.status).toBe('failed');
    expect(done?.exitCode).toBe(3);
  });

  it('emits started synchronously, once the job is already in list()', () => {
    const seen: string[][] = [];
    reg.on('started', (j) => seen.push([j.id, ...reg.list().map((l) => `${l.id}:${l.status}`)]));
    const job = reg.start({ command: 'sleep 5', env: process.env });
    expect(seen).toEqual([[job.id, `${job.id}:running`]]);
  });

  it('a throwing started listener does not fail start()', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      reg.on('started', () => { throw new Error('footer write failed'); });
      const job = reg.start({ command: 'sleep 5', env: process.env });
      expect(reg.get(job.id)?.status).toBe('running');
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('footer write failed'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('emits settled exactly once per job', async () => {
    const seen: string[] = [];
    reg.on('settled', (j) => seen.push(`${j.id}:${j.status}`));
    const job = reg.start({ command: 'true', env: process.env });
    await reg.waitFor(job.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual([`${job.id}:completed`]);
  });

  it('cancel reaps the whole process group, including background grandchildren', async () => {
    const job = reg.start({ command: 'sleep 300 & sleep 300', env: process.env });
    await new Promise((r) => setTimeout(r, 200));
    expect(groupAlive(job.pid!)).toBe(true);
    const snap = reg.cancel(job.id, 'model');
    expect(snap?.cancelSource).toBe('model');
    const done = await reg.waitFor(job.id);
    expect(done?.status).toBe('cancelled');
    // Poll until the group is gone: the killed process can linger as a zombie
    // briefly after SIGKILL until init/subreaper collects it.
    await vi.waitFor(() => expect(groupAlive(job.pid!)).toBe(false), { timeout: 5000, interval: 20 });
  });

  it('escalates to SIGKILL when the process traps SIGTERM', async () => {
    const job = reg.start({ command: "trap '' TERM; sleep 300", env: process.env });
    await new Promise((r) => setTimeout(r, 200));
    reg.cancel(job.id, 'model');
    const done = await reg.waitFor(job.id);
    expect(done?.status).toBe('cancelled');
    // Poll until the group is gone: the killed process can linger as a zombie
    // briefly after SIGKILL until init/subreaper collects it.
    await vi.waitFor(() => expect(groupAlive(job.pid!)).toBe(false), { timeout: 5000, interval: 20 });
  });

  it('cancel after natural exit sends no signal and keeps the natural status', async () => {
    const job = reg.start({ command: 'true', env: process.env });
    await reg.waitFor(job.id);
    const spy = vi.spyOn(process, 'kill');
    const snap = reg.cancel(job.id, 'model');
    expect(snap?.status).toBe('completed');
    expect(snap?.cancelSource).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('reaps group members that outlive the leader and reports it', async () => {
    // The leader exits at once; the backgrounded sleep keeps the pipe open.
    const job = reg.start({ command: 'sleep 30 & exit 0', env: process.env });
    const done = await reg.waitFor(job.id);
    // Contract: Windows never signals after leader exit (freed PID), so it
    // only releases the pipes and reports no reap.
    expect(done?.orphansReaped).toBe(HAS_PROCESS_GROUPS);
    expect(done?.exitCode).toBe(0);
    // Poll until the group is gone: the SIGKILLed orphan can remain a zombie
    // briefly until init/subreaper collects it; a single immediate check
    // can land inside that window on a loaded ubuntu runner.
    await vi.waitFor(() => expect(groupAlive(job.pid!)).toBe(false), { timeout: 5000, interval: 20 });
  });

  it('reaps output-redirected group members that escape pipe detection', async () => {
    // Invariant: `sleep 30 >/dev/null 2>&1 & exit 0` closes the leader's pipe
    // ends as soon as it exits (the descendant uses its own redirected fds, not
    // the inherited pipes), so the 'close' event fires immediately — before the
    // closeGraceMs timer.  On POSIX the launcher must probe the group before
    // settling and reap survivors; on Windows it cannot signal after leader exit
    // (freed PID) so orphansReaped is false.
    const job = reg.start({ command: 'sleep 30 >/dev/null 2>&1 & exit 0', env: process.env });
    const done = await reg.waitFor(job.id);
    expect(done?.orphansReaped).toBe(HAS_PROCESS_GROUPS);
    expect(done?.exitCode).toBe(0);
    // POSIX: the reaped group is gone. win32: the probe is the leader pid,
    // which is gone once the leader exited.
    // Poll until the group is gone: the SIGKILLed orphan can remain a zombie
    // briefly until init/subreaper collects it.
    await vi.waitFor(() => expect(groupAlive(job.pid!)).toBe(false), { timeout: 5000, interval: 20 });
  });

  it('a cancel during the post-exit grace keeps the natural outcome', async () => {
    // Leader exits 0 at once; a backgrounded sleep holds the pipe (not output-
    // redirected), so the job is still settling (close-grace or orphan reap) when
    // the cancel lands.
    //
    // We poll registry.leaderExited() — the same Node 'exit'-event flag that
    // cancel() checks — rather than an OS PID probe.  On slow Windows runners
    // the OS PID can be gone before Node delivers 'exit', so a PID probe
    // triggers cancel() before the guard has fired, stamping cancelSource and
    // causing the assertion to fail.  Polling the registry's own signal removes
    // the race: once leaderExited() is true the cancel() guard will always
    // reject the cancel.
    //
    // closeGraceMs is large (1000 ms) so the job is still settling when cancel
    // lands; this still exercises the post-exit-grace cancel path.
    const registry = makeRegistry({ closeGraceMs: 1000, reapGraceMs: 200 });
    try {
      const job = registry.start({ command: 'sleep 30 & exit 0', env: process.env });
      // Wait until the registry's leader-exit flag is set (Node 'exit' event
      // delivered).  The poll is bounded to 5 s — immune to scheduler jitter.
      await vi.waitFor(
        () => { expect(registry.leaderExited(job.id)).toBe(true); },
        { timeout: 5000, interval: 20 },
      );
      const snap = registry.cancel(job.id, 'model');
      // cancel() leaderExited() guard refuses the cancel, so cancelSource stays
      // undefined and the job keeps its natural outcome.
      expect(snap?.cancelSource).toBeUndefined();
      const done = await registry.waitFor(job.id);
      expect(done?.status).toBe('completed');
      expect(done?.orphansReaped).toBe(HAS_PROCESS_GROUPS);
    } finally {
      await registry.killAll();
    }
  });

  it('refuses new jobs once teardown has begun', async () => {
    await reg.killAll();
    expect(() => reg.start({ command: 'true', env: process.env })).toThrow(/session is ending/);
  });

  it('times out at the max runtime with timed_out status', async () => {
    const job = reg.start({ command: 'sleep 300', env: process.env, maxRuntimeMs: 200 });
    const done = await reg.waitFor(job.id);
    expect(done?.status).toBe('timed_out');
  });

  it('enforces the concurrency cap', async () => {
    const small = makeRegistry({ maxConcurrent: 1 });
    try {
      small.start({ command: 'sleep 5', env: process.env });
      expect(() => small.start({ command: 'sleep 5', env: process.env })).toThrow(ProcessJobCapError);
    } finally {
      await small.killAll();
    }
  });

  it('killAll stops every running job as teardown and removes the exit hook', async () => {
    const before = process.listenerCount('exit');
    const a = reg.start({ command: 'sleep 300', env: process.env });
    expect(process.listenerCount('exit')).toBe(before + 1);
    const stopped = await reg.killAll();
    expect(stopped.map((j) => j.id)).toEqual([a.id]);
    expect(reg.get(a.id)?.status).toBe('cancelled');
    expect(reg.get(a.id)?.cancelSource).toBe('teardown');
    expect(process.listenerCount('exit')).toBe(before);
  });

  it('a spawn failure in a missing cwd settles as failed', async () => {
    const job = reg.start({ command: 'true', env: process.env, cwd: path.join(dir, 'nope') });
    const done = await reg.waitFor(job.id);
    expect(done?.status).toBe('failed');
  });
});

describe('ProcessJobRegistry.setTraceWriter (resume rebind)', () => {
  it('events after a rebind go to the new writer, not the original writer', async () => {
    const writer1 = new InMemoryTraceWriter();
    const writer2 = new InMemoryTraceWriter();
    const r = new ProcessJobRegistry({ logDir: dir, sweep: false, cancelGraceMs: 300, traceWriter: writer1 });
    // Rebind to writer2 before any job runs.
    r.setTraceWriter(writer2);
    const job = r.start({ command: 'echo settled-test', env: process.env });
    await r.waitFor(job.id);
    const isSettled = (e: { kind: string; payload: unknown }): boolean =>
      e.kind === 'session_phase' &&
      typeof e.payload === 'object' && e.payload !== null &&
      (e.payload as Record<string, unknown>)['phase'] === 'background_process_settled';
    const settled1 = writer1.events.filter(isSettled);
    const settled2 = writer2.events.filter(isSettled);
    expect(settled1).toHaveLength(0);
    expect(settled2).toHaveLength(1);
    const payload = settled2[0]!.payload as { metadata: Record<string, unknown> };
    expect(payload.metadata['exitCode']).toBe(0);
    expect(typeof payload.metadata['durationMs']).toBe('number');
    await r.killAll();
  });
});

describe('ProcessLogSink', () => {
  it('rotates at the cap without losing the process and bounds disk use', () => {
    const logPath = path.join(dir, 'x.log');
    const sink = new ProcessLogSink({ logPath, capBytes: 1024, tailChars: 256 });
    for (let i = 0; i < 10; i++) sink.write(Buffer.alloc(600, 'a'));
    sink.close();
    expect(sink.rotations).toBeGreaterThan(0);
    expect(sink.totalBytes).toBe(6000);
    expect(fs.statSync(logPath).size).toBeLessThanOrEqual(1024);
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(sink.tail().length).toBeLessThanOrEqual(512);
  });

  it('keeps a UTF-8 character split across chunks of one stream intact', () => {
    const sink = new ProcessLogSink({ logPath: path.join(dir, 'u.log') });
    const bytes = Buffer.from('héllo', 'utf8');
    sink.write(bytes.subarray(0, 2), 'stdout');
    sink.write(Buffer.from('X'), 'stderr');
    sink.write(bytes.subarray(2), 'stdout');
    sink.close();
    expect(sink.tail()).toContain('héllo'.slice(2));
    expect(sink.tail()).not.toContain('\uFFFD');
  });

  it('strips ANSI from the in-memory tail but keeps raw bytes in the file', () => {
    const logPath = path.join(dir, 'y.log');
    const sink = new ProcessLogSink({ logPath });
    sink.write(Buffer.from('\x1b[31mred\x1b[0m'));
    sink.close();
    expect(sink.tail()).toBe('red');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('\x1b[31m');
  });
});

describe('enforceSessionQuota', () => {
  it('deletes oldest settled logs first and never touches live logs', () => {
    const old = path.join(dir, 'proc-1.log');
    const live = path.join(dir, 'proc-2.log');
    const newer = path.join(dir, 'proc-3.log');
    fs.writeFileSync(old, Buffer.alloc(400));
    fs.writeFileSync(live, Buffer.alloc(400));
    fs.writeFileSync(newer, Buffer.alloc(400));
    const t = Date.now() / 1000;
    fs.utimesSync(old, t - 300, t - 300);
    fs.utimesSync(live, t - 400, t - 400);
    enforceSessionQuota(dir, 900, new Set([live]));
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(newer)).toBe(true);
  });

  it('protects the .1 rotation file alongside the live log', () => {
    // Arrange: a live log, its rotation (.1), and an old settled log.
    const live = path.join(dir, 'proc-1.log');
    const liveRot = `${live}.1`;
    const settled = path.join(dir, 'proc-2.log');
    fs.writeFileSync(live, Buffer.alloc(400));
    fs.writeFileSync(liveRot, Buffer.alloc(400));
    fs.writeFileSync(settled, Buffer.alloc(400));
    const t = Date.now() / 1000;
    fs.utimesSync(settled, t - 300, t - 300);
    fs.utimesSync(liveRot, t - 400, t - 400); // older but should be protected
    // Quota tight enough to require deletion but liveLogPaths only names `live`.
    enforceSessionQuota(dir, 500, new Set([live]));
    // The rotation (.1) is protected because it shares the base path with the
    // live log. The settled log is the oldest deletable candidate.
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(liveRot)).toBe(true);
    expect(fs.existsSync(settled)).toBe(false);
  });
});

describe('sweepProcessJobDirs', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-sweep-root-'));
  });

  afterEach(() => {
    rmSyncRetry(root);
  });

  it('removes stale session dirs and preserves the current session dir', () => {
    const current = path.join(root, 'current-session');
    const stale = path.join(root, 'old-session');
    fs.mkdirSync(current);
    fs.mkdirSync(stale);
    // Write a log file into stale and backdate it by 8 days.
    const staleFile = path.join(stale, 'proc-1.log');
    fs.writeFileSync(staleFile, 'x');
    const oldSecs = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(staleFile, oldSecs, oldSecs);
    sweepProcessJobDirs('current-session', Date.now(), undefined, root);
    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
  });

  it('preserves dirs whose newest content is within the max age', () => {
    const recent = path.join(root, 'recent-session');
    fs.mkdirSync(recent);
    fs.writeFileSync(path.join(recent, 'proc-1.log'), 'x');
    // Default maxAgeMs is 7 days; a just-written file is well within that.
    sweepProcessJobDirs('other-session', Date.now(), undefined, root);
    expect(fs.existsSync(recent)).toBe(true);
  });

  it('does not throw when the root does not exist', () => {
    const nonExistent = path.join(root, 'no-such-root');
    expect(() => sweepProcessJobDirs('any-session', Date.now(), undefined, nonExistent)).not.toThrow();
  });
});
