/**
 * `LspServerPool` (#4272 stage 3): one warm language server per
 * (workspace root, language, command) for the process lifetime, with idle
 * shutdown, crash eviction, and exit cleanup.
 *
 * Invariants:
 *   - Concurrent `acquire`s for the same key share ONE in-flight start.
 *   - A dead client (crash, exit, failed start) is evicted immediately; the
 *     next `acquire` spawns a fresh one. A dead handle is never returned.
 *   - A start abandoned only by cancellation (abort) is grace-killed so it
 *     cannot linger forever. A start whose last acquirer timed out instead
 *     keeps warming under the client's own initialize deadline: a healthy slow
 *     server then becomes available to the next caller, and a genuinely hung
 *     one is counted once per 30 s and trips the guard after three.
 *   - Idle timers are `.unref()`ed and every live server is disposed on
 *     graceful cleanup via `registerCleanup`; client-process guards hard exit.
 *   - Every `evict()` call records the resulting dispose promise in
 *     `evictedDisposals`; `disposeAll()` awaits that set (and `killAll()` drains
 *     it) so callers can remove the cwd immediately after cleanup returns.
 *   - A guard-tripping timeout (`onRequestTimeout`) evicts the client
 *     unconditionally, even when `pendingRequests > 0`. Those in-flight
 *     requests will reject with `'exited'`. This is intentional: the guard
 *     trip means the server is considered hung/broken.
 *
 * Key deviation from the #4272 contract wording: the key also includes the
 * spec's command + args, so two different binaries for the same language and
 * root (e.g. an injected test/override server) never share a process.
 *
 * @module agent/lsp/pool
 */

import { realpathSync } from 'node:fs';
import { env } from '../../config/env.js';
import { registerCleanup } from '../../utils/cleanupRegistry.js';
import { debugLog } from '../../utils/debug.js';
import { LspClient, LspClientError } from './client.js';
import { CrashLoopGuard, getOrCreateGuard } from './crash-loop-guard.js';
import type { ServerSpec } from './server-spec.js';

/**
 * How long a start abandoned by every acquirer (timeout/abort) may keep
 * initializing in the background before it is killed. Lets a cold server
 * that misses one short diagnostics budget finish warming for the next call,
 * without leaving a never-initializing process behind.
 */
export const ABANDONED_START_GRACE_MS = 1_000;

/**
 * A client exit within this long of its latest request timeout is treated as
 * fallout of that already-counted timeout, not a new crash-loop incident. A
 * later exit (the timeout does not kill the client) is counted.
 */
export const TIMEOUT_EXIT_FALLOUT_MS = 5_000;

/**
 * A request whose budget was below this threshold is not counted as a
 * crash-loop incident when it times out immediately.  If `remainingMs()`
 * floors at 0 and the request deadline fires before the server ever gets CPU
 * time, blaming the server is incorrect — the caller had no budget left.
 *
 * **Why 50 ms, not `=== 0`?**
 * Callers such as `query.ts` compute `remainingMs = () => Math.max(0, deadline - Date.now())`
 * and pass that value as `timeoutMs` at call-site construction time.  By the
 * time the request actually reaches the event loop the value may already be 0
 * (or was 1–2 ms and expired during scheduling), so checking `=== 0` only
 * would still count spurious incidents for near-zero budgets.  The 50 ms
 * headroom absorbs event-loop scheduling jitter and ensures that only requests
 * with a realistic chance of succeeding are eligible to trip the guard.
 *
 * **Tradeoff:** a legitimately misbehaving server called with a budget of
 * 1–49 ms will *not* count toward the crash guard.  That is an acceptable
 * false-negative: at those budgets the server never had a fair chance anyway.
 * Raise or lower the constant to tune sensitivity; `=== 0` is the tightest
 * possible predicate if callers enforce a stricter floor upstream.
 */
export const MIN_COUNTABLE_TIMEOUT_MS = 50;

/** Default idle shutdown: 5 minutes without a request. */
export const DEFAULT_LSP_IDLE_SHUTDOWN_MS = 300_000;

/** Idle-shutdown window from `AFK_LSP_IDLE_SHUTDOWN_MS` (default 300000). */
export function getIdleShutdownMs(): number {
  const raw = env.AFK_LSP_IDLE_SHUTDOWN_MS;
  if (!raw) return DEFAULT_LSP_IDLE_SHUTDOWN_MS;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LSP_IDLE_SHUTDOWN_MS;
}

export interface AcquireOptions {
  readonly signal?: AbortSignal;
  /** Caller's deadline for getting a ready client (cold start included). */
  readonly timeoutMs?: number;
}

export interface LspServerPoolOptions {
  /** Override the idle window (tests). Default: `getIdleShutdownMs()` at schedule time. */
  readonly idleShutdownMs?: number;
  /** Override `ABANDONED_START_GRACE_MS` (tests). */
  readonly abandonedStartGraceMs?: number;
  /**
   * Override the multiplier applied to the last acquirer's `timeoutMs` to
   * compute how long a timeout-abandoned start may keep warming before it is
   * killed. Default: 2 (i.e. `2 × callerBudget`, minimum `ABANDONED_START_GRACE_MS`).
   * Tests that use a custom `startClient` with its own short `timeoutMs` can
   * set this to 0 to suppress the cap entirely and rely on the client's own
   * deadline instead.
   */
  readonly warmingKillMultiplier?: number;
  /** Override client construction (tests). */
  readonly startClient?: (spec: ServerSpec, root: string) => Promise<LspClient>;
  /**
   * Override crash-loop guard construction (tests). Called with the pool key
   * whenever a new guard is needed. Default: `getOrCreateGuard(key)`.
   */
  readonly guardFor?: (key: string) => CrashLoopGuard;
}

interface Entry {
  readonly key: string;
  client: LspClient | null;
  /**
   * Set as soon as the in-flight start promise resolves, before the validity
   * check that decides whether to promote to `client`. Lets `killAll()` call
   * `killSync()` on a still-warming entry whose `client` is not yet set.
   * Cleared when the entry is evicted.
   */
  warmingClient: LspClient | null;
  starting: Promise<LspClient> | null;
  /** Acquirers currently waiting on `starting`. */
  waiters: number;
  /**
   * Latches to `true` the first time a waiter gives up via timeout (not abort).
   * A latch — not a count — because the `isLast` logic only needs to know
   * *whether* any timeout ever fired, not how many.
   */
  hadTimeoutWaiter: boolean;
  abortStart: AbortController;
  /**
   * Fired when the last timeout-abandoned acquirer gives up: unrefs the
   * in-flight process without aborting it, so a one-shot `afk chat` process
   * can exit while the server keeps warming.
   */
  unrefStart: AbortController;
  /**
   * Number of active waiters that have called `c.ref()` to keep the warming
   * process referenced. `c.ref()` is called on the first increment (0→1) and
   * `c.unref()` on the last decrement (1→0). This ensures exactly one
   * ref/unref pair regardless of how many waiters join after `unrefStart` has
   * fired — fixing the N≥3 imbalance where each waiter independently called
   * `c.ref()` but only the last one called `c.unref()`.
   */
  reRefCount: number;
  /**
   * Set to `true` the moment `c.ref()` is actually called by the shared re-ref
   * `.then()` callback. Guards the matching `c.unref()`: if all waiters left
   * before `starting` resolved (so `reRefCount` dropped to 0 before ref was
   * ever called), neither ref nor unref should fire.
   */
  reRefWasCalled: boolean;
  lastAcquiredAt: number;
  idleTimer: NodeJS.Timeout | null;
  abandonTimer: NodeJS.Timeout | null;
}

function realpathOr(p: string): string {
  try { return realpathSync.native(p); } catch { return p; }
}

/** Pool key: realpath(root) + language + command line. */
export function poolKey(spec: ServerSpec, root: string): string {
  return JSON.stringify([realpathOr(root), spec.definition.language, spec.command, spec.args]);
}

export class LspServerPool {
  private readonly entries = new Map<string, Entry>();
  private readonly evictedDisposals = new Set<Promise<void>>();
  private spawnCount = 0;

  constructor(private readonly opts: LspServerPoolOptions = {}) {}

  /** Number of clients this pool has started (tests / diagnostics). */
  get spawned(): number {
    return this.spawnCount;
  }

  /** Number of live or starting entries. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Return a ready client for (`spec`, `root`), starting one if needed.
   * Rejects with `LspClientError` on spawn failure, crash during start,
   * timeout, or abort. Never returns a dead client.
   *
   * Rejects with `LspClientError` kind `'disabled'` when the crash-loop guard
   * has tripped for this server (3 crashes within 120 s): the caller should
   * degrade rather than retry. The guard auto-expires after a cooldown (~5 min).
   */
  async acquire(spec: ServerSpec, root: string, opts: AcquireOptions = {}): Promise<LspClient> {
    if (opts.signal?.aborted) throw new LspClientError('aborted', 'Aborted');
    const key = poolKey(spec, root);
    // Check crash-loop guard before attempting any spawn.
    const guard = (this.opts.guardFor ?? getOrCreateGuard)(key);
    if (guard.failed) {
      throw new LspClientError('disabled', 'LSP server disabled: crash-loop guard tripped');
    }
    let entry = this.entries.get(key);
    if (entry?.client && !entry.client.alive) {
      this.evict(entry);
      entry = undefined;
    }
    if (entry?.client) {
      entry.lastAcquiredAt = Date.now();
      return entry.client;
    }
    if (!entry) entry = this.createEntry(key, spec, realpathOr(root), guard);
    return this.waitForStart(entry, opts);
  }

  private createEntry(key: string, spec: ServerSpec, root: string, guard: CrashLoopGuard): Entry {
    const entry: Entry = {
      key, client: null, warmingClient: null, starting: null, waiters: 0, hadTimeoutWaiter: false,
      abortStart: new AbortController(), unrefStart: new AbortController(), reRefCount: 0, reRefWasCalled: false,
      idleTimer: null, abandonTimer: null,
      lastAcquiredAt: Date.now(),
    };
    this.entries.set(key, entry);
    this.spawnCount++;
    const start = this.opts.startClient
      ? this.opts.startClient(spec, root).then((client) => {
          // startClient bypasses LspClient.start's unrefSignal wiring; apply
          // it here so custom starts are unreffed when the last timeout-waiter
          // leaves, matching the behaviour of the default path.
          if (entry.unrefStart.signal.aborted) {
            client.unref();
          } else {
            entry.unrefStart.signal.addEventListener('abort', () => client.unref(), { once: true });
          }
          return client;
        })
      : LspClient.start(spec, root, { signal: entry.abortStart.signal, unrefSignal: entry.unrefStart.signal });
    entry.starting = start.then(
      (client) => {
        entry.starting = null;
        // Record the resolved client so killAll() can killSync() it even
        // while it is still being validated (entry.client not yet set).
        entry.warmingClient = client;
        if (this.entries.get(key) !== entry || entry.abortStart.signal.aborted || !client.alive) {
          entry.warmingClient = null;
          void client.dispose();
          throw new LspClientError('exited', 'LSP server exited before responding');
        }
        entry.warmingClient = null;
        entry.client = client;
        entry.lastAcquiredAt = Date.now();
        // Each timed-out request counts; an exit shortly after one is its
        // fallout, not a new incident. A tripping timeout evicts the hung
        // client (evict-first, so its exit is not counted again).
        let lastTimeoutAt: number | null = null;
        const unsubTimeout = client.onRequestTimeout((budgetMs) => {
          if (this.entries.get(key) !== entry) return;
          // Do not count a timeout that fired because the caller had too little
          // budget (below MIN_COUNTABLE_TIMEOUT_MS = 50 ms): the server was
          // never given a realistic chance to answer.  See the constant's JSDoc
          // for the rationale behind 50 ms vs a strict zero check.
          if (budgetMs !== undefined && budgetMs < MIN_COUNTABLE_TIMEOUT_MS) return;
          lastTimeoutAt = Date.now();
          if (guard.recordCrash()) {
            debugLog('[lsp] crash-loop guard tripped (request timeout)', { key });
            this.evict(entry);
          }
        });
        client.onExit(() => {
          // unsubTimeout() is a no-op here: markDead() already cleared
          // timeoutListeners before firing exitListeners, so the set is empty.
          // Called anyway for defensive symmetry with the onRequestTimeout path
          // (which evicts without an exit event and needs the unsub to fire).
          unsubTimeout();
          if (this.entries.get(key) === entry) {
            const fallout = lastTimeoutAt !== null && Date.now() - lastTimeoutAt <= TIMEOUT_EXIT_FALLOUT_MS;
            if (!fallout && guard.recordCrash()) {
              debugLog('[lsp] crash-loop guard tripped (server exit)', { key });
            }
            this.evict(entry);
          }
        });
        this.scheduleIdle(entry);
        return client;
      },
      (err: unknown) => {
        // A failed shared start counts once here, never per acquirer.
        // RULE: only genuine start failures count — process crash/exit during
        // start, or the client's own initialize deadline. A start abandoned by
        // callers (grace-killed) is an aborted error and is excluded below.
        // Cancellation and missing binaries excluded.
        //
        // Record BEFORE the entry-map check: if the grace timer fired first and
        // evicted the entry, the check below would be false and a genuine start
        // failure would go unrecorded (issue #5132 item 4).
        const lspErr = err instanceof LspClientError ? err : null;
        const isGenuineFailure = !lspErr || (lspErr.kind !== 'spawn' && lspErr.kind !== 'aborted');
        if (isGenuineFailure && guard.recordCrash()) {
          debugLog('[lsp] crash-loop guard tripped (failed start)', { key });
        }
        if (this.entries.get(key) === entry) this.evict(entry);
        throw err instanceof LspClientError ? err : new LspClientError('spawn', 'Failed to spawn LSP server');
      },
    );
    entry.starting.catch(() => { /* observed by waiters */ });
    return entry;
  }

  private async waitForStart(entry: Entry, opts: AcquireOptions): Promise<LspClient> {
    const starting = entry.starting;
    if (!starting) throw new LspClientError('exited', 'LSP server exited before responding');
    entry.waiters++;
    if (entry.abandonTimer) clearTimeout(entry.abandonTimer);
    entry.abandonTimer = null;
    // Re-ref: if a previous timeout-waiter already fired unrefStart, the
    // warming process is currently unreferenced. Re-ref it for the duration
    // of this wait so a one-shot process cannot drain the event loop while
    // we are still waiting for the server to finish initializing.
    //
    // We use a single entry-level `reRefCount` counter rather than per-waiter
    // flags. The first waiter to join (0→1) calls c.ref(); the last to leave
    // (1→0) calls c.unref(). With N≥3 concurrent waiters this ensures exactly
    // one ref/unref pair regardless of how many waiters are in flight.
    let didReRef = false;
    if (entry.unrefStart.signal.aborted && entry.starting !== null) {
      entry.reRefCount++;
      didReRef = true;
      if (entry.reRefCount === 1) {
        // First waiter to join after unrefStart fired: re-ref once the client
        // is known. If starting has already resolved, the .then() fires as a
        // microtask; if not, it fires when it eventually resolves.
        void starting.then((c) => { if (entry.reRefCount > 0) { entry.reRefWasCalled = true; c.ref(); } }).catch(() => {});
      }
    }
    const cleanups: Array<() => void> = [];
    const guard = new Promise<never>((_, reject) => {
      if (opts.timeoutMs !== undefined) {
        const t = setTimeout(() => reject(new LspClientError('timeout', 'LSP server start timed out')), opts.timeoutMs);
        t.unref();
        cleanups.push(() => clearTimeout(t));
      }
      if (opts.signal) {
        const onAbort = () => reject(new LspClientError('aborted', 'Aborted'));
        opts.signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => opts.signal?.removeEventListener('abort', onAbort));
      }
    });
    let gaveUpByTimeout = false;
    let gaveUpByAbort = false;
    try {
      return await Promise.race([starting, guard]);
    } catch (err) {
      if (err instanceof LspClientError) {
        if (err.kind === 'timeout') gaveUpByTimeout = true;
        else if (err.kind === 'aborted') gaveUpByAbort = true;
      }
      throw err;
    } finally {
      for (const c of cleanups) c();
      if (gaveUpByTimeout) entry.hadTimeoutWaiter = true;
      entry.waiters--;
      const isLast = (gaveUpByTimeout || gaveUpByAbort) && entry.waiters === 0
        && entry.starting !== null && this.entries.get(entry.key) === entry;
      if (isLast && entry.hadTimeoutWaiter) {
        // At least one acquirer timed out: let the start keep warming under
        // the client's own initialize deadline. Count a real initialize
        // timeout or crash when it lands; a healthy slow server becomes
        // available to the next caller. Unref the process so it won't hold
        // a finished one-shot `afk chat` process open.
        entry.unrefStart.abort();
        // Bound the warming window to the caller's intent: kill after
        // `warmingKillMultiplier × callerBudget` (default 2×), floored at
        // ABANDONED_START_GRACE_MS. Without this cap a 300 ms diagnostics
        // budget would let the process warm for up to 30 s (DEFAULT_INIT_TIMEOUT_MS).
        // Set multiplier to 0 to suppress the cap (e.g. when startClient
        // supplies its own short deadline).
        // When a custom startClient is provided it supplies its own deadline
        // (e.g. a test-controlled promise or a mock with a short timeoutMs).
        // Default to 0 (suppress the 2× cap) so the custom client's own
        // deadline drives eviction rather than a caller-budget-derived timer.
        // With multiplier=0 we fall through to the grace-kill timer below so
        // the entry is not left alive indefinitely.
        const multiplier = this.opts.warmingKillMultiplier ?? (this.opts.startClient ? 0 : 2);
        if (multiplier > 0 && opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
          const warmMs = Math.max(
            this.opts.abandonedStartGraceMs ?? ABANDONED_START_GRACE_MS,
            multiplier * opts.timeoutMs,
          );
          this.scheduleAbandonKill(entry, warmMs);
        } else {
          // multiplier=0: no caller-budget cap; fall back to grace-kill so the
          // entry is not left alive indefinitely (custom startClient case).
          this.scheduleAbandonKill(entry, this.opts.abandonedStartGraceMs ?? ABANDONED_START_GRACE_MS);
        }
      } else if (isLast) {
        // Every acquirer aborted (no timeout): short grace then kill.
        // Grace-killed starts are never incidents: callers' patience says
        // nothing about server health.
        this.scheduleAbandonKill(entry, this.opts.abandonedStartGraceMs ?? ABANDONED_START_GRACE_MS);
      }
      // Release this waiter's share of the re-ref count. The last decrement
      // (reRefCount reaches 0) calls c.unref() so the event loop can drain
      // once no acquirer is waiting. We call unref() on the already-resolved
      // client if available, or schedule it for when starting resolves.
      if (didReRef) {
        entry.reRefCount--;
        if (entry.reRefCount === 0 && entry.unrefStart.signal.aborted) {
          // No more waiters holding a re-ref. Unref the client: use the
          // already-resolved entry.client if available, otherwise schedule
          // via starting so we unref the moment it resolves.
          const liveClient = entry.client;
          if (liveClient !== null) {
            // c.ref() was necessarily called before entry.client was set
            // (the .then() fires before scheduleIdle which runs in the same
            // microtask chain), so no reRefWasCalled guard needed here.
            liveClient.unref();
          } else {
            // starting hasn't resolved yet. Unref only if ref() was actually
            // called — if reRefCount dropped to 0 before starting resolved,
            // the ref .then() saw reRefCount===0 and skipped c.ref(), so
            // there is nothing to unref.
            void starting.then((c) => {
              if (entry.reRefWasCalled && entry.reRefCount === 0 && entry.unrefStart.signal.aborted) c.unref();
            }).catch(() => {});
          }
        }
      }
    }
  }

  /**
   * Schedule a grace-kill of `entry`'s in-flight start after `delayMs` ms.
   * Fires only when the entry is still the active one, still starting, and
   * has no waiting acquirers — i.e. it was abandoned by all callers.
   */
  private scheduleAbandonKill(entry: Entry, delayMs: number): void {
    entry.abandonTimer = setTimeout(() => {
      entry.abandonTimer = null;
      if (entry.starting && entry.waiters === 0 && this.entries.get(entry.key) === entry) {
        entry.abortStart.abort();
        this.evict(entry);
      }
    }, delayMs);
    entry.abandonTimer.unref();
  }

  private scheduleIdle(entry: Entry, delayMs?: number): void {
    const idleMs = this.opts.idleShutdownMs ?? getIdleShutdownMs();
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      const client = entry.client;
      if (!client || this.entries.get(entry.key) !== entry) return;
      const idleFor = Date.now() - Math.max(client.lastActivityAt, entry.lastAcquiredAt);
      if (client.pendingRequests > 0 || idleFor < idleMs) {
        this.scheduleIdle(entry, client.pendingRequests > 0 ? idleMs : idleMs - idleFor);
        return;
      }
      this.evict(entry);
    }, delayMs ?? idleMs);
    entry.idleTimer.unref();
  }

  private evict(entry: Entry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (entry.abandonTimer) clearTimeout(entry.abandonTimer);
    entry.idleTimer = null;
    entry.abandonTimer = null;
    // Clean up the unref listener in case evict fires before unrefStart was
    // triggered (e.g. disposeAll aborts the start directly).
    entry.unrefStart.abort();
    entry.warmingClient = null;
    const client = entry.client;
    entry.client = null;
    if (client) {
      const p = client.dispose();
      this.evictedDisposals.add(p);
      void p.finally(() => this.evictedDisposals.delete(p));
    }
  }

  /**
   * Synchronous best-effort kill of every pooled client. Safe to call from a
   * `process.on('exit')` handler. Complements `disposeAll()` (which is async
   * and only reachable from interactive exit paths) by covering daemon,
   * one-shot, and Telegram process exits (#4309 item 2).
   *
   * Also drains `evictedDisposals`: those clients were evicted (idle shutdown
   * or crash) and their disposal is already in flight — we drop the pending
   * promises here since there is no async path to await them on hard exit.
   */
  killAll(): void {
    for (const entry of this.entries.values()) {
      entry.abortStart.abort();
      entry.unrefStart.abort();
      // Kill the fully-ready client if present; otherwise kill a client that
      // resolved but is still being validated (warmingClient). An entry whose
      // start has not yet resolved at all is covered by the abortStart signal
      // above — the process is killed when that signal fires inside LspClient.
      const client = entry.client ?? entry.warmingClient;
      if (client) client.killSync();
    }
    this.entries.clear();
    this.evictedDisposals.clear();
  }

  /** Dispose every server (tests, process exit). */
  async disposeAll(): Promise<void> {
    const all = [...this.entries.values()];
    const clients = all.map((e) => e.client).filter((c): c is LspClient => c !== null);
    // A still-starting entry disposes its own client (and awaits its exit)
    // once the abort lands; wait for that too so callers can rm the cwd.
    // Note: `warmingClient` does not need an explicit check here.
    // `warmingClient` is only non-null inside the synchronous callback that
    // assigns it, so by the time any async path reaches this point it is
    // already null. `evict()` nulls `warmingClient` without disposing it
    // (the warming client has already resolved); the pool's `start.then`
    // callback disposes any client that resolves after the abort signal fired.
    // `killAll()` defensively checks `warmingClient` explicitly because it
    // cannot await — `disposeAll()` can rely on the abort+evict chain instead.
    const starting = all.map((e) => e.starting).filter((p): p is Promise<LspClient> => p !== null);
    // Snapshot evicted disposals before evict() adds more. The `.finally()`
    // microtask on each promise removes settled entries from the live set, so
    // spreading `this.evictedDisposals` after the evict loop would miss any
    // promise that settled in the microtask gap. The snapshot here ensures
    // every in-flight disposal is awaited regardless of when it settles.
    const evicted = [...this.evictedDisposals];
    for (const e of all) {
      e.abortStart.abort();
      this.evict(e);
    }
    await Promise.all([
      ...clients.map((c) => c.dispose()),
      ...starting.map((p) => p.then((c) => c.dispose(), () => undefined)),
      // Also await any clients that were evicted before disposeAll() ran —
      // their disposal is still in flight and may be holding the cwd open.
      ...evicted,
      // And pick up anything evict() just added for the entries we drained.
      ...this.evictedDisposals,
    ]);
  }
}

let pool: LspServerPool | null = null;

/** Process-wide pool singleton; registers graceful cleanup on first use. */
export function getLspPool(): LspServerPool {
  if (!pool) {
    const created = new LspServerPool();
    pool = created;
    // Graceful draining is async. The spawn-time guardian in client-process
    // independently covers ready, starting, and disposing servers on hard exit
    // (direct-root fallback on win32; no blocking taskkill per pooled server).
    registerCleanup(() => created.disposeAll());
  }
  return pool;
}
