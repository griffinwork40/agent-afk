import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspClient, LspClientError } from './client.js';
import { LspServerPool, poolKey, TIMEOUT_EXIT_FALLOUT_MS, MIN_COUNTABLE_TIMEOUT_MS } from './pool.js';
import { CrashLoopGuard } from './crash-loop-guard.js';
import { TYPESCRIPT_SERVER_DEFINITION } from './typescript-default.js';
import { writeFakeLspServer, type FakeServerConfig } from './__test-utils__/fake-lsp-server.js';
import type { ServerSpec } from './server-spec.js';

const pools: LspServerPool[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(pools.splice(0).map((pool) => pool.disposeAll()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function setup(config: FakeServerConfig = { hangRequests: true }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'afk-lsp-timeout-guard-'));
  roots.push(root);
  const script = path.join(root, 'server.cjs');
  writeFakeLspServer(script, config);
  const spec: ServerSpec = {
    definition: TYPESCRIPT_SERVER_DEFINITION, command: process.execPath, args: [script], source: 'override',
  };
  const guards = new Map<string, CrashLoopGuard>();
  let now = 0;
  const guardFor = (key: string) => {
    let guard = guards.get(key);
    if (!guard) guards.set(key, guard = new CrashLoopGuard({ now: () => now }));
    return guard;
  };
  const pool = new LspServerPool({ guardFor });
  pools.push(pool);
  return { root, spec, pool, guardFor, guard: guardFor(poolKey(spec, root)), tick: () => { now += 1_000; } };
}

async function timeout(client: LspClient) {
  const result = client.request('textDocument/definition', {}, { timeoutMs: 100 }).catch((err: unknown) => err);
  await vi.advanceTimersByTimeAsync(100);
  expect(await result).toMatchObject({ kind: 'timeout' });
}

/** Real-timer timeout: a tripping timeout evicts, and dispose needs real jsonrpc I/O. */
async function realTimeout(client: LspClient) {
  vi.useRealTimers();
  await expect(client.request('textDocument/definition', {}, { timeoutMs: 50 }))
    .rejects.toMatchObject({ kind: 'timeout' });
}

describe('pooled request timeout incidents', () => {
  it('three timeouts on one warm client block the next acquisition without another spawn', async () => {
    const { pool, spec, root, guard, tick } = setup();
    const client = await pool.acquire(spec, root);
    vi.useFakeTimers();
    for (let i = 1; i <= 3; i++) {
      tick();
      if (i < 3) await timeout(client); else await realTimeout(client);
      expect(guard.recentCrashes).toBe(i);
      if (i < 3) {
        expect(client.alive).toBe(true);
        expect(await pool.acquire(spec, root)).toBe(client);
      }
    }
    expect(guard.failed).toBe(true);
    expect(pool.size).toBe(0);
    await client.dispose();
    await expect(pool.acquire(spec, root)).rejects.toMatchObject({
      kind: 'disabled', message: 'LSP server disabled: crash-loop guard tripped',
    });
    expect(pool.spawned).toBe(1);
  });

  it('does not count exit after a timeout again; a new client crash still counts', async () => {
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    vi.useFakeTimers();
    await timeout(client);
    client.killSync();
    expect(pool.size).toBe(0);
    expect(guard.recentCrashes).toBe(1);
    vi.useRealTimers();
    await client.dispose();
    const next = await pool.acquire(spec, root);
    next.killSync();
    expect(guard.recentCrashes).toBe(2);
    expect(guard.failed).toBe(false);
    await next.dispose();
  });

  it('counts a later exit after the client recovered from a timeout', async () => {
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    // Leave setImmediate real so the recovery request's JSON-RPC I/O completes.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await timeout(client);
    await expect(client.request('shutdown', null, { timeoutMs: 5_000 })).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(TIMEOUT_EXIT_FALLOUT_MS + 1);
    client.killSync();
    expect(pool.size).toBe(0);
    expect(guard.recentCrashes).toBe(2);
    vi.useRealTimers();
    await client.dispose();
  });

  it('evicts and disposes the hung client when a timeout trips the guard, without another incident', async () => {
    const { pool, spec, root, guard } = setup();
    const record = vi.spyOn(guard, 'recordCrash');
    const client = await pool.acquire(spec, root);
    const disposeSpy = vi.spyOn(client, 'dispose');
    await realTimeout(client);
    await realTimeout(client);
    expect(pool.size).toBe(1);
    await realTimeout(client);
    expect(guard.failed).toBe(true);
    expect(pool.size).toBe(0);
    // The pool must have triggered dispose itself when evicting the client.
    expect(disposeSpy).toHaveBeenCalled();
    // Wait for the client to fully shut down before the test ends.
    await client.dispose();
    expect(client.alive).toBe(false);
    expect(record).toHaveBeenCalledTimes(3);
  });

  it('counts a start whose every acquirer timed out once the client init deadline fires', async () => {
    // A timeout-abandoned start is kept warming (not grace-killed). When the
    // client's own initialize deadline fires the rejection counts as one
    // incident — not one per acquirer.
    const { root, spec, guard } = setup({ silent: true });
    const record = vi.spyOn(guard, 'recordCrash');
    const starts: Array<Promise<unknown>> = [];
    const realStart = LspClient.start.bind(LspClient);
    vi.spyOn(LspClient, 'start').mockImplementation((...args) => {
      // Inject a short client-side initialize deadline (100 ms) so the test
      // does not wait 30 s for the default.
      const [sSpec, sRoot, sOpts] = args as Parameters<typeof LspClient.start>;
      const started = realStart(sSpec, sRoot, { ...sOpts, timeoutMs: 100 });
      starts.push(started.catch(() => undefined));
      return started;
    });
    const pool = new LspServerPool({ guardFor: () => guard, abandonedStartGraceMs: 20 });
    pools.push(pool);
    vi.useFakeTimers();

    // First acquire: acquirer times out at 50 ms; start keeps warming.
    const result1 = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result1).toMatchObject({ kind: 'timeout' });
    expect(guard.recentCrashes).toBe(0);
    expect(pool.size).toBe(1); // still warming

    // Client's own 100 ms deadline fires: one incident, entry evicted.
    await vi.advanceTimersByTimeAsync(50); // total 100 ms from start
    await Promise.all(starts.splice(0));
    expect(guard.recentCrashes).toBe(1);
    expect(pool.size).toBe(0);

    // A 2nd acquire spawns a fresh start; same pattern.
    const result2 = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result2).toMatchObject({ kind: 'timeout' });
    expect(pool.size).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all(starts.splice(0));
    expect(guard.recentCrashes).toBe(2);
    expect(pool.size).toBe(0);

    // 3rd acquire trips the guard.
    const result3 = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result3).toMatchObject({ kind: 'timeout' });
    expect(pool.size).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all(starts.splice(0));
    expect(guard.recentCrashes).toBe(3);
    expect(guard.failed).toBe(true);
    expect(pool.size).toBe(0);

    // 4th acquire is blocked by the tripped guard.
    vi.useRealTimers();
    await expect(pool.acquire(spec, root)).rejects.toMatchObject({
      kind: 'disabled', message: 'LSP server disabled: crash-loop guard tripped',
    });
    expect(pool.spawned).toBe(3); // no 4th spawn
    expect(record).toHaveBeenCalledTimes(3);
  });

  it('three starts abandoned by abort (never timed out) leave the guard clean and allow a fresh start', async () => {
    const { root, spec, guard } = setup({ silent: true });
    const starts: Array<Promise<unknown>> = [];
    const realStart = LspClient.start.bind(LspClient);
    vi.spyOn(LspClient, 'start').mockImplementation((...args) => {
      const started = realStart(...args);
      starts.push(started.catch(() => undefined));
      return started;
    });
    const pool = new LspServerPool({ guardFor: () => guard, abandonedStartGraceMs: 20 });
    pools.push(pool);
    vi.useFakeTimers();
    for (let i = 1; i <= 3; i++) {
      const controller = new AbortController();
      const result = pool.acquire(spec, root, { signal: controller.signal }).catch((err: unknown) => err);
      controller.abort();
      expect(await result).toMatchObject({ kind: 'aborted' });
      expect(guard.recentCrashes).toBe(0);
      expect(pool.size).toBe(1);
      await vi.advanceTimersByTimeAsync(20);
      expect(pool.size).toBe(0);
      expect(guard.recentCrashes).toBe(0);
    }
    expect(guard.failed).toBe(false);
    // Pool should accept a fresh start after three abort-only abandoned starts.
    const fourth = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await fourth).toMatchObject({ kind: 'timeout' });
    expect(pool.spawned).toBe(4);
    // The 4th start is timeout-abandoned: it keeps warming with no grace kill.
    // disposeAll aborts it so Promise.all(starts) can settle.
    vi.useRealTimers();
    await pool.disposeAll();
    await Promise.all(starts);
  });

  it('one start with one timeout acquirer and one aborted acquirer keeps warming and counts on init deadline', async () => {
    // A timed-out acquirer (even mixed with an aborted one) causes the start
    // to keep warming. The entry stays alive until the client's own init
    // deadline fires, which counts as one incident.
    const { root, spec, guard } = setup({ silent: true });
    const starts: Array<Promise<unknown>> = [];
    const realStart = LspClient.start.bind(LspClient);
    vi.spyOn(LspClient, 'start').mockImplementation((...args) => {
      // Short client-side deadline so the test does not wait 30 s.
      const [sSpec, sRoot, sOpts] = args as Parameters<typeof LspClient.start>;
      const started = realStart(sSpec, sRoot, { ...sOpts, timeoutMs: 100 });
      starts.push(started.catch(() => undefined));
      return started;
    });
    const pool = new LspServerPool({ guardFor: () => guard, abandonedStartGraceMs: 20 });
    pools.push(pool);
    vi.useFakeTimers();
    // Acquirer A: times out after 50 ms.
    const resultA = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    // Acquirer B: aborted immediately.
    const controller = new AbortController();
    const resultB = pool.acquire(spec, root, { signal: controller.signal }).catch((err: unknown) => err);
    controller.abort();
    expect(await resultB).toMatchObject({ kind: 'aborted' });
    // Still one waiter (A); no incident yet, start still alive.
    expect(guard.recentCrashes).toBe(0);
    expect(pool.size).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(await resultA).toMatchObject({ kind: 'timeout' });
    // Both acquirers gone; start keeps warming (not grace-killed) because A timed out.
    expect(pool.size).toBe(1);
    expect(guard.recentCrashes).toBe(0);
    // Client's own 100 ms deadline fires: one incident, entry evicted.
    await vi.advanceTimersByTimeAsync(50); // total 100 ms from start
    await Promise.all(starts);
    expect(pool.size).toBe(0);
    expect(guard.recentCrashes).toBe(1);
    expect(pool.spawned).toBe(1);
    vi.useRealTimers();
  });

  it('does not count an abandoned start that a new acquirer picks up within grace', async () => {
    const { root, spec, guard } = setup({ silent: true });
    const pool = new LspServerPool({ guardFor: () => guard, abandonedStartGraceMs: 20 });
    pools.push(pool);
    vi.useFakeTimers();
    const first = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await first).toMatchObject({ kind: 'timeout' });
    const second = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(10);
    expect(pool.size).toBe(1);
    expect(guard.recentCrashes).toBe(0);
    await vi.advanceTimersByTimeAsync(40);
    expect(await second).toMatchObject({ kind: 'timeout' });
    expect(pool.spawned).toBe(1);
    expect(guard.recentCrashes).toBe(0);
  });

  it('counts concurrent timed-out requests once each, not again on exit', async () => {
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    const observer = vi.fn();
    client.onRequestTimeout(observer);
    vi.useFakeTimers();
    const requests = [1, 2].map(() => client.request('textDocument/references', {}, { timeoutMs: 100 })
      .catch((err: unknown) => err));
    await vi.advanceTimersByTimeAsync(100);
    for (const result of await Promise.all(requests)) expect(result).toMatchObject({ kind: 'timeout' });
    expect(observer).toHaveBeenCalledTimes(2);
    expect(guard.recentCrashes).toBe(2);
    client.killSync();
    expect(guard.recentCrashes).toBe(2);
    vi.useRealTimers();
    await client.dispose();
  });

  it('counts process death once for concurrent requests and cancels their deadlines', async () => {
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    const observer = vi.fn();
    client.onRequestTimeout(observer);
    vi.useFakeTimers();
    const requests = [1, 2, 3].map(() => client.request('textDocument/references', {}, { timeoutMs: 100 })
      .catch((err: unknown) => err));
    client.killSync();
    for (const result of await Promise.all(requests)) expect(result).toMatchObject({ kind: 'exited' });
    await vi.advanceTimersByTimeAsync(100);
    expect(observer).not.toHaveBeenCalled();
    expect(guard.recentCrashes).toBe(1);
    vi.useRealTimers();
    await client.dispose();
  });

  it('does not count aborts or the abandoned deadline, including concurrent abort and timeout', async () => {
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    vi.useFakeTimers();
    const controller = new AbortController();
    const aborted = client.request('textDocument/references', {}, { timeoutMs: 100, signal: controller.signal })
      .catch((err: unknown) => err);
    controller.abort();
    expect(await aborted).toMatchObject({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(100);
    expect(guard.recentCrashes).toBe(0);
    expect(await pool.acquire(spec, root)).toBe(client);
    const second = new AbortController();
    const pending = client.request('textDocument/references', {}, { timeoutMs: 100, signal: second.signal })
      .catch((err: unknown) => err);
    second.abort();
    await timeout(client);
    expect(await pending).toMatchObject({ kind: 'aborted' });
    expect(guard.recentCrashes).toBe(1);
  });

  it('keeps incidents isolated by root, language, command and args', async () => {
    const { pool, spec, root, guard, guardFor } = setup();
    const client = await pool.acquire(spec, root);
    vi.useFakeTimers();
    await timeout(client);
    await timeout(client);
    // Third timeout trips the guard: evicts the entry. Use realTimeout so the
    // evicted client is fully disposed before afterEach removes the temp root.
    await realTimeout(client);
    await client.dispose();
    expect(guard.failed).toBe(true);
    const otherRoot = mkdtempSync(path.join(os.tmpdir(), 'afk-lsp-other-root-'));
    roots.push(otherRoot);
    const variants: Array<[ServerSpec, string]> = [
      [spec, otherRoot],
      [{ ...spec, definition: { ...spec.definition, language: 'other' } }, root],
      [{ ...spec, command: `${spec.command}-other` }, root],
      [{ ...spec, args: [...spec.args, 'other'] }, root],
    ];
    for (const [otherSpec, other] of variants) {
      expect(guardFor(poolKey(otherSpec, other)).recentCrashes).toBe(0);
    }
    vi.useRealTimers();
    const otherClient = await pool.acquire(spec, otherRoot);
    expect(otherClient.alive).toBe(true);
  });

  it('counts an initialize timeout once for concurrent acquirers, despite disposal/exit', async () => {
    const { root, spec, guard } = setup({ silent: true });
    const pool = new LspServerPool({
      guardFor: () => guard,
      startClient: (server, cwd) => LspClient.start(server, cwd, { timeoutMs: 50 }),
    });
    pools.push(pool);
    const results = await Promise.all([1, 2, 3].map(() => pool.acquire(spec, root).catch((err: unknown) => err)));
    for (const result of results) expect(result).toMatchObject({ kind: 'timeout' });
    expect(pool.spawned).toBe(1);
    expect(pool.size).toBe(0);
    expect(guard.recentCrashes).toBe(1);
  });

  it.each(['aborted', 'spawn'] as const)('excludes %s start failures with multiple acquirers', async (kind) => {
    const { root, spec, guard } = setup();
    const pool = new LspServerPool({
      guardFor: () => guard,
      startClient: async () => { throw new LspClientError(kind, kind); },
    });
    pools.push(pool);
    const results = await Promise.all([1, 2, 3].map(() => pool.acquire(spec, root).catch((err: unknown) => err)));
    for (const result of results) expect(result).toMatchObject({ kind });
    expect(guard.recentCrashes).toBe(0);
  });

  it('does not turn a response error or successful response into a timeout incident', async () => {
    const { pool, spec, root, guard } = setup({ requestError: true });
    const client = await pool.acquire(spec, root);
    await expect(client.request('textDocument/definition', {}, { timeoutMs: 5_000 }))
      .rejects.toMatchObject({ kind: 'response' });
    await expect(client.request('shutdown', null, { timeoutMs: 5_000 })).resolves.toBeNull();
    expect(guard.recentCrashes).toBe(0);
  });

  it('unrefs the warming process when the last acquirer times out', async () => {
    // Contract: when every acquirer gives up via timeout, the pool fires
    // unrefStart.abort(), which propagates to client.unref() via the listener
    // wired in createEntry's startClient .then() — allowing a one-shot
    // `afk chat` process to exit while the warming server keeps initializing.
    //
    // Uses startClient with a delayed resolution (t=100ms fake time) so the
    // 50ms acquire timeout fires first. When the .then() runs at t=100ms it
    // sees unrefStart.signal.aborted===true and calls client.unref() inline.
    // Avoids vi.spyOn(LspClient.prototype, …) which leaks across test files.
    const { root, spec, guard } = setup({ silent: true });
    const fakeUnref = vi.fn();
    const fakeClient = {
      unref: fakeUnref,
      ref: vi.fn(),
      dispose: vi.fn().mockResolvedValue(undefined),
      alive: true,
      killSync: vi.fn(),
      lastActivityAt: Date.now(),
      pendingRequests: 0,
      onRequestTimeout: vi.fn(),
      onExit: vi.fn(),
      request: vi.fn(),
    } as unknown as LspClient;
    const pool = new LspServerPool({
      guardFor: () => guard,
      abandonedStartGraceMs: 20,
      startClient: () => new Promise<LspClient>((resolve) => {
        // Resolve after 100ms so the 50ms acquire timeout fires first.
        setTimeout(() => resolve(fakeClient), 100);
      }),
    });
    pools.push(pool);
    vi.useFakeTimers();

    // Sole acquirer times out at t=50ms: waitForStart's finally fires
    // unrefStart.abort(). The startClient promise is still pending.
    const result = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toMatchObject({ kind: 'timeout' });
    expect(pool.size).toBe(1); // start still warming, not grace-killed

    // t=100ms: startClient resolves, createEntry's .then() runs, sees
    // unrefStart.signal.aborted===true, calls client.unref() immediately.
    await vi.advanceTimersByTimeAsync(50);
    expect(fakeUnref).toHaveBeenCalled();

    vi.useRealTimers();
  });

  it('re-refs the warming process when a new acquirer joins after unrefStart fired, then unrefs when it leaves', async () => {
    // Contract: acquirer A times out → unrefStart.abort() → client.unref().
    // At next tick acquirer B calls acquire() on the same key while the start
    // is still warming. waitForStart() must call client.ref() so the event
    // loop stays alive while B is waiting. When B's wait ends (either the
    // start resolves or B times out), the ref is released.
    const { root, spec, guard } = setup({ silent: true });
    const fakeRef = vi.fn();
    const fakeUnref = vi.fn();
    let resolveStart!: (c: LspClient) => void;
    const fakeClient = {
      unref: fakeUnref,
      ref: fakeRef,
      dispose: vi.fn().mockResolvedValue(undefined),
      alive: true,
      killSync: vi.fn(),
      lastActivityAt: Date.now(),
      pendingRequests: 0,
      onRequestTimeout: vi.fn(),
      onExit: vi.fn(),
      request: vi.fn(),
    } as unknown as LspClient;
    const pool = new LspServerPool({
      guardFor: () => guard,
      abandonedStartGraceMs: 20,
      startClient: () => new Promise<LspClient>((resolve) => {
        resolveStart = resolve;
      }),
    });
    pools.push(pool);
    vi.useFakeTimers();

    // Acquirer A: times out at t=50ms, triggering unrefStart.abort() → unref().
    const resultA = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await resultA).toMatchObject({ kind: 'timeout' });
    expect(pool.size).toBe(1); // start still warming

    // Acquirer B joins at t=50ms, after unrefStart has already fired.
    // waitForStart() must call ref() on the client once the start resolves.
    const resultB = pool.acquire(spec, root, { timeoutMs: 200 }).catch((err: unknown) => err);

    // Resolve the startClient promise so the .then() in waitForStart fires.
    resolveStart(fakeClient);
    await vi.advanceTimersByTimeAsync(0); // flush microtasks

    expect(fakeRef).toHaveBeenCalled();

    // B should receive the client.
    const clientB = await resultB;
    expect(clientB).toBe(fakeClient);

    // The ref taken for B's wait must be released when B's waitForStart
    // returns: entry.reRefCount drops to 0 and unrefStart already fired, so
    // the finally block calls liveClient.unref() — completing the
    // ref()/unref() pair and letting the event loop drain once B is done.
    expect(fakeUnref).toHaveBeenCalled();

    vi.useRealTimers();
  });

  it('N=3 concurrent waiters joining after unrefStart: exactly one ref/unref pair', async () => {
    // Regression for N≥3 re-ref imbalance: each waiter independently called
    // c.ref() but only the last one called c.unref(), leaving N-1 orphaned
    // refs. The fix uses entry.reRefCount: ref() on first increment (0→1),
    // unref() on last decrement (1→0).
    //
    // Timeline:
    //   t=0:   A acquires; start begins.
    //   t=50:  A times out → unrefStart.abort() → createEntry .then() fires
    //          unref() (via unrefSignal). reRefCount stays 0.
    //   t=50:  B, C, D each call acquire(); all three enter waitForStart after
    //          unrefStart has fired. reRefCount increments: 0→1 (B), 1→2 (C),
    //          2→3 (D). Only one .then() is registered (on first increment).
    //   t=100: start resolves → .then() fires: reRefCount(3)>0 → c.ref() once.
    //   B, C, D each receive the client and exit waitForStart:
    //          reRefCount: 3→2 (B, entry.client set, no unref), 2→1 (C, same),
    //          1→0 (D, last: calls liveClient.unref()).
    //
    // Net: exactly one ref() and one unref() regardless of N.
    const { root, spec, guard } = setup({ silent: true });
    const fakeRef = vi.fn();
    const fakeUnref = vi.fn();
    let resolveStart!: (c: LspClient) => void;
    const fakeClient = {
      unref: fakeUnref,
      ref: fakeRef,
      dispose: vi.fn().mockResolvedValue(undefined),
      alive: true,
      killSync: vi.fn(),
      lastActivityAt: Date.now(),
      pendingRequests: 0,
      onRequestTimeout: vi.fn(),
      onExit: vi.fn(),
      request: vi.fn(),
    } as unknown as LspClient;
    const pool = new LspServerPool({
      guardFor: () => guard,
      abandonedStartGraceMs: 5_000,
      startClient: () => new Promise<LspClient>((resolve) => { resolveStart = resolve; }),
    });
    pools.push(pool);
    vi.useFakeTimers();

    // A: times out at t=50ms, the only acquirer → unrefStart fires.
    const resultA = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await resultA).toMatchObject({ kind: 'timeout' });
    expect(pool.size).toBe(1); // still warming
    // unrefStart has fired; createEntry wires unref() on the client via .then()
    // but starting hasn't resolved yet, so fakeUnref not called yet.

    // B, C, D all join at t=50ms after unrefStart has fired.
    const resultB = pool.acquire(spec, root, { timeoutMs: 500 }).catch((err: unknown) => err);
    const resultC = pool.acquire(spec, root, { timeoutMs: 500 }).catch((err: unknown) => err);
    const resultD = pool.acquire(spec, root, { timeoutMs: 500 }).catch((err: unknown) => err);

    // Resolve start at t=100ms: .then() in createEntry fires unref() (unrefStart
    // already aborted); .then() in waitForStart fires ref() once (reRefCount=3>0).
    resolveStart(fakeClient);
    await vi.advanceTimersByTimeAsync(0); // flush microtasks

    // All three should have received the client.
    expect(await resultB).toBe(fakeClient);
    expect(await resultC).toBe(fakeClient);
    expect(await resultD).toBe(fakeClient);
    await vi.advanceTimersByTimeAsync(0); // flush finally blocks

    // Exactly one ref() was called (on first increment 0→1).
    expect(fakeRef).toHaveBeenCalledTimes(1);
    // Exactly one unref() was called on the client by the waiters (last decrement
    // 1→0). The createEntry unref (from unrefSignal) adds a second call.
    // Total unref calls = 1 (createEntry unrefSignal) + 1 (last-waiter reRefCount) = 2.
    expect(fakeUnref).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
  });

  it('does not orphan a c.ref() when acquirer B times out before starting resolves', async () => {
    // Contract: reRefCount counter prevents orphaned c.ref() in the race where
    // B times out before `starting` resolves.
    //   (A) A times out at t=50ms → unrefStart.abort() fires.
    //   (B) B joins at t=50ms; reRefCount increments 0→1; a single .then() is
    //       registered to call c.ref() on the first increment.
    //   (C) B times out at t=100ms → finally decrements reRefCount 1→0.
    //       The .then() guard (`reRefCount > 0`) is now false.
    //   (D) starting resolves at t=150ms → .then() fires but reRefCount===0,
    //       so c.ref() is NOT called — no orphaned ref, event loop can drain.
    //
    // Without the counter, step D would call c.ref() unconditionally,
    // leaving a ref with no matching unref and keeping a one-shot process alive.
    const { root, spec, guard } = setup({ silent: true });
    const fakeRef = vi.fn();
    const fakeUnref = vi.fn();
    let resolveStart!: (c: LspClient) => void;
    const fakeClient = {
      unref: fakeUnref,
      ref: fakeRef,
      dispose: vi.fn().mockResolvedValue(undefined),
      alive: true,
      killSync: vi.fn(),
      lastActivityAt: Date.now(),
      pendingRequests: 0,
      onRequestTimeout: vi.fn(),
      onExit: vi.fn(),
      request: vi.fn(),
    } as unknown as LspClient;
    const pool = new LspServerPool({
      guardFor: () => guard,
      abandonedStartGraceMs: 5_000, // keep entry alive long enough
      startClient: () => new Promise<LspClient>((resolve) => {
        resolveStart = resolve;
      }),
    });
    pools.push(pool);
    vi.useFakeTimers();

    // A: times out at t=50ms → unrefStart fires.
    const resultA = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await resultA).toMatchObject({ kind: 'timeout' });
    expect(pool.size).toBe(1); // still warming

    // B: joins after unrefStart has fired, but times out at t=100ms (before
    // startClient resolves at t=150ms).
    const resultB = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    expect(await resultB).toMatchObject({ kind: 'timeout' });
    // B timed out without ever calling ref() (starting hadn't resolved yet).
    expect(fakeRef).not.toHaveBeenCalled();

    // startClient resolves at t=150ms. The .then() fires AFTER B's finally,
    // which set reRefNeeded=false. ref() must NOT be called (no orphan).
    resolveStart(fakeClient);
    await vi.advanceTimersByTimeAsync(0); // flush microtasks
    expect(fakeRef).not.toHaveBeenCalled();

    // The unref wired in createEntry's .then() (for unrefStart) DOES fire,
    // because unrefStart.signal was already aborted when fakeClient resolved.
    expect(fakeUnref).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
  });

  it('a server whose start outlives three short-budget acquires is still usable by a later longer-budget acquire', async () => {
    // Regression: a healthy server with a ~3s cold start must not be disabled
    // by three diagnostics calls (short timeoutMs) before it has warmed up.
    //
    // Setup: shared root/key, guard with injectable clock.
    const { root, spec, guard } = setup({ silent: true });
    // A second fixture server that responds normally (for the 4th start).
    const { spec: realSpec } = setup();  // uses hangRequests:true default, but responds to initialize

    // startClient: starts 1-3 hang (never-settling promise that rejects when
    // aborted externally); start 4 uses the real responding server script.
    let startCount = 0;
    const hangAborts: AbortController[] = [];
    const pool = new LspServerPool({
      guardFor: () => guard,
      abandonedStartGraceMs: 20,
      startClient: (_serverSpec, cwd) => {
        startCount++;
        if (startCount <= 3) {
          const ac = new AbortController();
          hangAborts.push(ac);
          return new Promise<LspClient>((_, reject) => {
            if (ac.signal.aborted) { reject(new LspClientError('aborted', 'Aborted')); return; }
            ac.signal.addEventListener('abort', () =>
              reject(new LspClientError('aborted', 'Aborted')), { once: true });
          });
        }
        // 4th: use the real responding server (realSpec has the responding script).
        return LspClient.start(realSpec, cwd);
      },
    });
    pools.push(pool);

    vi.useFakeTimers();
    // Three acquires, each with a short budget, each abandoned by deadline.
    for (let i = 1; i <= 3; i++) {
      const result = pool.acquire(spec, root, { timeoutMs: 50 }).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(50);
      expect(await result).toMatchObject({ kind: 'timeout' });
      expect(guard.recentCrashes).toBe(0);
      // Timeout-abandoned: start keeps warming (no grace kill), pool stays alive.
      expect(pool.size).toBe(1);
      // Manually settle the hanging mock start (rejected as 'aborted', not counted).
      hangAborts[i - 1]!.abort();
      // Yield so the rejection propagates through the entry's promise chain.
      await vi.advanceTimersByTimeAsync(0);
      expect(pool.size).toBe(0);
      expect(guard.recentCrashes).toBe(0);
    }
    expect(guard.failed).toBe(false);

    // Switch to real timers for the 4th acquire against the real responding server.
    vi.useRealTimers();
    const client = await pool.acquire(spec, root, { timeoutMs: 5_000 });
    expect(client.alive).toBe(true);
    expect(guard.failed).toBe(false);
    expect(guard.recentCrashes).toBe(0);
    expect(pool.spawned).toBe(4);

    // Clean up: dispose live client before afterEach removes the root dir.
    await client.dispose();
  });

  it('timeoutMs=0 is below MIN_COUNTABLE_TIMEOUT_MS and is not counted (#5132 item 1)', async () => {
    // A request sent with timeoutMs=0 fires immediately (before the server can
    // respond), so it must not be recorded as a server crash.
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    vi.useFakeTimers();
    // Fire three timeoutMs=0 requests; none should count.
    for (let i = 0; i < 3; i++) {
      const result = client.request('textDocument/definition', {}, { timeoutMs: 0 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(await result).toMatchObject({ kind: 'timeout' });
    }
    expect(guard.recentCrashes).toBe(0);
    expect(guard.failed).toBe(false);
    vi.useRealTimers();
    await client.dispose();
  });

  it('timeout below MIN_COUNTABLE_TIMEOUT_MS threshold (49 ms) is not counted (#5132 item 1b)', async () => {
    // budgetMs < MIN_COUNTABLE_TIMEOUT_MS must be skipped by the guard.
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    vi.useFakeTimers();
    const result = client.request('textDocument/definition', {}, { timeoutMs: MIN_COUNTABLE_TIMEOUT_MS - 1 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(MIN_COUNTABLE_TIMEOUT_MS - 1);
    expect(await result).toMatchObject({ kind: 'timeout' });
    expect(guard.recentCrashes).toBe(0);
    expect(guard.failed).toBe(false);
    vi.useRealTimers();
    await client.dispose();
  });

  it('timeout at MIN_COUNTABLE_TIMEOUT_MS threshold (50 ms) is counted (#5132 item 1c)', async () => {
    // budgetMs === MIN_COUNTABLE_TIMEOUT_MS must be recorded as a crash-loop incident.
    const { pool, spec, root, guard } = setup();
    const client = await pool.acquire(spec, root);
    vi.useFakeTimers();
    const result = client.request('textDocument/definition', {}, { timeoutMs: MIN_COUNTABLE_TIMEOUT_MS }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(MIN_COUNTABLE_TIMEOUT_MS);
    expect(await result).toMatchObject({ kind: 'timeout' });
    expect(guard.recentCrashes).toBe(1);
    vi.useRealTimers();
    await client.dispose();
  });

  it('a genuine start failure counts even when the grace timer evicts the entry first (#5132 item 4)', async () => {
    // If a start fails genuinely (exited kind) and the grace timer fires before
    // the rejection propagates, the entry is evicted before the handler's
    // entries-map check. The fix records the crash before the map check.
    const { root, spec, guard } = setup({ silent: true });
    // Let one acquirer timeout (triggering grace), then resolve the start as a
    // genuine failure (exited) after the grace window elapses.
    let resolveStart!: (err: LspClientError) => void;
    const startPromise = new Promise<LspClient>((_, reject) => { resolveStart = reject; });
    const pool = new LspServerPool({
      guardFor: () => guard,
      abandonedStartGraceMs: 20,
      startClient: () => startPromise,
    });
    pools.push(pool);
    vi.useFakeTimers();
    // Acquirer times out → last waiter gone → grace timer set.
    const result = pool.acquire(spec, root, { timeoutMs: 50 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toMatchObject({ kind: 'timeout' });
    expect(pool.size).toBe(1);
    // Fire grace timer: entry is evicted.
    await vi.advanceTimersByTimeAsync(20);
    expect(pool.size).toBe(0);
    // Now the start resolves as a genuine failure (after eviction).
    resolveStart(new LspClientError('exited', 'LSP server exited before responding'));
    // Allow microtasks to settle.
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    // Despite the entry being gone, the genuine failure must have been counted.
    expect(guard.recentCrashes).toBe(1);
  });
});
