/**
 * One-time repair of session goals that were indexed from a facet cached before
 * v17, whose goal is cut at 1,000 characters (#6089).
 *
 * Contract: `facets_goal_checked` is an addition to the current index file, not
 * a schema change. A binary that does not know it ignores it, and any file such
 * a binary indexes stays unmarked, so it is still checked here later. Bumping the
 * index version instead would start an empty file and lose what live-indexed
 * rows hold about sessions whose files are gone.
 */
import type BetterSqlite3 from 'better-sqlite3';
import type { GoalRepair } from './memory-store.facet-index.js';

/** Cached facet files whose goal needs no further look. */
export function goalCheckedFiles(db: BetterSqlite3.Database): Set<string> {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'facets_goal_checked'").get();
  return new Set(exists ? db.prepare('SELECT file FROM facets_goal_checked').pluck().all() as string[] : []);
}

/** Apply repairs and mark files as checked. Call inside the batch's write transaction. */
export function commitGoalChecks(db: BetterSqlite3.Database, repairs: GoalRepair[], files: string[]): void {
  db.exec('CREATE TABLE IF NOT EXISTS facets_goal_checked (file TEXT PRIMARY KEY)');
  // Only the goal changes, and only while the row still holds the cut text: a
  // row indexed again since then is newer than the cached facet.
  const update = db.prepare('UPDATE facets_index SET underlying_goal = ? WHERE session_id = ? AND underlying_goal = ?');
  for (const { full, session_id, cut } of repairs) update.run(full, session_id, cut);
  const mark = db.prepare('INSERT OR IGNORE INTO facets_goal_checked (file) VALUES (?)');
  for (const file of files) mark.run(file);
}
