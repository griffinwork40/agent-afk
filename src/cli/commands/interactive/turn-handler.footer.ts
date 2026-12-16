/**
 * Turn-footer rendering helpers extracted from turn-handler.ts to keep that
 * file within the 350-line baseline ceiling.
 *
 * Contains the context-usage escalation logic (`formatContextUsage` /
 * `ContextTier`) and the per-turn stats footer printer (`printTurnFooter`).
 * Both are pure-ish utilities: `printTurnFooter` calls live quota accessors
 * but is otherwise state-free and unit-testable with a mock writer.
 *
 * @module cli/commands/interactive/turn-handler.footer
 */

import type { SessionStats } from '../../slash/types.js';
import { palette } from '../../palette.js';
import { formatDuration, formatTokens } from '../../format-utils.js';
import { costTokenParts } from '../../render/session-summary.js';
import { contextLimitFor } from '../../model-limits.js';
import { getQuotaSnapshot } from '../../../agent/quota-cache.js';
import { quotaWindowsFromRecord, quotaWindowsFromSnapshot } from '../../quota-indicator.js';
import { readUsageRecord, ANTHROPIC_OAUTH } from '../../../agent/usage/usage-snapshot.js';
import { formatQuotaUsage } from '../../quota-footer.js';
import type { ContextSampler } from '../../context-sampler.js';
import { resolveAutoResumeOnUsageLimit } from '../../config.js';
import { divider } from '../../render/divider.js';
import { detectTurnSeparator } from '../../_lib/capture-mode.js';

export type ContextTier = 'quiet' | 'normal' | 'caution' | 'near' | 'over';

/**
 * Contract: compute the context ratio for the per-turn footer.
 *
 * Prefers the live footprint from the CURRENT turn's stats entry so the footer
 * always reflects THIS turn's actual token usage, not a cached sampler reading
 * that may be up to three turns old (the sampler only refreshes on turns 1, 4,
 * 7… via `ContextSampler.onTurn`, which runs AFTER the footer prints).
 *
 * Auth-aware limit: `sampler.getDetail().limit` when positive (the provider's
 * `maxTokens` from `getContextUsage()`, which reflects OAuth/subscription
 * window size), else `contextLimitFor(stats.model)` as the static fallback.
 * Both the ratio denominator and the displayed limit use the same value.
 *
 * Falls back to the sampler ratio only when `stats.turnTokens` has no entry
 * (resumed history with no live turns in this session). Falls back further to
 * undefined/0 when neither source has data.
 */
export function footerContextRatio(
  stats: SessionStats,
  sampler?: ContextSampler,
): { ratio: number | undefined; limit: number } {
  const detail = sampler?.getDetail();
  const limit = detail && detail.limit > 0 ? detail.limit : contextLimitFor(stats.model);
  const last = stats.turnTokens[stats.turnTokens.length - 1];
  if (last) {
    const used = last.footprint ?? last.input + last.output + last.cache;
    return { ratio: used / limit, limit };
  }
  // No live turn-token entry: fall back to sampler cached ratio, then to unknown.
  const samplerRatio = sampler?.getRatio();
  if (samplerRatio !== undefined && samplerRatio > 0) {
    return { ratio: samplerRatio, limit };
  }
  return { ratio: stats.totalTurns > 0 ? undefined : 0, limit };
}

// Contract: maps a context-window usage ratio to an escalating footer line +
// tier so the REPL warns *proactively* as a session approaches the model's
// limit, not only once truncation is already happening. `text` is null for the
// quiet tier (<=50% — no line, keeps short sessions uncluttered). The caller
// maps tier -> palette color: over/near -> error, caution -> warning,
// normal -> dim. Pure and color-free so it is unit-testable without a palette
// or terminal. Thresholds are intentionally hardcoded (not config): 80% =
// approaching, 95% = near, 100%+ = over.
export function formatContextUsage(
  contextPct: number,
  contextLimit: number,
): { tier: ContextTier; text: string | null } {
  const pct = Math.round(contextPct * 100);
  const limitStr = formatTokens(contextLimit);
  if (contextPct >= 1.0) {
    const overByTok = Math.round((contextPct - 1.0) * contextLimit);
    const limitK = Math.round(contextLimit / 1000);
    return {
      tier: 'over',
      text: `  context OVER ${limitK}k tokens by ~${formatTokens(overByTok)} tokens — model output may be silently truncated`,
    };
  }
  if (contextPct >= 0.95) {
    return {
      tier: 'near',
      text: `  context ${pct}% used of ${limitStr} — near limit; output may soon truncate (consider /clear or a fresh session)`,
    };
  }
  if (contextPct >= 0.8) {
    return { tier: 'caution', text: `  context ${pct}% used of ${limitStr} — approaching limit` };
  }
  if (contextPct > 0.5) {
    return { tier: 'normal', text: `  context ${pct}% used of ${limitStr}` };
  }
  return { tier: 'quiet', text: null };
}

export function printTurnFooter(
  meta: { durationMs?: number; totalCostUsd?: number; usage?: Record<string, unknown> } | undefined,
  stats: SessionStats,
  // Optional compositor-aware writer (Stage 3e). When `runTurn` calls
  // this between `disposeRendererOnce()` and the finally block, the
  // borrowed compositor is still armed — a raw `console.log` would
  // corrupt log-update's line tracker and strand the verdict/footer
  // above the live overlay. Defaults to console.log for direct callers
  // that don't have a compositor lifecycle (tests, standalone).
  write: (line: string) => void = console.log,
  // Optional sampler: when present, footerContextRatio uses sampler.getDetail().limit
  // as the auth-aware denominator so ChatGPT-OAuth sessions with a >272K window
  // never trigger the spurious 'over' tier from dividing by the API-key limit.
  sampler?: ContextSampler,
): void {
  if (!meta) return;
  const parts: string[] = [];
  if (meta.durationMs) parts.push(formatDuration(meta.durationMs));
  const inTok = Number(meta.usage?.['input_tokens'] ?? 0);
  const outTok = Number(meta.usage?.['output_tokens'] ?? 0);
  parts.push(...costTokenParts({
    costUsd: meta.totalCostUsd,
    tokens: inTok + outTok,
    includeZeroCost: meta.totalCostUsd !== undefined,
  }));
  if (parts.length > 0) {
    write(palette.dim('   ◦ ' + parts.join('  ·  ')));
  }
  const { ratio: contextPct, limit: contextLimit } = footerContextRatio(stats, sampler);
  const usage = formatContextUsage(contextPct ?? 0, contextLimit);
  if (usage.text !== null) {
    // Escalation is by severity/color, not by suppression: the footer already
    // renders once per turn, so a single tier-colored line per turn is the
    // expected cadence (no cross-turn tier tracking needed).
    const colorFn =
      usage.tier === 'over' || usage.tier === 'near'
        ? palette.error
        : usage.tier === 'caution'
          ? palette.warning
          : palette.dim;
    write(colorFn(usage.text));
  }
  // Subscription quota, same cadence and tone mapping as the context line above.
  // Ordered AFTER it deliberately: context is the constraint on THIS turn, quota
  // is the constraint on the next hour — nearest deadline reads first. Silent
  // below 80% (the status-line indicator covers that range ambiently) and silent
  // forever under API-key auth, where the quota headers never arrive.
  // The park-and-resume promise is conditional on the real retry configuration
  // (see capNote, quota-footer.ts), so the flag is read rather than assumed.
  // Via the memoized-tier resolver, NOT loadConfig(): the latter re-installs
  // process-global slot bindings on every call, disqualifying it for a
  // per-turn display read.
  const quota = formatQuotaUsage(
    quotaWindowsFromRecord(readUsageRecord(ANTHROPIC_OAUTH.provider, ANTHROPIC_OAUTH.account))
    ?? quotaWindowsFromSnapshot(getQuotaSnapshot()), new Date(), {
    autoResume: resolveAutoResumeOnUsageLimit(),
  });
  if (quota.text !== null) {
    const quotaColorFn =
      quota.tier === 'over' || quota.tier === 'near'
        ? palette.error
        : quota.tier === 'caution'
          ? palette.warning
          : palette.dim;
    write(quotaColorFn(quota.text));
  }
  write('');
}

/**
 * Emit the turn-boundary separator — a dim horizontal rule that visually
 * divides adjacent conversation turns in the REPL scrollback.
 *
 * Invariant (TUI rhythm contract): this separator is trailing-owned. It is
 * called AFTER `printTurnFooter` (which ends with its own trailing blank),
 * so the visual order is:
 *   …footer content…
 *   (footer trailing blank emitted by printTurnFooter)
 *   ────────────── (this rule, the last element of the turn)
 *   (pre-arm blank at turn start — leading-owned per tui-rhythm.md)
 *
 * Guards:
 * - Feature gate: `AFK_TURN_SEPARATOR !== '0'` (ON by default).
 * - TTY gate: non-TTY callers (`afk chat`, piped output) receive nothing —
 *   rule characters in a pipe corrupt downstream tooling.
 *
 * @param write  - Compositor-aware line writer (same one passed to printTurnFooter).
 * @param stdout - Stream used for TTY detection. Pass `process.stdout` for
 *   production; inject a spy stream in tests.
 */
export function printTurnSeparator(
  write: (line: string) => void,
  stdout: { isTTY?: boolean } = process.stdout,
): void {
  if (!detectTurnSeparator() || !stdout.isTTY) return;
  write(divider());
}
