/**
 * Per-session workspace store — SQLite-backed, ephemeral shared scratchpad.
 *
 * Lets sibling sub-agents publish structured findings (findings, evidence,
 * hypotheses, decisions, artifacts, status) to a shared SQLite store for the
 * duration of a session. Default path is `:memory:` — no persistence across
 * sessions.
 *
 * WAL mode + busy_timeout mirror the cross-session memory-store pattern for
 * safe concurrent access when multiple agents share one file-backed instance.
 *
 * @module agent/workspace/workspace-store
 */

import { openDatabase } from '../storage/open-database.js';
import type BetterSqlite3 from 'better-sqlite3';
import type { WorkspaceSubscription } from './workspace-subscription.js';
import { notifySubscribers } from './workspace-subscription.js';
import { configureSqliteConnection } from '../storage/sqlite.js';

/** Artifact ID format: `art_` followed by exactly 32 lowercase hex characters. */
export const ARTIFACT_ID_PATTERN = /^art_[0-9a-f]{32}$/;

// ── Types ────────────────────────────────────────────────────────────────────

export type WorkspaceEntryType =
  | 'finding'
  | 'evidence'
  | 'hypothesis'
  | 'decision'
  | 'artifact'
  | 'status';

export type WorkspaceRelationType =
  | 'supports'
  | 'contradicts'
  | 'depends_on'
  | 'supersedes';

/** A fully-hydrated workspace entry as returned by query methods. */
export interface WorkspaceEntry {
  id: number;
  session_id: string;
  type: WorkspaceEntryType;
  subject: string | null;
  content: string;
  /** JSON-encoded array of file:line references, or null. */
  evidence: string | null;
  confidence: number;
  agent_id: string | null;
  /** JSON-encoded array of related entry IDs, or null. */
  relates_to: string | null;
  relation_type: WorkspaceRelationType | null;
  created_at: string;
  seq: number;
  /**
   * Optional stable artifact ID (`art_<32hex>`) linking this entry to a
   * registered artifact in the content-addressed registry (#1415 item 3).
   * Null when no artifact is associated.
   */
  artifact_id: string | null;
}

/** Input type for publishing a new entry — id/created_at/seq are auto-set. */
export interface WorkspacePublishInput {
  session_id: string;
  type: WorkspaceEntryType;
  subject?: string;
  content: string;
  /** File:line references, stored as a JSON array. */
  evidence?: string[];
  confidence?: number;
  agent_id?: string;
  /** IDs of related entries. */
  relates_to?: number[];
  relation_type?: WorkspaceRelationType;
  /**
   * Optional stable artifact ID (`art_<32hex>`) linking this entry to a
   * registered artifact in the content-addressed registry (#1415 item 3).
   */
  artifact_id?: string;
}

// ── Schema ───────────────────────────────────────────────────────────────────

// Invariant: workspace_entries is append-only. The FTS5 external-content table
// (workspace_fts) has only synchronization triggers — AFTER INSERT, DELETE, and
// UPDATE. If the append-only contract ever changes (e.g. adding a DELETE or
// UPDATE query path on workspace_entries), the FTS triggers below already handle
// it per SQLite FTS5 docs section 4.4.2. The triggers exist defensively; the
// absence of mutation methods on WorkspaceStore is the primary guard.

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('finding','evidence','hypothesis','decision','artifact','status')),
  subject TEXT,
  content TEXT NOT NULL,
  evidence TEXT,
  confidence REAL DEFAULT 1.0,
  agent_id TEXT,
  relates_to TEXT,
  relation_type TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  seq INTEGER NOT NULL,
  artifact_id TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ws_session_seq ON workspace_entries(session_id, seq);

-- FTS5 options are fixed when the virtual table is created. If WorkspaceStore
-- gains persistent-database callers, option changes require a migration that
-- drops and recreates workspace_fts rather than relying on IF NOT EXISTS.
CREATE VIRTUAL TABLE IF NOT EXISTS workspace_fts USING fts5(
  subject,
  content,
  content=workspace_entries,
  content_rowid=id,
  tokenize='porter'
);

CREATE TRIGGER IF NOT EXISTS ws_fts_ai AFTER INSERT ON workspace_entries BEGIN
  INSERT INTO workspace_fts(rowid, subject, content) VALUES (new.id, new.subject, new.content);
END;

CREATE TRIGGER IF NOT EXISTS ws_fts_ad AFTER DELETE ON workspace_entries BEGIN
  INSERT INTO workspace_fts(workspace_fts, rowid, subject, content)
    VALUES ('delete', old.id, old.subject, old.content);
END;

CREATE TRIGGER IF NOT EXISTS ws_fts_au AFTER UPDATE ON workspace_entries BEGIN
  INSERT INTO workspace_fts(workspace_fts, rowid, subject, content)
    VALUES ('delete', old.id, old.subject, old.content);
  INSERT INTO workspace_fts(rowid, subject, content)
    VALUES (new.id, new.subject, new.content);
END;
`;

// ── Store class ───────────────────────────────────────────────────────────────

// Invariant: WorkspaceStore deliberately exposes no update() or delete() method.
// workspace_entries is append-only by design. The FTS5 DELETE/UPDATE triggers
// above exist as a defensive safety net, not because mutations are expected.
export class WorkspaceStore {
  private readonly db: BetterSqlite3.Database;

  /**
   * In-memory subscription registry. Keyed by subscriptionId.
   * Subscriptions are ephemeral — not persisted to SQLite — and are cleaned up
   * when the subscribing child's handle is torn down via unsubscribeAll().
   */
  private readonly _subscriptions = new Map<string, WorkspaceSubscription>();

  constructor(dbPath?: string) {
    this.db = openDatabase(dbPath ?? ':memory:');
    configureSqliteConnection(this.db);
    this.db.exec(SCHEMA_SQL);
    this._applyMigrations();
  }


  /**
   * Additive schema migration: add columns that did not exist in older
   * in-memory or file-backed workspace DBs (safe no-op when already present).
   *
   * Invariant: each ALTER TABLE is guarded by a PRAGMA table_info check so it
   * never fails on a fresh schema that already includes the column.
   */
  private _applyMigrations(): void {
    const cols = (this.db.pragma('table_info(workspace_entries)') as Array<{ name: string }>)
      .map((c) => c.name);
    if (!cols.includes('artifact_id')) {
      this.db.exec('ALTER TABLE workspace_entries ADD COLUMN artifact_id TEXT;');
    }
    // Create the partial index after ensuring the column exists (safe no-op if already present)
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_ws_artifact_id ON workspace_entries(artifact_id) WHERE artifact_id IS NOT NULL;`,
    );
  }

  /**
   * Publish a new workspace entry. Returns the assigned row id.
   * `seq` is auto-incremented per session (max existing seq + 1, starting at 1).
   *
   * After inserting, notifies all active subscribers whose filter matches the
   * new entry. Notification is synchronous and in-process — no I/O in the hot
   * path (subscriptions use pure in-memory JS filter checks).
   */
  publish(entry: WorkspacePublishInput): number {
    // Coerce invalid artifact_id to undefined rather than throwing — the tool
    // layer already silently drops malformed IDs, so the store must not diverge.
    const artifactId =
      entry.artifact_id !== undefined && ARTIFACT_ID_PATTERN.test(entry.artifact_id)
        ? entry.artifact_id
        : undefined;
    let insertedEntry: WorkspaceEntry | undefined;
    const txn = this.db.transaction(() => {
      const nextSeq = this.nextSeq(entry.session_id);
      const stmt = this.db.prepare(`
        INSERT INTO workspace_entries
          (session_id, type, subject, content, evidence, confidence, agent_id, relates_to, relation_type, seq, artifact_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const result = stmt.run(
        entry.session_id,
        entry.type,
        entry.subject ?? null,
        entry.content,
        entry.evidence !== undefined ? JSON.stringify(entry.evidence) : null,
        entry.confidence ?? 1.0,
        entry.agent_id ?? null,
        entry.relates_to !== undefined ? JSON.stringify(entry.relates_to) : null,
        entry.relation_type ?? null,
        nextSeq,
        artifactId ?? null,
      );
      const id = Number(result.lastInsertRowid);
      // Read back the full row so notifySubscribers receives a complete
      // WorkspaceEntry. Skip the SELECT entirely when no subscribers are
      // registered — avoids the round-trip in the common no-subscription case.
      if (this._subscriptions.size > 0) {
        insertedEntry = this.db
          .prepare('SELECT * FROM workspace_entries WHERE id = ?')
          .get(id) as WorkspaceEntry;
      }
      return id;
    });
    const id = txn();
    // Notify subscribers outside the transaction — deliveryFn may push to
    // external ring buffers; keeping it outside prevents any re-entrant SQLite
    // call from deadlocking on the write transaction.
    if (insertedEntry !== undefined) {
      notifySubscribers(this._subscriptions, insertedEntry);
    }
    return id;
  }

  /**
   * Register a subscription for push delivery of matching workspace entries.
   * The subscription is active until `unsubscribeAll(agentId)` is called.
   *
   * @returns The registered WorkspaceSubscription (caller may read .id for the response).
   */
  subscribe(subscription: WorkspaceSubscription): void {
    this._subscriptions.set(subscription.id, subscription);
  }

  /**
   * Remove all subscriptions for the given agent. Called when the agent's
   * handle is torn down (dispatchStopAndRelease in handle.streaming.ts).
   */
  unsubscribeAll(agentId: string): void {
    for (const [id, sub] of this._subscriptions) {
      if (sub.agentId === agentId) {
        this._subscriptions.delete(id);
      }
    }
  }

  /**
   * Query entries relevant to the given task prompt.
   *
   * Relevance: FTS5 full-text search over `subject` (weighted 10x) and
   * `content`, ranked by BM25. Falls back to all entries when no FTS match
   * or on malformed query. Capped at `limit`.
   *
   * When `sessionId` is `null`, the query scans all entries in the store
   * regardless of which child published them. This is the correct mode for
   * the fork-child-config preamble injection path: the store is already
   * scoped to one root session (one `WorkspaceStore` instance per top-level
   * session), and children publish under their own session IDs, so a
   * session-filtered query would miss sibling findings.
   */
  queryRelevant(sessionId: string | null, taskPrompt: string, limit = 50): WorkspaceEntry[] {
    const ftsQuery = buildFtsQuery(taskPrompt);

    if (ftsQuery.length > 0) {
      try {
        // Invariant: bm25() weights are negative (lower = better match).
        // Subject is weighted 10x content so subject-matched entries rank first.
        const sessionClause = sessionId !== null ? 'AND e.session_id = ?' : '';
        const sql = `
          SELECT e.*, bm25(workspace_fts, 10.0, 1.0) AS rank
          FROM workspace_entries e
          JOIN workspace_fts ON workspace_fts.rowid = e.id
          WHERE workspace_fts MATCH ?
          ${sessionClause}
          ORDER BY rank
          LIMIT ?
        `;
        const params: unknown[] = sessionId !== null
          ? [ftsQuery, sessionId, limit]
          : [ftsQuery, limit];
        const rows = this.db.prepare(sql).all(...params) as WorkspaceEntry[];
        if (rows.length > 0) return rows;
      } catch {
        // FTS5 parse error on malformed query — fall through to recency fallback
      }
    }

    // Fallback: all entries (optionally filtered by session), most recent first
    if (sessionId !== null) {
      return this.db
        .prepare(
          'SELECT * FROM workspace_entries WHERE session_id = ? ORDER BY seq DESC LIMIT ?',
        )
        .all(sessionId, limit) as WorkspaceEntry[];
    }
    return this.db
      .prepare('SELECT * FROM workspace_entries ORDER BY seq DESC LIMIT ?')
      .all(limit) as WorkspaceEntry[];
  }

  /** All entries for a session, ordered by seq ascending. */
  queryAll(sessionId: string): WorkspaceEntry[] {
    return this.db
      .prepare('SELECT * FROM workspace_entries WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as WorkspaceEntry[];
  }

  close(): void {
    this.db.close();
  }

  // ── Private ──────────────────────────────────────────────────────────────

  private nextSeq(sessionId: string): number {
    const row = this.db
      .prepare('SELECT MAX(seq) AS max_seq FROM workspace_entries WHERE session_id = ?')
      .get(sessionId) as { max_seq: number | null } | undefined;
    return (row?.max_seq ?? 0) + 1;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Contract: FTS5 queries receive agent-generated natural language (tool call
// arguments), not user-typed FTS5 syntax. We tokenize into bare words joined
// by OR so any term can match. Double-quoting each token prevents FTS5
// operators embedded in agent text (AND, OR, NOT, NEAR, *, -) from being
// interpreted as query syntax.

/**
 * Build an FTS5 query string from a natural-language prompt.
 *
 * Tokenizes on non-word boundaries, drops words < 3 chars (stop-word
 * proxy), deduplicates, caps at 25 terms, and joins with OR. Each term
 * is double-quoted to neutralize FTS5 operators in agent text.
 * Returns empty string when no usable terms remain.
 */
export function buildFtsQuery(prompt: string): string {
  const tokens = [
    ...new Set(
      prompt
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length >= 3),
    ),
  ].slice(0, 25);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' OR ');
}
