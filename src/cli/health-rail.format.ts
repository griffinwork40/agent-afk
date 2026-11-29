/**
 * Pure formatter for the session-health glance-rail.
 *
 * Produces a compact single-line summary of session vitals:
 *   `T3 · 2m14s · 12 calls · 2/5 subs · ctx 34%`
 *
 * Designed for a tmux-pane glance: the operator can look at any window and
 * immediately know if the session is productive (turns advancing, subs running),
 * stuck (elapsed high, 0 turns), or done (no subs, stable turn count).
 *
 * Pure and injectable: takes plain numbers rather than live registry references
 * so the formatter is unit-testable without a terminal or palette.
 *
 * @module cli/health-rail.format
 */

import { palette } from './palette.js';
import { truncateDisplayWidth } from './display.js';

export interface HealthRailFields {
  /** Completed turns in this session. */
  totalTurns: number;
  /** Wall-clock ms since session start. */
  elapsedMs: number;
  /** Total tool calls made across all completed turns in this session. */
  toolCalls: number;
  /** Number of currently-running subagents (foreground + background combined). */
  activeSubs: number;
  /** Total subagents ever dispatched in this session (foreground + background combined high-water mark). */
  totalSubs: number;
  /** Number of currently-running background processes (bash run_in_background). */
  activeProcs: number;
  /** Total background processes ever started in this session (high-water mark). */
  totalProcs: number;
  /** Context window fill ratio [0, 1]. */
  contextRatio: number;
  /** Currently in-flight tool call, if any. Shown as a live activity indicator. */
  inFlightTool?: { name: string; elapsedMs: number };
}

/**
 * Format elapsed milliseconds as a compact human string.
 *
 * Uses concatenated units (no spaces) to keep it tight on a status row.
 * Examples: `5s`, `2m14s`, `1h3m`, `2d4h`.
 */
function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m${totalSec % 60}s`;
  const totalHr = Math.floor(totalMin / 60);
  if (totalHr < 24) return `${totalHr}h${totalMin % 60}m`;
  const days = Math.floor(totalHr / 24);
  return `${days}d${totalHr % 24}h`;
}

/**
 * Render the health-rail line, truncated to `maxWidth` columns.
 *
 * Color scheme:
 *   - Turn counter: brand (blue) — session identity
 *   - Elapsed time: dim — background rhythm
 *   - Tool calls: chrome — activity signal
 *   - Subs (running/total): info when any dispatched, dim when 0 — live work indicator
 *   - Context %: threshold-toned (chrome ≤ 50%, warning > 50%, error > 80%)
 *
 * All segments are separated by `·` in dim, matching the status line's
 * established visual language.
 */
export function formatHealthRail(fields: HealthRailFields, maxWidth: number): string {
  const { totalTurns, elapsedMs, toolCalls, activeSubs, totalSubs, activeProcs, totalProcs, contextRatio } = fields;

  const sep = palette.dim(' · ');

  const turnText = palette.brand(`T${totalTurns}`);
  const elapsedText = palette.dim(formatDuration(elapsedMs));
  const callsText = palette.chrome(`${toolCalls} calls`);

  const subsText =
    totalSubs > 0
      ? palette.info(`${activeSubs}/${totalSubs} subs`)
      : palette.dim('0 subs');

  const inFlightText = fields.inFlightTool !== undefined
    ? palette.info(`▶ ${fields.inFlightTool.name} ${formatDuration(fields.inFlightTool.elapsedMs)}`)
    : undefined;

  const pct = Math.round(Math.max(0, Math.min(1, contextRatio)) * 100);
  const ctxTone =
    contextRatio > 0.8 ? palette.error : contextRatio > 0.5 ? palette.warning : palette.chrome;
  const ctxText = palette.dim('ctx ') + ctxTone(`${pct}%`);

  // Procs segment sits AFTER ctx% so it is the first field shed on narrow
  // terminals — ctx% is more important to keep visible. Only rendered when
  // at least one process has been started (common case: no processes, zero
  // width cost, line is identical to pre-feature output).
  // Dim when zero-active (all finished), info when any running — mirrors the
  // subs segment's colour scheme. (Issue #4395, finding #4.)
  const segments = [
    turnText,
    elapsedText,
    callsText,
    ...(inFlightText !== undefined ? [inFlightText] : []),
    subsText,
    ctxText,
  ];
  if (totalProcs > 0) {
    const procsText =
      activeProcs > 0
        ? palette.info(`${activeProcs}/${totalProcs} procs`)
        : palette.dim(`0/${totalProcs} procs`);
    segments.push(procsText);
  }

  const line = segments.join(sep);
  return truncateDisplayWidth('  ' + line, maxWidth);
}
