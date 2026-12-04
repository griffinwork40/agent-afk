/**
 * PathGrantManager — the single shared implementation of the path-grant /
 * permission-root API (issues #361/#362).
 *
 * History: this logic previously existed as three near-verbatim copies —
 * `SessionToolDispatcher` (tools/dispatcher.ts), `AnthropicDirectProvider`
 * (providers/anthropic-direct/index.ts, "GrantManager interface") and
 * `OpenAICompatibleProvider` (providers/openai-compatible/index.ts, "parity
 * with AnthropicDirectProvider"). The provider copies were byte-identical in
 * logic; the dispatcher copy diverged in three intentional, per-consumer
 * ways. Those divergences are preserved here as constructor hooks rather
 * than unified, so each consumer's observable behavior is unchanged:
 *
 *   1. Storage & init — providers lazily create shared root arrays on first
 *      use (persisted grants are seeded before the first `query()`), the
 *      dispatcher owns eager arrays from construction. Parameterized via
 *      `getReadRoots`/`getWriteRoots` (may return `undefined` = uninitialized)
 *      plus the optional `ensureInitialized` pre-add hook.
 *   2. Non-revocable anchor — all consumers use Option A (migrating anchor):
 *      `getProtectedRoot` returns the CURRENT `resolveBase`, so after a
 *      `setResolveBase` / `setCwd` call the new worktree root becomes the
 *      protected root. Parameterized via `getProtectedRoot`, which also
 *      supplies the `resolveBase` field of `getGrants()` (read by the
 *      path-approval hook to anchor relative paths).
 *   3. Audit sessionId sourcing — the dispatcher binds a sessionId at
 *      construction (`this.sessionId ?? null`), the providers thread a
 *      per-call `sessionId?` argument (`entry.sessionId ?? null`).
 *      Parameterized via the per-call argument with fallback to the optional
 *      `getDefaultSessionId` hook.
 *
 * `allowAll` in `getGrants()` likewise differs per consumer (dispatcher: live
 * `setAllowAll` boolean — the file-tool half of `/bypass`; providers: derived
 * from the current permission mode — the path-approval-hook half) and is
 * supplied via `getAllowAll`.
 *
 * Each consumer constructs its OWN instance; grant state is never shared
 * across consumers (matching the pre-consolidation copies, which each held
 * independent instance state — no module-scope state existed in any copy).
 *
 * @module agent/tools/grant-manager
 */

import path from 'path';
import { dirname } from 'path';
import { appendFileSync, mkdirSync } from 'fs';
import { getSessionGrantsPath } from '../../paths.js';

/**
 * Minimal interface any grant-aware component depends on. Defined here in the
 * agent/ layer (not in cli/) so that agent/ consumers can import it without
 * crossing a layer boundary (SPINE INV-024); cli/ importers use it from here too.
 *
 * Using a structural interface (not the concrete class) keeps consumers
 * decoupled from PathGrantManager and makes unit-testing easy with plain mock
 * objects.
 */
export interface GrantManager {
  addReadRoot(absPath: string, sessionId?: string): void;
  addWriteRoot(absPath: string, sessionId?: string): void;
  revokeRoot(absPath: string, sessionId?: string): void;
  getGrants(): { resolveBase: string | undefined; readRoots: string[]; writeRoots: string[]; allowAll?: boolean };
}

/** Audit-log actions emitted to `session-grants.jsonl`. */
export type GrantAuditAction = 'grant-read' | 'grant-write' | 'revoke';

/** Snapshot shape returned by {@link PathGrantManager.getGrants}. */
export interface GrantSnapshot {
  resolveBase: string | undefined;
  readRoots: string[];
  writeRoots: string[];
  allowAll: boolean;
}

/**
 * Consumer-supplied hooks that parameterize the per-consumer divergences
 * documented in the module header. All accessors are called fresh on every
 * operation so live consumer state (mode toggles, cwd migration, lazy array
 * init) is always reflected.
 */
export interface PathGrantManagerHooks {
  /**
   * Live read-root array, or `undefined` when not yet initialized (provider
   * lazy-init pattern). Mutated IN PLACE by add/revoke so callers sharing the
   * array by reference (per-query dispatchers) see changes immediately.
   */
  getReadRoots(): string[] | undefined;
  /** Live write-root array — same contract as {@link getReadRoots}. */
  getWriteRoots(): string[] | undefined;
  /**
   * Called before any add operation. Providers use this to lazily create the
   * shared root arrays (`ensureSharedRoots`); the dispatcher omits it (its
   * arrays are eager constructor state).
   */
  ensureInitialized?(): void;
  /**
   * The non-revocable root — used as the equality guard in `revokeRoot()` to
   * prevent callers from revoking the current working directory.
   * All consumers: current `resolveBase` (migrates on `setResolveBase` /
   * `setCwd` so the active worktree root is always protected — Option A).
   * Also supplies the `resolveBase` field of `getGrants()`.
   */
  getProtectedRoot(): string | undefined;
  /** The `allowAll` value reported by `getGrants()` (see module header). */
  getAllowAll(): boolean;
  /**
   * Fallback sessionId for audit entries when no per-call sessionId is given.
   * Dispatcher: the construction-bound sessionId. Providers: omitted (their
   * callers thread sessionId per call).
   */
  getDefaultSessionId?(): string | undefined;
}

/**
 * Shared path-grant state machine. Composed (instance field + delegating
 * methods) into `SessionToolDispatcher`, `AnthropicDirectProvider` and
 * `OpenAICompatibleProvider`, whose public grant surfaces are unchanged.
 */
export class PathGrantManager {
  private readonly hooks: PathGrantManagerHooks;

  constructor(hooks: PathGrantManagerHooks) {
    this.hooks = hooks;
  }

  /**
   * Grant read access to `absPath`. No-op if already present.
   *
   * Invariant: the audit append fires ONLY when `p` is newly added. Re-granting
   * an already-granted path is a state no-op and must not emit a duplicate
   * ledger record — the previous unconditional append let per-tool-call
   * re-grants of the same root balloon `session-grants.jsonl` ~196x (1,143
   * unique grants → 224k rows before this fix).
   */
  addReadRoot(absPath: string, sessionId?: string): void {
    this.hooks.ensureInitialized?.();
    const readRoots = this.hooks.getReadRoots();
    if (!readRoots) return;
    const p = path.resolve(absPath);
    if (!readRoots.includes(p)) {
      readRoots.push(p);
      this.appendAuditLog({ action: 'grant-read', path: p, sessionId });
    }
  }

  /**
   * Grant read + write access to `absPath`. Ensures path is in BOTH lists.
   * Audits `grant-write` only when `p` is newly added to the write roots, so a
   * read→write upgrade still records (new to writeRoots) while a repeat
   * write-grant is silent. See `addReadRoot` for the dedup rationale.
   */
  addWriteRoot(absPath: string, sessionId?: string): void {
    this.hooks.ensureInitialized?.();
    const readRoots = this.hooks.getReadRoots();
    const writeRoots = this.hooks.getWriteRoots();
    if (!readRoots || !writeRoots) return;
    const p = path.resolve(absPath);
    if (!readRoots.includes(p)) {
      readRoots.push(p);
    }
    if (!writeRoots.includes(p)) {
      writeRoots.push(p);
      this.appendAuditLog({ action: 'grant-write', path: p, sessionId });
    }
  }

  /**
   * Remove `absPath` from both root lists. The only production caller is the
   * path-approval hook's "Once"-grant cleanup. The protected root (see
   * {@link PathGrantManagerHooks.getProtectedRoot}) is non-revocable:
   * attempts to revoke it are silently ignored, so a once-approved path that
   * has since become the session cwd (worktree rename / `/cwd` between Pre
   * and Post) is not dropped from the roots. When the read-root array is
   * uninitialized (provider called before any init), this is a silent no-op
   * that emits NO audit record — matching the prior provider copies.
   */
  revokeRoot(absPath: string, sessionId?: string): void {
    const readRoots = this.hooks.getReadRoots();
    if (!readRoots) return;
    const p = path.resolve(absPath);
    const protectedRoot = this.hooks.getProtectedRoot();
    if (protectedRoot !== undefined && p === protectedRoot) return;

    const rIdx = readRoots.indexOf(p);
    const rRemoved = rIdx !== -1;
    if (rRemoved) readRoots.splice(rIdx, 1);

    const writeRoots = this.hooks.getWriteRoots();
    let wRemoved = false;
    if (writeRoots) {
      const wIdx = writeRoots.indexOf(p);
      wRemoved = wIdx !== -1;
      if (wRemoved) writeRoots.splice(wIdx, 1);
    }

    // Only audit when something was actually removed — no-op revokes must not
    // emit spurious audit entries (mirrors the 196x-dedup gate on grant paths).
    if (rRemoved || wRemoved) {
      this.appendAuditLog({ action: 'revoke', path: p, sessionId });
    }
  }

  /**
   * Snapshot of current grant state. Read by the path-approval hook (scope for
   * the containment pre-check) and by file-checkpoint rewind (write policy).
   */
  getGrants(): GrantSnapshot {
    return {
      resolveBase: this.hooks.getProtectedRoot(),
      readRoots: this.hooks.getReadRoots()?.slice() ?? [],
      writeRoots: this.hooks.getWriteRoots()?.slice() ?? [],
      allowAll: this.hooks.getAllowAll(),
    };
  }

  private appendAuditLog(entry: {
    action: GrantAuditAction;
    path: string;
    sessionId?: string;
  }): void {
    try {
      const logPath = getSessionGrantsPath();
      mkdirSync(dirname(logPath), { recursive: true });
      // Contract: emit a stable `{ timestamp, sessionId, action, path }`
      // shape — `sessionId` key is always present, coalesced to `null` when
      // neither a per-call sessionId nor a consumer default is bound. This
      // preserves the schema symmetry the three pre-consolidation emission
      // sites converged on (see dispatcher-audit-log.test.ts). The former
      // `source` field ('slash' | 'tool') went with the removed slash command:
      // every remaining mutation comes from the path-approval flow, and no
      // code reads the log (see agent/log-retention.ts).
      const line = JSON.stringify({
        timestamp: new Date().toISOString(),
        sessionId: entry.sessionId ?? this.hooks.getDefaultSessionId?.() ?? null,
        action: entry.action,
        path: entry.path,
      });
      appendFileSync(logPath, line + '\n');
    } catch {
      // Audit log is best-effort — never fail a grant operation due to log I/O.
    }
  }
}
