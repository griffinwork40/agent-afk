/**
 * Source state management and pure helper functions for StreamRenderer.
 * Exports the data structures and formatting utilities that don't depend on
 * the renderer's internal state machine.
 *
 * @module cli/_lib/stream-renderer-source
 */

import type { ResponseMetadata, ToolResultChunk } from '../../agent/types/message-types.js';
import { ThinkingLane } from '../commands/interactive/thinking-lane.js';
import { formatDuration, formatTokens, formatToolCallStat } from '../format-utils.js';
import { palette } from '../palette.js';

const ORCHESTRATOR_SOURCE_KEY = '__main__';

interface SourceState {
  agentType?: string;
  /** Resolved model string for this subagent source, forwarded from
   * `SubagentProgressMeta.model`. Used by the renderer to color the `◉`
   * glyph by model tier. Absent for the orchestrator source. */
  model?: string;
  /** Synthetic Agent entry's toolUseId, present only for subagent sources. */
  syntheticAgentToolUseId?: string;
  startedAt: number;
  /** Per-source aggregate stats — used to compose the Done summary line. */
  stats: {
    tokens: number;
    /**
     * Authoritative, increment-only tool-use counter. Written exclusively by
     * `tool_use_detail` event handlers, once per unique toolUseId. Never
     * overwritten by progress events. This is the ground-truth count for
     * "how many tools did this agent use."
     */
    toolUses: number;
    /**
     * Per-turn dedup set — tracks toolUseIds already counted toward
     * `toolUses`. Providers (e.g. Anthropic) emit a `pending: true`
     * tool.use.start placeholder while arguments are still streaming,
     * followed by the real (non-pending) start for the SAME toolUseId.
     * Without dedup both events increment `toolUses`, producing a 2×
     * count in the Done summary. We count on FIRST SIGHT of each id,
     * which also works for providers that never emit a pending placeholder.
     * Bounded per-turn (one Set entry per distinct tool call).
     */
    seenToolUseIds: Set<string>;
    /**
     * Advisory field — stores the most recent `event.progress.toolUses` value
     * from the SDK progress event stream. Semantically distinct from `toolUses`:
     * the SDK reports iteration counts, not distinct tool_use_detail events.
     * Stored for potential future diagnostics; never used as an authoritative
     * tool-use count and never overwrites `toolUses`.
     */
    progressReportedToolUses?: number;
  };
  /**
   * Most recent `event.progress.summary` — the provider's per-round headline
   * (`round N: <tool + key arg>`, see anthropic-direct/loop.ts and
   * openai-compatible/query.ts). Stored so the progress banner can name what a
   * subagent is doing while the parent turn is blocked awaiting it; before this
   * field the value was received and discarded, leaving the banner's detail
   * slot frozen for the whole child run.
   *
   * Advisory display data only — never a control input, and never conflated
   * with `stats.toolUses` (round count ≠ distinct tool_use_detail events).
   */
  lastProgressSummary?: string;
  /**
   * Captured content. Orchestrator: used as the markdown source for non-TTY
   * rendering on done. Subagent: the live text-buffer mirrored into the
   * subagent's active TextEntry under its synthetic Agent.
   */
  contentBuffer: string;
  /**
   * Subagent only — the toolUseId of the currently active TextEntry under
   * the synthetic Agent. `undefined` between text blocks (after a tool_use
   * interrupt and before the next content delta arrives).
   */
  currentTextEntryId?: string;
  done: boolean;
  /**
   * Subagent only — set from the child's final message when it reported it
   * could NOT do the task (see `agent/subagent/result.blocked.ts`). Swaps the
   * `✓ Done` row for `⚠ Blocked`.
   */
  blocked?: boolean;
  responseMetadata?: ResponseMetadata;
  errored: boolean;
  /** Timestamp (ms) of the last processed event. Used for pause-annotation staleness detection. */
  lastEventAt: number;
  /** Current pause annotation string if source is stale; undefined while active. */
  pauseAnnotation?: string;
  /**
   * Latch for the dead-zone banner (see stream-renderer-dead-zone.ts). Set when
   * this source crosses into silence past `CHILD_QUIET_MS` and the static
   * `no output (waiting)` clause has been announced; cleared when the child
   * emits again so a later silence re-announces. Without it the checker would
   * mark the banner dirty and flush on every 80ms tick for as long as the child
   * stayed quiet.
   */
  quietBannerAnnounced?: boolean;
  /**
   * Increment-only counter: number of ticks where elapsed > PAUSE_THRESHOLD_MS and
   * source is not yet done/errored. Used by checkStalledEntries for bounded stall
   * detection. At K ticks → soft label; at 2K ticks → auto-settle with synthetic result.
   */
  stalledTicks: number;
  /**
   * Per-source thinking buffer for subagents. Lazy-initialized on the first
   * thinking chunk when `thinkingMode !== 'off'`; absent otherwise so the
   * orchestrator's global lane (held on StreamRenderer) stays the only buffer
   * for the main session. Used by {@link formatDoneSummary} to append a
   * "thought Xs · Ntok" stat to the subagent's Done row.
   */
  thinkingLane?: ThinkingLane;
  /**
   * Orchestrator (main thread) only — wall-clock start of the current thinking
   * phase. Set on the first thinking chunk after a tool/prose boundary and
   * cleared when the phase is sealed into an inline "◆ thought for Xs" line
   * (see `commitThinkingPhase`). Drives per-phase duration for the TTY
   * interleaved-thinking render. Unused on non-TTY, which keeps the cumulative
   * {@link ThinkingLane.collapse} summary.
   */
  thinkingPhaseStartedAt?: number;
}

function freshSourceState(agentType: string | undefined, model?: string): SourceState {
  const state: SourceState = {
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    stats: { tokens: 0, toolUses: 0, seenToolUseIds: new Set<string>() },
    contentBuffer: '',
    done: false,
    errored: false,
    stalledTicks: 0,
  };
  if (agentType !== undefined) state.agentType = agentType;
  if (model !== undefined) state.model = model;
  return state;
}

function syntheticResult(content: string, isError: boolean): ToolResultChunk {
  return {
    type: 'tool_result',
    toolUseId: 'synthetic',
    content,
    isError,
  };
}

function formatDoneSummary(source: SourceState): string {
  const stats: string[] = [];
  // Reads source.stats.toolUses — the increment-only authoritative counter.
  // Never reads progressReportedToolUses (advisory only). Post-2c invariant.
  if (source.stats.toolUses) {
    stats.push(formatToolCallStat(source.stats.toolUses));
  }
  if (source.stats.tokens) stats.push(`${formatTokens(source.stats.tokens)} tokens`);
  const durationMs = source.responseMetadata?.['durationMs'];
  const wallMs = Date.now() - source.startedAt;
  if (typeof durationMs === 'number') {
    stats.push(formatDuration(durationMs));
    // Wall-clock vs API-time disambiguation. When the wall-clock window for
    // this source materially exceeds the provider-reported durationMs (e.g.
    // a 2s model turn that took 5s to render due to queue/dispatch overhead),
    // surface both so the operator doesn't misread "Done (2s)" as the full
    // span. Heuristic: ≥50% delta AND ≥1s absolute gap, to avoid noise on
    // sub-second turns. Renders as `Done (2s · 5s wall)`.
    if (wallMs > durationMs * 1.5 && wallMs - durationMs >= 1000) {
      stats.push(`${formatDuration(wallMs)} wall`);
    }
  }
  if (stats.length === 0 && wallMs > 0) {
    stats.push(formatDuration(wallMs));
  }
  // Thinking summary — appended only when this source captured any thinking
  // chunks (subagent thinkingMode !== 'off'). Renders inline alongside the
  // other stats so the Done row stays one line.
  const thinkingNote = source.thinkingLane?.inlineSummary();
  if (thinkingNote) stats.push(thinkingNote);
  const statsStr = stats.join(' · ');
  // A child that reported Blocked settled `succeeded` but did not do the task.
  if (source.blocked === true) {
    return palette.warning('⚠') + palette.dim(statsStr ? ` Blocked  ${statsStr}` : ' Blocked');
  }
  // C-6: ✓ Done  stats (no parentheses, ✓ prefix in success tone)
  return palette.success('✓') + palette.dim(statsStr ? ` Done  ${statsStr}` : ' Done');
}

export {
  ORCHESTRATOR_SOURCE_KEY,
  type SourceState,
  freshSourceState,
  syntheticResult,
  formatDoneSummary,
};
