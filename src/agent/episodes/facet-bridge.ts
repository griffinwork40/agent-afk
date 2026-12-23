/**
 * Deterministic facet-to-episode bridge.
 *
 * Reads a derived session facet and produces an EpisodeRecord without any
 * LLM call. Replaces the previous extract.ts + synthesize.ts pipeline that
 * re-read the journal and called Haiku for narrative synthesis.
 *
 * The facet already contains richer data than the old extraction path:
 * underlying_goal, brief_summary, outcome, skills, commands, decisions,
 * evidence_pointers, and duration — all derived from the full session.
 *
 * Design invariants:
 *   - Never throws: returns a minimal stub on any error.
 *   - Zero LLM cost: all fields are derived deterministically from facet data.
 *   - Richer input than journal extraction: facets have the full terminal
 *     state parse, tool counts, subagent summaries, and outcome reasoning.
 *
 * @module agent/episodes/facet-bridge
 */

import { getOrDeriveFacet } from '../facets/store.js';
import type { EpisodeRecord } from './types.js';

/**
 * Build an EpisodeRecord deterministically from facet fields.
 * Returns null when the facet is unavailable or an error occurs, so callers
 * can distinguish a missing episode from an empty one and avoid writing
 * substance-free stubs into the fact archive.
 */
export function buildEpisodeFromFacet(sessionId: string): EpisodeRecord | null {
  try {
    const facet = getOrDeriveFacet(sessionId);
    if (!facet) return null;

    const goal = facet.underlying_goal || facet.first_prompt.slice(0, 200) || 'Unknown goal';
    const outcome = facet.primary_success || facet.outcome || 'Unknown outcome';

    // Build approach from skills, commands, and top tools
    const approachParts: string[] = [];
    if (facet.skills.length > 0) {
      approachParts.push(`Skills: ${facet.skills.join(', ')}`);
    }
    if (facet.commands.length > 0) {
      approachParts.push(`Commands: ${facet.commands.slice(0, 10).join(', ')}`);
    }
    if (approachParts.length === 0) {
      const topTools = Object.entries(facet.tool_counts)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 5)
        .map(([name]) => name);
      if (topTools.length > 0) {
        approachParts.push(`Tools: ${topTools.join(', ')}`);
      }
    }
    const approach = approachParts.join('; ') || 'Conversational session';

    // Tags from goal_categories keys
    const tags = Object.keys(facet.goal_categories).slice(0, 5);

    // Narrative: deterministic combination of goal + approach + outcome.
    // No write-time truncation — length limits live in the reader (writer.ts
    // sanitizeNarrative caps with a visible headAndTail marker, not a silent
    // slice). See #6020.
    const narrative = [goal, approach, outcome].join('. ') + '.';

    return {
      sessionId,
      // source: read from the facet's first-class surface field (#4645).
      // Pre-v14 cached facets lack surface; fall back to facet.source so
      // episodes written from old cached facets still carry surface info.
      // 'unknown' is excluded because it is not a valid EpisodeSource value
      // (the episode schema's surface enum does not include it), so we omit
      // the field rather than writing a value that would fail schema validation
      // on the reader side.
      ...((facet.surface !== undefined && (facet.surface as string) !== 'unknown')
        ? { source: facet.surface }
        : facet.source !== 'unknown'
          ? { source: facet.source }
          : {}),
      goal,
      approach,
      pivots: [],
      decisions: facet.decisions,
      outcome,
      openQuestions: [],
      filesKey: facet.evidence_pointers.slice(0, 5),
      tags,
      narrative,
      synthesizedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
