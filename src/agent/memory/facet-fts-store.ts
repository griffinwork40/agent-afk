/** Separate SQLite FTS index for the session result lane of memory_search. */
import { openDatabase } from '../storage/open-database.js';
import type BetterSqlite3 from 'better-sqlite3';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { configureSqliteConnection } from '../storage/sqlite.js';
import { readJsonFileLoose } from '../../utils/json-file.js';
import { debugLog } from '../../utils/debug.js';
import { projectFacet, type FacetIndexFields } from './memory-store.facet-index.js';
import { clearOrphanedUserText } from './facet-fts-store.retention.js';
import { sanitizeFtsQuery } from './memory-store.fts.js';
import type { MemorySearchResult } from './types.js';

// Contract: every index schema version lives in its own file,
// `facets-fts.v<N>.db`, and is never migrated in place. A schema bump picks a
// new N and rebuilds that file from the cached facets in the background
// (see backfill). Older binaries that may still be running on the same
// machine keep reading and writing their own file, so neither side ever
// sees a table shape it does not understand, and no existing row is
// destroyed. Abandoned files (including the unversioned v1/v2
// `facets-fts.db`) are left in place: they are user data that an older
// binary may still be using, and deleting them is not this store's call.
// v4: re-indexes every cached facet whose facet_version < 17, so goals that
// were silently cut at 1,000 characters (#6020/#6089) are replaced with the
// full text. Because this is a new file, all sessions are re-backfilled from
// scratch and the stale-goal check runs on every pending file.
const FACET_FTS_SCHEMA_VERSION = 4;

// Cached facets produced before this facet version stored goals truncated to
// 1,000 characters. Re-derive (re-project) any cached facet below this floor
// even when its session_id is already in the index.
const MIN_FACET_VERSION_FOR_FULL_GOAL = 17;
const FACET_FTS_DB_FILE = `facets-fts.v${FACET_FTS_SCHEMA_VERSION}.db`;

// Upper bounds on the rebuild work done by any single open. The constructor of
// MemoryStore runs at session start on every surface and per web request, so
// a bulk rebuild is spread across opens; each open commits one batch.
const BACKFILL_MAX_FILES = 200;
const BACKFILL_BUDGET_MS = 100;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS facets_index (
  session_id TEXT PRIMARY KEY,
  start_time TEXT,
  brief_summary TEXT NOT NULL,
  underlying_goal TEXT NOT NULL,
  primary_success TEXT NOT NULL,
  decisions TEXT NOT NULL,
  cwd TEXT NOT NULL,
  extra_text TEXT NOT NULL,
  outcome_text TEXT NOT NULL DEFAULT '',
  sources INTEGER NOT NULL DEFAULT 0,
  user_text TEXT NOT NULL DEFAULT '',
  sidecar_id TEXT, -- the session file user_text came from; NULL when there is no user_text
  text_blob TEXT GENERATED ALWAYS AS (
    brief_summary || ' ' || underlying_goal || ' ' || primary_success || ' ' ||
    decisions || ' ' || cwd || ' ' || extra_text || ' ' || outcome_text || ' ' ||
    user_text
  ) VIRTUAL
);

CREATE INDEX IF NOT EXISTS facets_index_sidecar ON facets_index(sidecar_id)
  WHERE sidecar_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS facets_backfilled (file TEXT PRIMARY KEY);

CREATE VIRTUAL TABLE IF NOT EXISTS facets_fts USING fts5(
  text_blob,
  content=facets_index,
  content_rowid=rowid,
  tokenize='porter'
);

CREATE TRIGGER IF NOT EXISTS facets_index_ai AFTER INSERT ON facets_index BEGIN
  INSERT INTO facets_fts(rowid, text_blob) VALUES (new.rowid, new.text_blob);
END;

CREATE TRIGGER IF NOT EXISTS facets_index_ad AFTER DELETE ON facets_index BEGIN
  INSERT INTO facets_fts(facets_fts, rowid, text_blob) VALUES ('delete', old.rowid, old.text_blob);
END;

CREATE TRIGGER IF NOT EXISTS facets_index_au AFTER UPDATE ON facets_index BEGIN
  INSERT INTO facets_fts(facets_fts, rowid, text_blob) VALUES ('delete', old.rowid, old.text_blob);
  INSERT INTO facets_fts(rowid, text_blob) VALUES (new.rowid, new.text_blob);
END;
`;

// A replacement must have seen at least as many enrichment sources as the row
// it replaces, so a late thin projection never erases a rich one. One that saw
// the session file always wins, so a resumed session is indexed again. Outcome text
// from a stored outcome record survives a projection that did not see one.
const UPSERT_SQL = `
  INSERT INTO facets_index
    (session_id, start_time, brief_summary, underlying_goal, primary_success, decisions, cwd,
     extra_text, outcome_text, sources, user_text, sidecar_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(session_id) DO UPDATE SET
    start_time=excluded.start_time, brief_summary=excluded.brief_summary,
    underlying_goal=excluded.underlying_goal, primary_success=excluded.primary_success,
    decisions=excluded.decisions, cwd=excluded.cwd, extra_text=excluded.extra_text,
    user_text=excluded.user_text, sidecar_id=excluded.sidecar_id,
    outcome_text=CASE WHEN (facets_index.sources & 1) > (excluded.sources & 1)
      THEN facets_index.outcome_text ELSE excluded.outcome_text END,
    sources=excluded.sources | facets_index.sources
  WHERE excluded.sources >= facets_index.sources OR excluded.sources & 2
`;

// The session file can be swept before the outcome record is indexed. The full
// replacement is then refused, so add the outcomes and leave the rest alone.
const UPDATE_OUTCOME_SQL = `
  UPDATE facets_index SET outcome_text = ?, sources = sources | 1 WHERE session_id = ?
`;

// A re-projection of a pre-v17 cached facet may be blocked by the sources guard
// (the existing row was indexed live with sources=2 while the re-projection has
// sources=0 because the sidecar is gone). In that case, update only the goal
// field — that is the only column that was truncated before v17.
const UPDATE_GOAL_SQL = `
  UPDATE facets_index SET underlying_goal = ? WHERE session_id = ?
`;

function writeRow(db: BetterSqlite3.Database, f: FacetIndexFields, upgradeGoal = false): void {
  const sources = f.sources ?? 0;
  const { changes } = db.prepare(UPSERT_SQL).run(f.session_id, f.start_time ?? null, f.brief_summary,
    f.underlying_goal, f.primary_success, f.decisions, f.cwd ?? '', f.extra_text ?? '',
    f.outcome_text ?? '', sources, f.user_text ?? '', f.user_text ? f.sidecar_id ?? null : null);
  if (!changes && sources & 1) db.prepare(UPDATE_OUTCOME_SQL).run(f.outcome_text ?? '', f.session_id);
  // When the full upsert was blocked by the sources guard (the existing row was
  // indexed live and is richer), still patch the goal — the only field truncated
  // before facet_version 17. This is a no-op for sessions already on v17.
  if (!changes && upgradeGoal) db.prepare(UPDATE_GOAL_SQL).run(f.underlying_goal, f.session_id);
}

function initializeSchema(db: BetterSqlite3.Database): void {
  if ((db.pragma('user_version', { simple: true }) as number) === FACET_FTS_SCHEMA_VERSION) return;
  // IF NOT EXISTS makes two simultaneous first opens safe.
  db.transaction(() => {
    db.exec(SCHEMA_SQL);
    db.pragma(`user_version = ${FACET_FTS_SCHEMA_VERSION}`);
  }).immediate();
}

export interface FacetFtsStoreOptions {
  /** Lock wait for this connection. SessionEnd passes 0 to skip rather than wait. */
  busyTimeoutMs?: number;
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

type SearchRow = Omit<FacetIndexFields, 'start_time'> & { start_time: string | null };

export class FacetFtsStore {
  private readonly db?: BetterSqlite3.Database;

  constructor(memoryDir: string, options: FacetFtsStoreOptions = {}) {
    let db: BetterSqlite3.Database | undefined;
    try {
      mkdirSync(memoryDir, { recursive: true });
      db = openDatabase(join(memoryDir, FACET_FTS_DB_FILE));
      const { busyTimeoutMs } = options;
      configureSqliteConnection(db, busyTimeoutMs === undefined ? {}
        : { busyTimeoutMs, ...(busyTimeoutMs === 0 ? { walMaxAttempts: 1 } : {}) });
      db.pragma('secure_delete = ON'); // Zero freed pages, which can hold deleted excerpts.
      initializeSchema(db);
      this.db = db;
    } catch (err) {
      db?.close();
      debugLog('facet-fts-store: open failed (non-fatal):', String(err));
    }
  }

  /** Upsert one projected facet, subject to the enrichment-source rule above. */
  indexFacet(fields: FacetIndexFields): void {
    try {
      if (this.db) writeRow(this.db, fields);
    } catch (err) {
      debugLog('facet-fts-store: indexFacet failed (non-fatal):', String(err));
    }
  }

  isIndexed(sessionId: string): boolean {
    try {
      return this.db?.prepare('SELECT 1 FROM facets_index WHERE session_id = ?').get(sessionId) != null;
    } catch {
      return false;
    }
  }

  /**
   * Delete the user-turn excerpts of one batch of sessions whose session file is
   * gone. Never throws; whatever is left is retried by the next call. Returns
   * the number cleared.
   */
  clearOrphanedUserText(): number {
    try {
      return this.db ? clearOrphanedUserText(this.db) : 0;
    } catch (err) {
      debugLog('facet-fts-store: clearing excerpts failed (non-fatal, retried on next open):', String(err));
      return 0;
    }
  }

  search(query: string, limit = 10): MemorySearchResult[] {
    try {
      const rows = this.db?.prepare(`
        SELECT fi.session_id, fi.start_time, fi.brief_summary, fi.underlying_goal,
               fi.primary_success, fi.decisions, fi.cwd
        FROM facets_fts
        JOIN facets_index fi ON facets_fts.rowid = fi.rowid
        WHERE facets_fts MATCH ?
        ORDER BY facets_fts.rank
        LIMIT ?
      `).all(sanitizeFtsQuery(query), limit) as SearchRow[] | undefined;

      return rows?.map((row) => ({
        type: 'session' as const,
        content: [
          row.brief_summary,
          row.cwd && `Cwd: ${row.cwd}`,
          row.underlying_goal && `Goal: ${row.underlying_goal}`,
          row.primary_success && `Outcome: ${row.primary_success}`,
          row.decisions && `Decisions: ${row.decisions}`,
          `Pass session ID ${JSON.stringify(row.session_id)} to get_facet for the structured summary (if still retained).`,
        ].filter(Boolean).join('\n'),
        created_at: row.start_time ?? '', // Very old facets may not have a start time.
        source_session: row.session_id,
        confidence: 1.0,
      })) ?? [];
    } catch (err) {
      debugLog('facet-fts-store: search failed (non-fatal):', String(err));
      return [];
    }
  }

  /**
   * Index a bounded batch of cached facets this file has not yet processed,
   * newest first, enriching them from retained session files. Projection
   * (file reads, redaction) runs outside the write lock; the batch commits in
   * one short transaction together with the processed-file markers, so a
   * failure leaves the batch to the next open. Also clears one batch of
   * excerpts whose session file was deleted without the index being updated
   * (another process, an older binary, a crash, a locked index). Never throws.
   * Returns the number of facets indexed.
   */
  backfill(cacheDir: string): number {
    this.clearOrphanedUserText();
    const db = this.db;
    const files = this.pendingFiles(cacheDir);
    if (!db || !files.length) return 0;
    const started = performance.now();
    const rows: FacetIndexFields[] = [];
    const upgradeGoalSet = new Set<string>(); // session_ids that need goal-only patch if full upsert is blocked
    const done: string[] = [];
    for (const file of files.slice(0, BACKFILL_MAX_FILES)) {
      if (done.length && performance.now() - started > BACKFILL_BUDGET_MS) break;
      done.push(file); // A file that cannot be projected is not retried forever.
      try {
        const raw = readJsonFileLoose<unknown>(join(cacheDir, file));
        const ver = typeof raw === 'object' && raw !== null
          ? (raw as Record<string, unknown>)['facet_version'] : undefined;
        const isStaleGoal = typeof ver === 'number' && ver < MIN_FACET_VERSION_FOR_FULL_GOAL;
        const fields = projectFacet(raw, { sidecarId: file.slice(0, -5) });
        if (fields) {
          rows.push(fields);
          if (isStaleGoal) upgradeGoalSet.add(fields.session_id);
        }
      } catch (err) {
        debugLog(`facet-fts-store: backfill failed for ${file} (non-fatal):`, String(err));
      }
    }
    try {
      const mark = db.prepare('INSERT OR IGNORE INTO facets_backfilled (file) VALUES (?)');
      db.transaction(() => {
        for (const fields of rows) writeRow(db, fields, upgradeGoalSet.has(fields.session_id));
        for (const file of done) mark.run(file);
      }).immediate();
    } catch (err) {
      debugLog('facet-fts-store: backfill batch failed (non-fatal, retried on next open):', String(err));
      return 0;
    }
    debugLog(`facet-fts-store: backfill indexed ${rows.length} of ${done.length} facets ` +
      `in ${Math.round(performance.now() - started)}ms; ${files.length - done.length} pending`);
    return rows.length;
  }

  private pendingFiles(cacheDir: string): string[] {
    if (!this.db) return [];
    try {
      const files = readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
      if (!files.length) return [];
      // Skip files already processed and sessions already indexed live at SessionEnd,
      // UNLESS the cached facet predates the full-goal fix (facet_version < 17). In
      // that case re-project the file so the index gets the untruncated goal text.
      // If the file no longer exists (swept after indexing), the old row is kept as-is
      // — this check only re-processes files that are still on disk.
      const rows = this.db.prepare(`SELECT file FROM facets_backfilled
        UNION SELECT session_id || '.json' FROM facets_index`).all() as { file: string }[];
      const processed = new Set(rows.map((r) => r.file));
      const pending = files.filter((f) => {
        if (!processed.has(f)) return true;
        // Re-include already-processed files whose cached facet has a stale goal.
        const raw = readJsonFileLoose<unknown>(join(cacheDir, f));
        const ver = typeof raw === 'object' && raw !== null
          ? (raw as Record<string, unknown>)['facet_version'] : undefined;
        return typeof ver === 'number' && ver < MIN_FACET_VERSION_FOR_FULL_GOAL;
      });
      return pending.map((file) => ({ file, mtime: mtimeMs(join(cacheDir, file)) }))
        .sort((a, b) => b.mtime - a.mtime).map((p) => p.file);
    } catch {
      return [];
    }
  }

  close(): void {
    this.db?.close();
  }
}
