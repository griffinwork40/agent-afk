/**
 * Episode writer — stores an EpisodeRecord in the memory archive.
 *
 * Uses the facts table with category: 'episode' (schema v6). Fields are stored
 * whole: any size limit belongs to the reader (see `fitsEpisodeBudget` in
 * memory-loader.ts), never here (#6020). Content includes a
 * [episode:<sessionId>] prefix for searchability.
 *
 * @module agent/episodes/writer
 */

import { MemoryStore } from '../memory/memory-store.js';
import { escapeFieldValue } from './field-keys.js';
import type { EpisodeRecord } from './types.js';

/**
 * Format the structured content stored in the facts table.
 * Prefixed with [episode:<sessionId>] for searchability.
 */
export function formatEpisodeContent(episode: EpisodeRecord): string {
  const lines: string[] = [
    `[episode:${episode.sessionId}]`,
    `goal: ${escapeFieldValue(episode.goal)}`,
    `approach: ${escapeFieldValue(episode.approach)}`,
    `outcome: ${escapeFieldValue(episode.outcome)}`,
  ];

  if (episode.pivots.length > 0) {
    lines.push(`pivots: ${escapeFieldValue(episode.pivots.join('; '))}`);
  }
  if (episode.decisions.length > 0) {
    lines.push(`decisions: ${escapeFieldValue(episode.decisions.join('; '))}`);
  }
  if (episode.openQuestions.length > 0) {
    lines.push(`open: ${escapeFieldValue(episode.openQuestions.join('; '))}`);
  }
  if (episode.filesKey.length > 0) {
    lines.push(`files: ${escapeFieldValue(episode.filesKey.join(', '))}`);
  }
  if (episode.tags.length > 0) {
    lines.push(`tags: ${escapeFieldValue(episode.tags.join(', '))}`);
  }

  if (episode.branch !== undefined) {
    // Git branch names cannot contain newlines (git enforces this), so
    // escapeFieldValue() is not needed here — no continuation line can
    // masquerade as a different field key.
    lines.push(`branch: ${episode.branch}`);
  }

  lines.push(`synthesized: ${episode.synthesizedAt}`);

  return lines.join('\n');
}

/**
 * Write the episode to the cross-session memory archive.
 * Uses category 'episode' on the facts table (schema v6).
 *
 * Contract (#4661, constraint 4 — idempotency): uses INSERT OR IGNORE so that
 * re-derives or duplicate invocations (e.g. a backfill re-run, a session-end
 * hook that fires more than once) silently skip the insert rather than hitting
 * the UNIQUE index on facts(content, created_at, session_id, category) and
 * generating WAL noise. The UNIQUE constraint still guards correctness; this
 * guard makes duplicate writes a no-op instead of a constraint violation.
 *
 * To determine whether a row was actually written (vs skipped), callers can
 * compare the returned rowId — a value of -1 indicates the row was ignored.
 */
export async function writeEpisode(
  episode: EpisodeRecord,
  memoryDir?: string,
): Promise<void> {
  const store = new MemoryStore(memoryDir);
  try {
    store.storeEpisodeFact({
      session_id: episode.sessionId,
      category: 'episode',
      content: formatEpisodeContent(episode),
      source_surface: 'episode-synthesis',
      evidence: episode.sessionId,
    });
  } finally {
    store.close();
  }
}
