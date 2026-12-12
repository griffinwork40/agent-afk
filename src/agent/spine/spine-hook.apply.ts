/**
 * Spine-hook apply helpers.
 *
 * Internal helpers used by spine-hook.ts for mutating spine doc entries
 * (annotation application) and writing the pending log. Extracted here to
 * keep spine-hook.ts under the 350-line ceiling (#5663).
 *
 * @module agent/spine/spine-hook.apply
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getAfkStateDir } from '../../paths.js';
import {
  stripTrailingAnnotation,
  stripAnnotationLabelPlusSpace,
  REINFORCED_LABEL,
  WEAKENED_LABEL,
} from './spine-hook.annotations.js';
import type { SpineClassifierItem } from './spine-classifier.js';

// ---------------------------------------------------------------------------
// Annotation application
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

export function applyAnnotation(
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

// ---------------------------------------------------------------------------
// Spine text builder
// ---------------------------------------------------------------------------

export function buildSpineText(doc: import('./spine-store.js').SpineDocument | null): string {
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

// ---------------------------------------------------------------------------
// Empty-doc factory
// ---------------------------------------------------------------------------

export function makeEmptyDoc(): import('./spine-store.js').SpineDocument {
  return {
    sections: [
      { name: 'Invariants', prefix: 'INV', entries: [] },
      { name: 'Explicitly Rejected Patterns', prefix: 'REJ', entries: [] },
      { name: 'Taste Calls Made', prefix: 'TST', entries: [] },
    ],
    trailer: '',
  };
}

// ---------------------------------------------------------------------------
// Pending-log writer
// ---------------------------------------------------------------------------

export interface PendingLogEntry {
  type: string;
  sessionId: string;
  item: SpineClassifierItem;
  ts: string;
}

export function appendSpinePending(entry: PendingLogEntry): void {
  try {
    const stateDir = getAfkStateDir();
    mkdirSync(stateDir, { recursive: true });
    const pendingPath = join(stateDir, 'spine-pending.jsonl');
    appendFileSync(pendingPath, JSON.stringify(entry) + '\n', 'utf-8');
  } catch {
    // Best-effort logging — never throw
  }
}
