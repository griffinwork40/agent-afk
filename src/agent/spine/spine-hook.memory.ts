/**
 * Dual-write helper: persist a new SPINE entry to the cross-session memory
 * fact archive so it is discoverable via `memory_search` without running
 * `/ground-state`.
 *
 * Contract:
 *   - Only called for `new-addition` items; callers must not invoke this for
 *     `strengthens`, `weakens`, or `contradicts` (those update an existing entry
 *     whose memory fact was written when the entry was first created).
 *   - Best-effort: any failure is swallowed. Memory write failures must never
 *     block or fail the SPINE.md update.
 *   - MemoryStore is constructed lazily (once per batch) and closed after use.
 *
 * @module agent/spine/spine-hook.memory
 */

import { MemoryStore } from '../memory/memory-store.js';

// Regex that matches a file:line evidence reference anywhere in the description,
// e.g. "src/config/env.ts:42" or "src/agent/spine/spine-hook.ts:100".
const FILE_LINE_RE = /\b([\w./\-]+\.(?:ts|js|mts|cts|mjs|cjs|json|md)):\d+\b/;

/**
 * Map a SPINE prefix to the memory fact category.
 *
 * INV / REJ → architectural conventions; TST → taste preference.
 */
function prefixToCategory(prefix: string): 'convention' | 'preference' {
  return prefix === 'TST' ? 'preference' : 'convention';
}

/**
 * Extract the first `file:line` reference from a description string, or return
 * `null` when none is found. Used to populate the `evidence` field on the
 * stored memory fact so the evidence gate can verify codebase-convention facts.
 */
function extractEvidence(description: string): string | null {
  const match = FILE_LINE_RE.exec(description);
  return match?.[0] ?? null;
}

/**
 * Write a cross-session memory fact for a newly-added SPINE entry.
 *
 * Idempotency: multiple calls with the same `[id] description` produce
 * duplicate facts. This is acceptable — the memory store's FTS de-duplication
 * at search time surfaces only the most relevant result, and SPINE itself
 * prevents duplicate IDs via `addEntry`.
 */
export function writeSpineFactToMemory(
  prefix: string,
  id: string,
  description: string,
): void {
  try {
    const store = new MemoryStore();
    store.storeFact({
      category: prefixToCategory(prefix),
      content: `[${id}] ${description}`,
      source_surface: 'spine-hook',
      evidence: extractEvidence(description),
    });
    store.close();
  } catch {
    // Best-effort: memory write failure must not block SPINE.md update.
  }
}
