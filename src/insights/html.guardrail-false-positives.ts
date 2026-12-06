/**
 * HTML section renderers for guardrail false-positive metrics (#3849).
 *
 * Extracted as a sibling of `html.ts` to respect the 350-code-line ceiling.
 * Renders metrics sections for:
 *   - hook-block-repeat trip counts and FP rate
 *   - shadow-git-detect observe-window firing counts
 *
 * Each renderer returns an empty string when there is no data (avoids empty
 * headings cluttering reports before any guard fires).
 *
 * @module insights/html.guardrail-false-positives
 */

import type { InsightAggregates } from './types.js';
import { htmlEscape, safeNum, formatPct } from './html.helpers.js';

// ---------------------------------------------------------------------------
// Public renderer
// ---------------------------------------------------------------------------

/**
 * Render the guardrail false-positive metrics section.
 * Returns empty string when no repeat trips, rule blocks, or denial-tagged failures exist.
 */
export function renderGuardrailFalsePositives(agg: InsightAggregates): string {
  const gfp = agg.guardrailFalsePositives;
  if (!gfp) return '';

  const ruleEntries = Object.entries(gfp.byRule ?? {}).sort((a, b) => b[1] - a[1]);
  if (
    gfp.totalTrips === 0 &&
    ruleEntries.length === 0 &&
    (gfp.denialBreakerTaggedFailures ?? 0) === 0 &&
    gfp.denialBreakerTripEpisodes === null
  ) return '';
  const ruleTable = ruleEntries.length > 0
    ? `<h3>Blocks by Rule ID</h3>
    <table class="data-table"><thead><tr><th>Rule ID</th><th>Block Count</th></tr></thead><tbody>${
      ruleEntries.map(([ruleId, count]) =>
        `<tr><td>${htmlEscape(ruleId)}</td><td>${htmlEscape(safeNum(count))}</td></tr>`,
      ).join('')
    }</tbody></table>
    <p class="caption">Per-rule counts from <code>hook_decision</code> events with <code>ruleId</code> set. Only rules that have fired appear. Hooks that predate #3849 emit no <code>ruleId</code> and are not shown here.</p>`
    : `<p class="caption">No ruleId-tagged block events found in this window. Hooks must set <code>ruleId</code> on their result for per-rule breakdown (see #3849).</p>`;

  const denialTaggedRow = (gfp.denialBreakerTaggedFailures ?? 0) > 0
    ? `<div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(gfp.denialBreakerTaggedFailures))}</div><div class="metric-label">Denial-Breaker Tagged Failures</div>
      <p class="caption">Completed tool-call error rows tagged <code>denial-breaker</code>. Multiple rows may belong to one episode.</p></div>`
    : '';

  // Episode count: three states — null means traces predate #5093 (unknown),
  // 0 means #5093+ traces present but no trips fired, >0 is the episode count.
  const episodeVal =
    gfp.denialBreakerTripEpisodes === null ? 'unknown' : safeNum(gfp.denialBreakerTripEpisodes);
  // static literals only — intentional raw interpolation (one branch contains
  // <code> markup that must render as HTML; neither branch is user-controlled).
  const episodeCaption =
    gfp.denialBreakerTripEpisodes === null
      ? 'Traces in this window predate the <code>denial_circuit_breaker_tripped</code> event (added in PR #5093). Episode count is unknown.'
      : 'Distinct breaker trip episodes. The emitter fires exactly once per trip, so this is the true episode count.';
  const denialEpisodeRow = `<div class="metric-card"><div class="metric-val">${htmlEscape(episodeVal)}</div><div class="metric-label">Denial-Breaker Trip Episodes</div>
    <p class="caption">${episodeCaption}</p></div>`;

  return `
  <section id="guardrail-false-positives">
    <h2>Guardrail False Positives</h2>
    <div class="metrics-grid">
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(gfp.totalTrips))}</div><div class="metric-label">Total Trips</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(gfp.falsePositiveTrips))}</div><div class="metric-label">False Positive Trips</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(formatPct(gfp.falsePositiveRate))}</div><div class="metric-label">FP Rate</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(gfp.totalPreToolUseBlocks))}</div><div class="metric-label">Total PreToolUse Blocks</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(gfp.sessionsWithTrips))}</div><div class="metric-label">Sessions with Trips</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(gfp.sessionsScanned))}</div><div class="metric-label">Sessions Scanned</div></div>
      ${denialEpisodeRow}
      ${denialTaggedRow}
    </div>
    <p class="caption">Hook-block-repeat meta-guard — a high FP rate suggests the threshold may be too aggressive.</p>
    ${ruleTable}
  </section>`;
}

/**
 * Render the shadow-git-detect observe-window metrics section.
 * Returns empty string when there are no firings (nothing to show).
 */
export function renderShadowGitObserve(agg: InsightAggregates): string {
  const sgo = agg.shadowGitObserve;
  if (!sgo || sgo.totalFirings === 0) return '';

  const labelRows = Object.entries(sgo.byLabel)
    .sort((a, b) => b[1] - a[1])
    .map(([label, count]) =>
      `<tr><td>${htmlEscape(label)}</td><td>${htmlEscape(safeNum(count))}</td></tr>`,
    )
    .join('');

  const labelTable = labelRows
    ? `<table class="data-table"><thead><tr><th>Pattern</th><th>Count</th></tr></thead><tbody>${labelRows}</tbody></table>`
    : '';

  return `
  <section id="shadow-git-observe">
    <h2>Shadow-Git Detect (Observe Window)</h2>
    <div class="metrics-grid">
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(sgo.totalFirings))}</div><div class="metric-label">Total Firings</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(sgo.forkFirings))}</div><div class="metric-label">Fork Firings</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(sgo.sessionsWithFirings))}</div><div class="metric-label">Sessions with Firings</div></div>
      <div class="metric-card"><div class="metric-val">${htmlEscape(safeNum(sgo.sessionsScanned))}</div><div class="metric-label">Sessions Scanned</div></div>
    </div>
    ${labelTable}
    <p class="caption">Shadow-git-detect fires in observe-only mode — counts here inform the NEEDS-DECISION on promotion to block (#3849).</p>
  </section>`;
}
