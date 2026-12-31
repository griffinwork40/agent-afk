/**
 * Zod runtime schemas for trace event payloads.
 *
 * The TypeScript types in {@link ./types} are the canonical shape; this
 * module mirrors them as Zod schemas so:
 *
 *   1. The writer can validate event input at the boundary, catching
 *      shape drift before it lands on disk.
 *   2. Readers (`afk show`, `afk tail`, future replay tools) can parse
 *      a JSONL file from an older runtime version and reject malformed
 *      lines without crashing.
 *
 * The schemas are exported individually for granular use, and as a single
 * `TraceEventSchema` discriminated union for whole-event validation.
 *
 * @module agent/trace/events
 */

import { z } from 'zod';
import {
  BackgroundAgentCancelledPayloadSchema,
  BackgroundAgentCompletedPayloadSchema,
  BackgroundAgentDeliveredPayloadSchema,
  BackgroundAgentFailedPayloadSchema,
  BackgroundAgentJoinedPayloadSchema,
  BackgroundAgentStartedPayloadSchema,
} from './background-agent-schema.js';
import { BrowserEventPayloadSchema } from './events.browser.js';
import { DesktopEventPayloadSchema } from './events.desktop.js';
import { SessionBillingSchema } from './events.billing.js';
import { CompactionPayloadInputSchema, CompactionPayloadPersistedSchema } from './events.compaction.js';
import { SessionPhasePayloadSchema } from './events.session-phase.js';
import { ToolFailureClassSchema, SubagentLifecyclePayloadSchema } from './events.subagent-lifecycle.js';
import { RISK_CATEGORIES } from '../risk-classifier.js';

export {
  BackgroundAgentCancelledPayloadSchema,
  BackgroundAgentCompletedPayloadSchema,
  BackgroundAgentDeliveredPayloadSchema,
  BackgroundAgentFailedPayloadSchema,
  BackgroundAgentJoinedPayloadSchema,
  BackgroundAgentStartedPayloadSchema,
} from './background-agent-schema.js';
export {
  ToolFailureClassSchema,
  SubagentStartedPayloadSchema,
  SubagentSucceededPayloadSchema,
  SubagentFailedPayloadSchema,
  SubagentCancelledPayloadSchema,
  SubagentLifecyclePayloadSchema,
} from './events.subagent-lifecycle.js';
export {
  BrowserEventToolSchema,
  BrowserActActionSchema,
  BrowserEventTargetSchema,
  BrowserEventPayloadSchema,
} from './events.browser.js';
export { DesktopEventToolSchema, DesktopEventPayloadSchema } from './events.desktop.js';
export {
  CompactionTriggerSchema,
  CompactionSidecarRefSchema,
  CompactionPayloadInputSchema,
  CompactionPayloadPersistedSchema,
} from './events.compaction.js';
export { SessionPhaseNameSchema, SessionPhasePayloadSchema } from './events.session-phase.js';

// ---------------------------------------------------------------------------
// tool_call
// ---------------------------------------------------------------------------

export const ToolCallStartedPayloadSchema = z.object({
  phase: z.literal('started'),
  toolUseId: z.string(),
  name: z.string(),
  inputBytes: z.number().int().nonnegative(),
  /** Optional for backward compat: traces recorded before this field was
   *  added lack it. New traces always produce it (SHA-256 hex = 64 chars). */
  argsFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** SHA-256 of the normalized resource id (path without offset/limit). Resource-bearing tools only. */
  resourceFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  subagentId: z.string().optional(),
});

export const ToolCallCompletedPayloadSchema = z.object({
  phase: z.literal('completed'),
  toolUseId: z.string(),
  name: z.string(),
  resultBytes: z.number().int().nonnegative(),
  isError: z.boolean(),
  truncated: z.boolean(),
  durationMs: z.number().nonnegative(),
  /** True when this result carries a subagent's capped/stream-cut partial
   *  answer. Mirrors `ToolResult.incomplete`. Absent otherwise. */
  incomplete: z.boolean().optional(),
  /** The subagent stopReason that produced `incomplete: true`. Present only
   *  alongside `incomplete: true`; absent otherwise. */
  incompleteReason: z.string().optional(),
  /** Set when the event was produced by the repeat-loop circuit breaker. */
  circuitBreaker: z.boolean().optional(),
  /** Coarse failure classification when `isError` is true. Absent otherwise. */
  failureClass: ToolFailureClassSchema.optional(),
  /** Concurrency-batch membership (1-based index + total size). `batchSize > 1`
   *  ⇒ ran in a parallel wave; `=== 1` ⇒ ran alone. Absent on the single-tool
   *  `execute()` path and on blocked/short-circuited calls. */
  batchIndex: z.number().int().positive().optional(),
  batchSize: z.number().int().positive().optional(),
  subagentId: z.string().optional(),
  /** First ≤200 code points of error text (redacted; all C0/DEL/C1 control
   *  characters collapsed to spaces). Present only when `isError` is true and
   *  the content string is non-empty. Old traces that lack this field continue
   *  to validate. See `ERROR_HEAD_CAP` / `buildErrorHead` in
   *  src/agent/providers/shared/tool-call-trace.ts for the exact build logic. */
  errorHead: z.string().optional(),
});

export const ToolCallPayloadSchema = z.discriminatedUnion('phase', [
  ToolCallStartedPayloadSchema,
  ToolCallCompletedPayloadSchema,
]);

// ---------------------------------------------------------------------------
// hook_decision
// ---------------------------------------------------------------------------

export const HookEventNameSchema = z.enum([
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'SubagentStart',
  'SubagentStop',
]);

export const HookDecisionPayloadSchema = z.object({
  hookEvent: HookEventNameSchema,
  // Invariant: `decision` is absent on the wire for the pass-through case —
  // the writer sets it to `undefined`, and JSON.stringify drops undefined-valued
  // keys, so a persisted line has no `decision` key at all. `.optional()` (not a
  // `z.undefined()` union member) is required: zod ≥4.4 treats a union-with-undefined
  // field as nonoptional and rejects a MISSING key, which silently invalidated
  // every pass-through hook_decision line in `afk improve scan`.
  decision: z.union([z.literal('block'), z.literal('approve')]).optional(),
  reason: z.string().optional(),
  blockedTool: z.string().optional(),
  /** Present when the decision was made inside a fork; absent at top level. */
  subagentId: z.string().optional(),
  injectedContextBytes: z.number().int().nonnegative().optional(),
  /** Set only by the AFK high-risk approval gate. Wall-clock ms from gate entry to decision. */
  durationMs: z.number().nonnegative().optional(),
  /**
   * Legacy: written only by the removed AFK high-risk approval gate. Nothing
   * writes it now; kept so traces recorded before the removal still parse.
   */
  approvalOutcome: z
    .enum(['carve-out', 'approved', 'denied', 'unrecognised', 'timeout', 'decline', 'cancel', 'hard-block'])
    .optional(),
  /**
   * Named risk category from the classifier (#3900). Set by the AFK mode gate
   * on every PreToolUse verdict. Absent on other hook events and pre-#3900 traces.
   */
  riskCategory: z.enum(RISK_CATEGORIES).optional(),
  /**
   * Stable rule identifier for the hook that emitted this decision (#3849).
   * Present when the emitting hook sets a `ruleId` on its result — e.g.
   * `'readonly-bash.pipe-to-shell'`, `'write-roots.outside'`,
   * `'bash-restriction.restricted-path'`, `'afk-gate.release-boundary'`.
   * Absent on pre-#3849 traces and untagged pass-through events.
   *
   * Consumers: the `afk insights` guardrail panel uses this field to produce
   * per-rule block counts. Writers set it via the `ruleId` field on the hook
   * result object returned from a `PreToolUse` or `PostToolUse` handler.
   */
  ruleId: z.string().max(128).optional(),
});

/** Mirrors `HookSummaryPayload` in ./types (see ./hook-tally.ts). */
export const HookSummaryPayloadSchema = z.object({
  scope: z.literal('root-session-including-subagents'),
  counts: z.record(z.string(), z.record(z.string(), z.number().int().nonnegative())),
  written: z.number().int().nonnegative(),
  suppressed: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------
// background_agent
// ---------------------------------------------------------------------------

export const BackgroundAgentPayloadSchema = z.discriminatedUnion('transition', [
  BackgroundAgentStartedPayloadSchema,
  BackgroundAgentCompletedPayloadSchema,
  BackgroundAgentFailedPayloadSchema,
  BackgroundAgentCancelledPayloadSchema,
  BackgroundAgentJoinedPayloadSchema,
  BackgroundAgentDeliveredPayloadSchema,
]);

// ---------------------------------------------------------------------------
// budget
// ---------------------------------------------------------------------------

export const BudgetPayloadSchema = z.object({
  kind: z.literal('monetary'),
  /** Optional for backward compat: budget events written before subKind was
   *  added had no subKind field. They were only ever emitted at the 100% hard-
   *  stop crossing, so a missing value defaults to `'stop'`. New events always
   *  supply an explicit subKind. */
  subKind: z.enum(['warning', 'stop']).default('stop'),
  runningCostUsd: z.number().nonnegative(),
  maxBudgetUsd: z.number().nonnegative(),
  lastTurnCostUsd: z.number().nonnegative(),
});

// ---------------------------------------------------------------------------
// abort
// ---------------------------------------------------------------------------

export const AbortOriginSchema = z.enum([
  'user_signal',
  'cascade',
  'timeout',
  'budget',
  'hook_block',
]);

export const AbortPayloadSchema = z.object({
  origin: AbortOriginSchema,
  cascadedTo: z.array(z.string()).readonly(),
  reason: z.string().optional(),
});

// ---------------------------------------------------------------------------
// closure
// ---------------------------------------------------------------------------

export const ClosureReasonSchema = z.enum([
  'model_end_turn',
  'truncated',
  'iteration_cap',
  'abort',
  'timeout',
  'budget_exceeded',
  'hook_blocked',
  'max_turns_exceeded',
]);

export const ClosurePayloadSchema = z.object({
  reason: ClosureReasonSchema,
  finalTurnCount: z.number().int().nonnegative(),
  finalCostUsd: z.number().nonnegative(),
  // Subscription-overage share of finalCostUsd (#4883). Optional + back-compat.
  overageCostUsd: z.number().nonnegative().optional(),
  overageRequests: z.number().int().nonnegative().optional(),
  finalTokens: z.object({
    input: z.number().int().nonnegative().optional(),
    output: z.number().int().nonnegative().optional(),
    cacheRead: z.number().int().nonnegative().optional(),
    cacheCreation: z.number().int().nonnegative().optional(),
  }),
  lastStopReason: z.string().optional(),
  // Actionable recovery hint for an anomalous closure (closure-anomaly
  // guardrail, `session/closure-guidance.ts`). Optional + back-compat: older
  // traces and benign closes simply omit it.
  guidance: z.string().optional(),
  // Present on child (forked) sessions only; absent on the root session.
  // Allows readers to filter out child closures when deriving the root facet
  // (#3883). Optional + back-compat: older traces simply omit it.
  subagentId: z.string().optional(),
});

// ---------------------------------------------------------------------------
// claim
// ---------------------------------------------------------------------------

export const ClaimPayloadSchema = z.object({
  source: z.string(),
  assertion: z.string(),
  evidence: z.array(z.string()).readonly(),
  confidence: z.number().min(0).max(1),
  dissent: z.string().optional(),
});

// ---------------------------------------------------------------------------
// queued_user_message
// ---------------------------------------------------------------------------

export const QueuedUserMessagePayloadSchema = z.object({
  jobId: z.string(),
  subagentId: z.string(),
  byteLength: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------
// peer_message
// ---------------------------------------------------------------------------

export const PeerMessagePayloadSchema = z.object({
  // 'delivered' is a legacy value (pre-#2810); retained for backward-compatible deserialization of historical traces.
  action: z.enum(['sent', 'claimed', 'injected', 'delivered', 'held', 'refused', 'dropped', 'reclaimed']),
  messageId: z.string().optional(),
  peer: z.string(),
  bytes: z.number().int().nonnegative(),
  reason: z.string().optional(),
  // Present only for action:'held' + reason:'corrupt'; allows correlation of
  // repeated quarantine events by filename when no parseable envelope exists.
  file: z.string().optional(),
});

// ---------------------------------------------------------------------------
// session_sealed
// ---------------------------------------------------------------------------

export const SessionSealedPayloadSchema = z.object({
  status: z.enum(['succeeded', 'failed', 'cancelled']),
  finalCostUsd: z.number().nonnegative(),
  finalTurnCount: z.number().int().nonnegative(),
  closedAt: z.string().datetime(),
  incomplete: z.boolean().optional(),
  subagentCount: z.number().int().nonnegative().optional(),
  subagentTokens: z
    .object({
      input: z.number().int().nonnegative().optional(),
      output: z.number().int().nonnegative().optional(),
      cacheRead: z.number().int().nonnegative().optional(),
      cacheCreation: z.number().int().nonnegative().optional(),
    })
    .optional(),
  subagentCostUsd: z.number().nonnegative().optional(),
  billing: SessionBillingSchema.optional(),
});

// ---------------------------------------------------------------------------
// Whole-event discriminated unions
// ---------------------------------------------------------------------------

/** Validates what an emission site passes to the writer. The writer
 *  internally swaps the compaction payload for the persisted form. */
export const TraceEventInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tool_call'), payload: ToolCallPayloadSchema }),
  z.object({ kind: z.literal('hook_decision'), payload: HookDecisionPayloadSchema }),
  z.object({ kind: z.literal('hook_summary'), payload: HookSummaryPayloadSchema }),
  z.object({
    kind: z.literal('subagent_lifecycle'),
    payload: SubagentLifecyclePayloadSchema,
  }),
  z.object({
    kind: z.literal('background_agent'),
    payload: BackgroundAgentPayloadSchema,
  }),
  z.object({ kind: z.literal('budget'), payload: BudgetPayloadSchema }),
  z.object({ kind: z.literal('abort'), payload: AbortPayloadSchema }),
  z.object({ kind: z.literal('compaction'), payload: CompactionPayloadInputSchema }),
  z.object({ kind: z.literal('closure'), payload: ClosurePayloadSchema }),
  z.object({ kind: z.literal('claim'), payload: ClaimPayloadSchema }),
  z.object({ kind: z.literal('browser_event'), payload: BrowserEventPayloadSchema }),
  z.object({ kind: z.literal('desktop_event'), payload: DesktopEventPayloadSchema }),
  z.object({ kind: z.literal('queued_user_message'), payload: QueuedUserMessagePayloadSchema }),
  z.object({ kind: z.literal('peer_message'), payload: PeerMessagePayloadSchema }),
  z.object({ kind: z.literal('session_phase'), payload: SessionPhasePayloadSchema }),
]);

/** Validates a persisted trace event (what readers parse from JSONL). */
export const TraceEventSchema = z.discriminatedUnion('kind', [
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('tool_call'),
    payload: ToolCallPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('hook_decision'),
    payload: HookDecisionPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('hook_summary'),
    payload: HookSummaryPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('subagent_lifecycle'),
    payload: SubagentLifecyclePayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('background_agent'),
    payload: BackgroundAgentPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('budget'),
    payload: BudgetPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('abort'),
    payload: AbortPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('compaction'),
    payload: CompactionPayloadPersistedSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('closure'),
    payload: ClosurePayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('claim'),
    payload: ClaimPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('browser_event'),
    payload: BrowserEventPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('desktop_event'),
    payload: DesktopEventPayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('queued_user_message'),
    payload: QueuedUserMessagePayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('peer_message'),
    payload: PeerMessagePayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('session_phase'),
    payload: SessionPhasePayloadSchema,
  }),
  z.object({
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    kind: z.literal('session_sealed'),
    payload: SessionSealedPayloadSchema,
  }),
]);
