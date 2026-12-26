/**
 * Retention for the user-turn excerpts in the session index: they live only as
 * long as the session file they came from. The rest of the row is kept.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { getSessionsDir } from '../../paths.js';

/**
 * Most sessions cleared in one write transaction, and so by any single open.
 * Keeps the synchronous work done at session start short.
 */
export const CLEAR_BATCH_ROWS = 25;

function sessionFiles(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw err; // An unreadable directory does not prove that the files are gone.
  }
}

/**
 * Clear the excerpts of up to one batch of rows whose session file is gone,
 * whoever deleted it. Returns the number of session files cleared; may throw.
 */
export function clearOrphanedUserText(db: BetterSqlite3.Database): number {
  const held = db.prepare('SELECT sidecar_id FROM facets_index WHERE sidecar_id IS NOT NULL')
    .pluck().all() as string[];
  if (!held.length) return 0;
  const dir = getSessionsDir();
  const files = sessionFiles(dir);
  const orphans = held.filter((id) => !files.has(`${id}.json`));
  if (!orphans.length) return 0;
  // `sources` is left alone, so a later projection without the session file is
  // still refused and cannot erase the cwd, branch or outcome text.
  const clear = db.prepare(`UPDATE facets_index SET user_text = '', sidecar_id = NULL WHERE sidecar_id = ?`);
  let cleared = 0;
  db.transaction(() => {
    for (const id of orphans) {
      if (cleared === CLEAR_BATCH_ROWS) break;
      // Look again under the write lock: a resumed session writes its file
      // before it is indexed, so excerpts indexed since the listing are kept.
      if (existsSync(join(dir, `${id}.json`))) continue;
      clear.run(id);
      cleared += 1;
    }
    // FTS5 only marks removed words as deleted until its segments are merged,
    // so merge them all now.
    if (cleared) db.exec("INSERT INTO facets_fts(facets_fts) VALUES ('optimize')");
  }).immediate();
  // Best effort: drop the old page images from the WAL. A concurrent reader can
  // prevent it; they then last until the WAL is reused or its last user closes.
  if (cleared) db.pragma('wal_checkpoint(TRUNCATE)');
  return cleared;
}
