/**
 * SessionEnd hook: agent-maintained SPINE.md.
 *
 * After each top-level session, if the session produced a non-empty git diff,
 * this hook:
 *   1. Runs the diff through the spine classifier (single LLM call).
 *   2. Auto-writes `new-addition`, `strengthens`, and `weakens` items.
 *   3. Logs `contradicts` items to spine-pending.jsonl and emits a Telegram push for human review.
 *
 * Cost controls:
 *   - Skips subagent sessions (`parentSessionId` guard).
 *   - Fast-exits on empty git diff.
 *   - Disabled via `AFK_DISABLE_SPINE_UPDATE=1`.
 *   - Falls through silently on any error (best-effort, never blocks teardown).
 *
 * Daemon / non-interactive path:
 *   - No elicitation handler installed → `contradicts` items are logged to
 *     `~/.afk/state/spine-pending.jsonl` and a Telegram push is emitted.
 *   - `weakens` items are always auto-written.
 *
 * @module agent/spine/spine-hook
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { HookHandler } from '../hooks.js';
import { env } from '../../config/env.js';
import { operatorNotify } from '../operator-notify.js';
import { getAfkStateDir } from '../../paths.js';
import { resolveRepoRootSync } from '../../utils/git.js';
import {
  readSpine,
  writeSpine,
  addEntry,
  findEntry,
} from './spine-store.js';
import { classifyDiff } from './spine-classifier.js';
import type {
  SpineClassifierItem,
  SpineRelationItem,
} from './spine-classifier.js';
import { errorMessage } from '../../utils/errors.js';
import {
  stripTrailingAnnotation,
  stripAnnotationLabelPlusSpace,
  REINFORCED_LABEL,
  WEAKENED_LABEL,
} from './spine-hook.annotations.js';
import { isSubagentContext } from '../hooks/hook-utils.js';
import {
  getClassifiableDiff,
  isDuplicateDiff,
  persistDiffFingerprint,
} from './spine-hook.diff.js';
import { writeSpineFactToMemory } from './spine-hook.memory.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface SpineHookOptions {
  /**
   * Absolute path to the repo root (git working tree). Resolved from the
   * session's cwd at hook registration time via `git rev-parse --show-toplevel`.
   * Falls back to `process.cwd()` when git is unavailable.
   */
  repoRoot?: string;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create the SessionEnd hook that maintains SPINE.md.
 *
 * `options.repoRoot` is the session's cwd at registration time. When absent,
 * the hook resolves it from `process.cwd()` at fire time.
 */
export function createSpineSessionEndHook(options: SpineHookOptions = {}): HookHandler {
  return async (context, signal) => {
    // ── Guards ────────────────────────────────────────────────────────────
    if (context.event !== 'SessionEnd') return {};
    if (isSubagentContext(context)) return {}; // skip subagents
    if (env.AFK_DISABLE_SPINE_UPDATE === '1') return {};

    const sessionId = context.sessionId ?? 'unknown-session';

    try {
      const _rootCwd = options.repoRoot ?? process.cwd();
      // Invariant: use git-common-dir so SPINE.md always resolves to the main
      // repo root, not a linked worktree's checkout path (#worktree-spine-bug).
      const repoRoot = resolveRepoRootSync({ cwd: _rootCwd, fallback: _rootCwd, mode: 'git-common-dir' });

      // ── Git diff (worktree-aware, SPINE-filtered) ─────────────────────
      // History: the original hook ran `git diff HEAD` in the common-dir root,
      // so every worktree session classified the MAIN checkout's stale staged
      // files instead of its own changes. `getClassifiableDiff` uses
      // `show-toplevel` from the session's own cwd so each worktree classifies
      // only its own diff. SPINE.md edits are stripped before classification to
      // break the self-reference loop (hook writes SPINE.md → next session sees
      // it as a "change" → generates meta-invariants about SPINE.md hygiene).
      const diffResult = getClassifiableDiff(_rootCwd, _rootCwd);
      if (diffResult.skipped) return {}; // empty or SPINE-only diff — fast exit

      // ── Duplicate-diff guard ──────────────────────────────────────────
      // History: with 145 stale staged files in the main checkout, every session
      // end re-classified the identical diff and fired repeated Telegram alerts.
      // An unchanged fingerprint means we already handled this diff; skip.
      if (isDuplicateDiff(diffResult.fingerprint, diffResult.worktreeRoot)) return {};

      const diff = diffResult.diff;

      // ── Read current SPINE.md ─────────────────────────────────────────
      const currentDoc = readSpine(repoRoot);
      const spineContent = currentDoc
        ? buildSpineText(currentDoc)
        : '';

      // ── Run classifier ────────────────────────────────────────────────
      const result = await classifyDiff(diff, spineContent, signal);

      // ── Persist successful empty classifications ──────────────────────
      // Empty parsed results are fully handled here, so record the fingerprint.
      // Non-empty results are recorded only after all apply/write work succeeds;
      // otherwise a writeSpine failure would permanently suppress the same diff.
      if (!result.parsed) return {};
      if (result.items.length === 0) {
        persistDiffFingerprint(diffResult.fingerprint, diffResult.worktreeRoot);
        return {};
      }

      // ── Apply items ───────────────────────────────────────────────────
      // v1 limitation: reuse the pre-classify snapshot. Concurrent sessions
      // running simultaneously will independently derive the same nextId and
      // the last writer will overwrite the first — this is known last-writer-wins
      // behaviour. A second readSpine() here would not fix this (the race window
      // is between the classify call and the write, not between the reads).
      const doc = currentDoc ?? makeEmptyDoc();

      let dirty = false;
      const contradicts: SpineRelationItem[] = [];
      const weakenedItems: PendingLogEntry[] = [];
      // Collect dual-write tuples during the loop; flush to memory only AFTER
      // writeSpine succeeds so memory facts are never committed for an entry
      // that never made it into SPINE.md (store divergence / duplicate IDs).
      const memoryPending: Array<{ prefix: string; id: string; description: string }> = [];

      for (const item of result.items) {
        if (item.label === 'new-addition') {
          const isoDate = new Date().toISOString().slice(0, 10);
          const newId = addEntry(doc, item.prefix, sessionId, item.description, isoDate);
          dirty = true;
          // Dual-write: collect now, flush after writeSpine succeeds.
          memoryPending.push({ prefix: item.prefix, id: newId, description: item.description });
          continue;
        }

        if (item.label === 'strengthens') {
          // Auto-write: no human review needed
          const existing = findEntry(doc, item.existingId);
          if (existing) {
            const isoDate = new Date().toISOString().slice(0, 10);
            const suffix = ` (reinforced ${isoDate})`;
            const newDescription = applyAnnotation(existing.description, suffix, REINFORCED_LABEL);
            if (newDescription !== existing.description) {
              existing.description = newDescription;
              dirty = true;
            }
            // Log strengthens to spine-pending.jsonl (mirrors weakens) so the
            // reinforcement date can always be traced back to a session.
            appendSpinePending({
              type: 'strengthens',
              sessionId,
              item,
              ts: new Date().toISOString(),
            });
          } else {
            // existingId not found — log for review so hallucinated IDs are visible
            appendSpinePending({
              type: 'strengthens-unresolved',
              sessionId,
              item,
              ts: new Date().toISOString(),
            });
          }
          continue;
        }

        if (item.label === 'weakens') {
          // Auto-write + log (no elicitation needed)
          const existing = findEntry(doc, item.existingId);
          if (existing) {
            const isoDate = new Date().toISOString().slice(0, 10);
            const suffix = ` (partially weakened ${isoDate})`;
            const newDescription = applyAnnotation(existing.description, suffix, WEAKENED_LABEL);
            if (newDescription !== existing.description) {
              existing.description = newDescription;
              dirty = true;
            }
            weakenedItems.push({
              type: 'weakens',
              sessionId,
              item,
              ts: new Date().toISOString(),
            });
          } else {
            // existingId not found — log as unresolved so hallucinated IDs are visible
            weakenedItems.push({
              type: 'weakens-unresolved',
              sessionId,
              item,
              ts: new Date().toISOString(),
            });
          }
          continue;
        }

        if (item.label === 'contradicts') {
          contradicts.push(item as SpineRelationItem);
        }
      }

      // ── Write auto-items ──────────────────────────────────────────────
      if (dirty) {
        writeSpine(repoRoot, doc);
        // writeSpine succeeded — now safe to flush dual-write memory facts.
        // Any memory-write failure is swallowed (best-effort contract).
        for (const { prefix, id, description } of memoryPending) {
          writeSpineFactToMemory(prefix, id, description);
        }
        // Stage SPINE.md so the next commit (this session, next session, or
        // manual) picks it up. Best-effort — never block teardown.
        try {
          execFileSync('git', ['add', 'SPINE.md'], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'ignore', 'ignore'],
          });
        } catch { /* non-fatal */ }
      }

      // ── Log weakens after successful write ────────────────────────────
      for (const entry of weakenedItems) {
        appendSpinePending(entry);
      }

      // ── Handle contradictions ─────────────────────────────────────────
      for (const contradiction of contradicts) {
        handleContradiction(contradiction, sessionId);
      }

      persistDiffFingerprint(diffResult.fingerprint, diffResult.worktreeRoot);
    } catch (err) {
      // Best-effort: never block teardown, but log for debugging.
      try {
        const stateDir = getAfkStateDir();
        mkdirSync(stateDir, { recursive: true });
        appendFileSync(
          join(stateDir, 'spine-pending.jsonl'),
          JSON.stringify({
            type: 'hook-error',
            sessionId,
            error: errorMessage(err),
            ts: new Date().toISOString(),
          }) + '\n',
          'utf-8',
        );
      } catch {
        // Truly best-effort — even logging failed.
      }
    }

    return {};
  };
}

// ---------------------------------------------------------------------------
// Contradiction handling
// ---------------------------------------------------------------------------

/**
 * Handle a `contradicts` classification item.
 *
 * In v1, all `contradicts` items are logged to spine-pending.jsonl and surfaced
 * via Telegram push so the human can review them at their leisure. The SPINE.md
 * file is NOT mutated for contradictions — the entry is preserved unchanged
 * until the human explicitly resolves it via `/spine pending`. This avoids
 * auto-writing potentially wrong architectural updates and keeps the human in
 * the loop for the highest-stakes class of change.
 */
function handleContradiction(
  item: SpineRelationItem,
  sessionId: string,
): void {
  // Log for review
  appendSpinePending({
    type: 'contradicts',
    sessionId,
    item,
    ts: new Date().toISOString(),
  });

  // Best-effort Telegram notification (daemon/unattended path)
  void operatorNotify(
    `⚠️ SPINE conflict needs review:\n` +
      `${item.existingId.slice(0, 200)}: ${item.existingDescription.slice(0, 200)}\n` +
      `Conflict: ${item.description.slice(0, 200)}\n` +
      `Run /spine pending to review.`,
  ).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Strip all existing annotation fragments from `description`, then append
 * `suffix` (the new annotation).
 *
 * Handles two bug classes (#2867), a third (#2921), and a fourth (#3894):
 * - Bug 1: the suffix is appended after stripping, never inside the body.
 * - Bug 2: dangling `" (label "` fragments (label + trailing space, no date) left
 *   by the old 120-char truncation are removed via `stripAnnotationLabelPlusSpace`.
 * - Bug 3 (#2921): same-label stacks (`base (reinforced D1) (reinforced D2)`) left
 *   a buried stale annotation because a single primaryLabel pass only removed the
 *   outermost entry. Fix: loop both passes until the description stops changing
 *   (bounded to MAX_STRIP_ITERATIONS to prevent runaway on pathological input).
 * - Bug 4 (#3894): the old `current.slice(0, MAX_DESCRIPTION_LEN)` call truncated
 *   existing bodies that were already longer than 300 chars (e.g. after a manual
 *   amendment). The cap must NOT apply to existing bodies — only the classifier's
 *   `sanitizeField` caps new classifier-generated text. Removing the slice here
 *   preserves the full existing body byte-for-byte and appends the annotation
 *   outside it, matching the #2867 contract.
 *
 * Invariant: the loop terminates in at most MAX_STRIP_ITERATIONS rounds because
 * each iteration that makes progress removes at least one `" ("` token, and the
 * description is finite.
 */
// Contract: must be > the maximum realistic annotation depth (same-day re-fires,
// cross-label transitions). 20 is far above any observed real-world depth.
const MAX_STRIP_ITERATIONS = 20;

function applyAnnotation(
  description: string,
  suffix: string,
  primaryLabel: typeof REINFORCED_LABEL | typeof WEAKENED_LABEL,
): string {
  const otherLabel = primaryLabel === REINFORCED_LABEL ? WEAKENED_LABEL : REINFORCED_LABEL;
  let current = description;
  for (let i = 0; i < MAX_STRIP_ITERATIONS; i++) {
    const next = stripAnnotationLabelPlusSpace(
      stripAnnotationLabelPlusSpace(
        stripTrailingAnnotation(
          stripTrailingAnnotation(current, primaryLabel),
          otherLabel,
        ),
        primaryLabel,
      ),
      otherLabel,
    );
    if (next === current) break;
    current = next;
  }
  // #3894: do NOT cap `current` — existing bodies may legitimately exceed
  // MAX_DESCRIPTION_LEN (e.g. after a manual amendment). The cap belongs only
  // on classifier-generated text (sanitizeField in spine-classifier.ts).
  return current + suffix;
}

function buildSpineText(doc: import('./spine-store.js').SpineDocument | null): string {
  if (!doc) return '';
  const lines: string[] = [];
  for (const section of doc.sections) {
    lines.push(`## ${section.name}`);
    for (const entry of section.entries) {
      lines.push(`- **${entry.id}** (${entry.date}, ${entry.sessionId}): ${entry.description}`);
    }
  }
  return lines.join('\n');
}

function makeEmptyDoc(): import('./spine-store.js').SpineDocument {
  return {
    sections: [
      { name: 'Invariants', prefix: 'INV', entries: [] },
      { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
      { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
    ],
    trailer: '',
  };
}

interface PendingLogEntry {
  type: string;
  sessionId: string;
  item: SpineClassifierItem;
  ts: string;
}

function appendSpinePending(entry: PendingLogEntry): void {
  try {
    const stateDir = getAfkStateDir();
    mkdirSync(stateDir, { recursive: true });
    const pendingPath = join(stateDir, 'spine-pending.jsonl');
    appendFileSync(pendingPath, JSON.stringify(entry) + '\n', 'utf-8');
  } catch {
    // Best-effort logging — never throw
  }
}
