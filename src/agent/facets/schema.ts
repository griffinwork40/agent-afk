/**
 * SessionFacet — the canonical, consumer-facing projection of an AFK session.
 *
 * A facet is a structured summary derived from a persisted `StoredSession`
 * (~/.afk/state/sessions/<id>.json). Downstream consumers (evals, debug views,
 * improvement loops) read facets instead of raw session
 * internals, so the session-store shape can evolve without breaking them.
 *
 * Two schemas live here:
 *   - StoredSessionInputSchema — the SUBSET of the persisted session this
 *     module reads. Defined locally (not imported from src/cli/session-store)
 *     to honour the layering invariant: src/agent/ must never import src/cli/.
 *     `.passthrough()` keeps unknown fields rather than stripping them.
 *   - SessionFacetSchema — the derived, validated output object.
 *
 * Field tiers (see derive.ts): MECHANICAL fields (tool_counts, tool_errors,
 * tool_errors_total, durations, world_changes) are computed exactly from the
 * session; SEMANTIC fields (goal_categories, brief_summary, outcome,
 * outcome_source, primary_success) are heuristic and enrichable later — kept
 * honest, never fabricated. `outcome` now uses the shared parseTerminalState()
 * parser from `src/agent/outcomes/terminal-state.ts` (v7, #2777).
 */

import { z } from 'zod';

/**
 * Bump when the facet shape or derivation changes — invalidates caches.
 *
 * v7 (#2777): added `outcome_source`, `tool_errors_total`, and required
 * nullable `yield_tracking.pr_url`; added `'unknown'` to FacetOutcomeSchema;
 * replaced inline TERMINAL_STATE_RE in derive.ts with the shared
 * parseTerminalState() parser; yield_tracking carry-forward on re-derive in
 * store.ts. Public consumers should filter on `facet_version >= 7` and inspect
 * `outcome_source`; headingless sessions now derive `outcome: 'unknown'`, and
 * single-line `**Done** — text` is no longer a terminal-state heading.
 *
 * v8 (#2970): added `compose_partial_nodes`, the number of compose CALLS in
 * which at least one node succeeded with a partial result (soft-deadline
 * wind-down, tool-use cap). Omitted when zero. Also added
 * `incomplete?: boolean` to `ToolEventInputSchema` so the sidecar path
 * carries the signal. On `facet_version >= 8` an absent field means zero.
 *
 * v9 (#2978): added `compose_partial_node_count`, the number of partial NODES
 * summed across compose calls (`compose_partial_nodes` keeps counting calls).
 * Omitted when zero. Also added `partialNodeCount?: number` to
 * `ToolEventInputSchema`; journal `tool_result` blocks now persist
 * `incomplete`, so journal-derived facets see the partial signal too.
 *
 * v10 (#2798): added `outcome_downgrade_reason` — when a self-reported
 * `fully_achieved` (Done) is downgraded to `partially_achieved`, this field
 * records the first matching signal that triggered the downgrade:
 * `'deferred_items'` (Done block has a non-empty Deferred bullet),
 * `'no_corroborating_evidence'` (Done with no world mutations and no evidence
 * bullet), or `'compose_partial_nodes'` (at least one compose call wound down
 * partial). Omitted when no downgrade occurred. Consumers on
 * `facet_version >= 10` can use `outcome_downgrade_reason` to distinguish a
 * genuine Done from a self-report that was downgraded.
 *
 * v11 (#2798 cont.): added two trace-backed downgrade reasons:
 * `'budget_exceeded_closure'` (session ended because a monetary budget ceiling
 * was reached), `'iteration_cap_closure'` (session ended because the tool-use
 * round cap fired), `'truncated_closure'` (last model turn was cut off by the
 * output-token ceiling), and `'subagent_budget_exhaustion'` (at least one
 * forked subagent hit its tool-round budget and wound down before finishing
 * naturally). All four require trace data; absence of trace means no signal.
 * Stores plumb these signals through `DeriveOptions.traceSignals`.
 *
 * v12 (#3182): `patch_apply` counted as a file write in world_changes /
 * no_corroborating_evidence check (skip on isError or dry_run); common
 * external-effects bash commands (`git push`, `gh pr create`, `gh pr merge`,
 * `npm publish`, `pnpm publish`) now count as corroboration (skip on
 * isError). `extractRawToolInput` persists a bounded `changes_paths`
 * projection for `patch_apply` so evidence-path collection works in
 * production.
 *
 * v13 (#3879): `token_breakdown.total_cost_usd` and `subagent_cost_usd` added
 * from the witness trace, so session cost includes subagent spend.
 * `cost_usd` is unchanged and documented as root-only.
 *
 * v14 (#4645): added optional `surface` field — a first-class structural copy
 * of the sidecar `source` field. Downstream consumers (episode daemon gate,
 * surface-aware filtering) can use a structural predicate on `surface` instead
 * of a separate sidecar read. Values mirror `source`; absent on old cached
 * facets (treat as `'cli'` on `facet_version < 14`).
 *
 * v15 (#4896): derivation only, no field added or removed. A REPL session
 * that runs `/clear` writes one root closure per cycle, so the LAST root
 * closure now decides `traceClosureReason`, and
 * `token_breakdown.subagent_cost_usd` no longer absorbs the cost of earlier
 * root REPL cycles.
 *
 * v16 (#4912): derivation only, no field added or removed.
 * `token_breakdown.subagent_cost_usd` no longer counts closed root REPL cycles
 * as subagent spend when the process crashed (backstop seal), and
 * `total_cost_usd` no longer counts the last root cycle twice when a child
 * closure lands after the root's final closure.
 *
 * v17 (#6020): derivation only, no field added or removed. `underlying_goal`
 * and `first_prompt` hold the whole first prompt; earlier versions silently
 * cut both at 1,000 characters.
 */
export const FACET_VERSION = 17;

// ---------------------------------------------------------------------------
// Input: the subset of StoredSession the deriver reads (local, layering-safe)
// ---------------------------------------------------------------------------

export const ToolEventInputSchema = z
  .object({
    toolName: z.string(),
    toolUseId: z.string().optional(),
    input: z.string().optional(),
    /** Raw JSON-serialized tool input — populated by the CLI session writer for exact field extraction. */
    inputRaw: z.string().optional(),
    result: z.string().optional(),
    isError: z.boolean().optional(),
    /**
     * `true` when this tool result is a subagent's partial answer (e.g.
     * soft-deadline wind-down or tool-use cap on a compose node). Written since
     * #2970; absent on older session records.
     */
    incomplete: z.boolean().optional(),
    /**
     * Compose only: number of DAG nodes that wound down partial in this call.
     * Present only alongside `incomplete: true`. Written since #2978.
     */
    partialNodeCount: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export const TurnInputSchema = z
  .object({
    user: z.string().default(''),
    assistant: z.string().default(''),
    timestamp: z.number().optional(),
    toolEvents: z.array(ToolEventInputSchema).optional(),
  })
  .passthrough();

export const StoredSessionInputSchema = z
  .object({
    sessionId: z.string().optional(),
    name: z.string().optional(),
    source: z.enum(['cli', 'telegram', 'web', 'daemon']).optional(),
    telegramChatId: z.number().optional(),
    model: z.string(),
    startedAt: z.number(),
    savedAt: z.number(),
    endedAt: z.number().optional(),
    exitReason: z.enum(['sigint', 'sigterm', 'sighup', 'exit-command', 'eof']).optional(),
    totalTurns: z.number(),
    totalCostUsd: z.number().optional(),
    totalTokens: z.number().optional(),
    totalDurationMs: z.number().optional(),
    turns: z.array(TurnInputSchema).default([]),
    forkedFrom: z.string().optional(),
    forkedAt: z.number().optional(),
  })
  .passthrough();

export type StoredSessionInput = z.infer<typeof StoredSessionInputSchema>;
export type ToolEventInput = z.infer<typeof ToolEventInputSchema>;

// ---------------------------------------------------------------------------
// Output: the derived SessionFacet
// ---------------------------------------------------------------------------

export const FacetOutcomeSchema = z.enum([
  'fully_achieved',
  'partially_achieved',
  'not_achieved',
  'aborted',
  /**
   * 'unknown': the last assistant message is non-empty but carries no
   * recognizable terminal-state heading. Added in v7 (#2777) — replaces the
   * prior implicit fall-through to 'fully_achieved' for headingless sessions.
   * Note: the single-line `**Done** — text` form is also not a valid heading
   * and resolves to 'unknown' (#2797).
   */
  'unknown',
]);
export type FacetOutcome = z.infer<typeof FacetOutcomeSchema>;

/**
 * How the facet's `outcome` field was determined.
 *
 * - `'terminal_state'`: outcome was read from a Done/Blocked/Asking/Interrupted
 *   heading found in the last non-empty assistant message.
 * - `'structural'`: outcome was determined by structural rules — zero turns
 *   (aborted) or empty last assistant message (partially_achieved).
 * - `'none'`: the last assistant message was non-empty but carried no
 *   recognizable terminal-state heading (outcome = 'unknown').
 *
 * Added in v7 (#2777).
 */
export const FacetOutcomeSourceSchema = z.enum(['terminal_state', 'structural', 'none']);
export type FacetOutcomeSource = z.infer<typeof FacetOutcomeSourceSchema>;

/**
 * Why a self-reported `fully_achieved` (Done heading) was downgraded to
 * `partially_achieved`. Added in v10 (#2798); extended in v11 with four
 * trace-backed reasons.
 *
 * Sidecar-derived (always available, v10+):
 * - `'deferred_items'`: the Done block's "Deferred / pending" bullet was
 *   non-empty — the agent admitted leaving work behind.
 * - `'no_corroborating_evidence'`: Done with no world mutations (no file
 *   writes, edits, or commits) and no evidence bullet in the Done block —
 *   the agent claimed success but the session has no observable side-effects.
 * - `'compose_partial_nodes'`: at least one compose call wound down partial
 *   (soft-deadline or tool-use-iteration cap) and the session still declared
 *   Done — some parallel work may be incomplete.
 *
 * Trace-backed (v11+; absent when no trace is available):
 * - `'budget_exceeded_closure'`: the session's trace `closure` event carries
 *   `reason: 'budget_exceeded'` — the monetary budget ceiling was hit before
 *   natural completion.
 * - `'iteration_cap_closure'`: `closure.reason === 'iteration_cap'` — the
 *   top-level tool-use round cap fired; the agent was wound down before
 *   finishing.
 * - `'truncated_closure'`: `closure.reason === 'truncated'` — the last model
 *   turn was cut off by the output-token ceiling, so the final message may be
 *   incomplete.
 * - `'subagent_budget_exhaustion'`: at least one forked subagent's
 *   `subagent_lifecycle.succeeded` trace event carried
 *   `stopReason === 'tool_use_loop_capped'`, meaning a child was wound down
 *   before it could finish naturally.
 *
 * Priority order (checked in derive.ts): deferred_items >
 * no_corroborating_evidence > compose_partial_nodes > budget_exceeded_closure >
 * iteration_cap_closure > truncated_closure > subagent_budget_exhaustion.
 *
 * Omitted when the outcome was not downgraded (i.e. the session did not
 * start as `fully_achieved`, or no downgrade signal fired).
 */
export const FacetOutcomeDowngradeReasonSchema = z.enum([
  'deferred_items',
  'no_corroborating_evidence',
  'compose_partial_nodes',
  'budget_exceeded_closure',
  'iteration_cap_closure',
  'truncated_closure',
  'subagent_budget_exhaustion',
]);
export type FacetOutcomeDowngradeReason = z.infer<typeof FacetOutcomeDowngradeReasonSchema>;

/**
 * Whether the transcripts of any subagents this session spawned are separately
 * persisted. In AFK they are NOT (forked subagent sessions never call
 * saveSession), so facets reconstruct subagent *invocations* from the parent's
 * tool events and stamp this 'not_persisted'. See derive.ts.
 */
export const SubagentPersistenceSchema = z.enum([
  'not_persisted',
  'persisted',
  'unknown',
]);

export const SubagentInvocationSchema = z.object({
  /** Dispatch tool: 'agent' | 'compose' | 'skill'. */
  tool: z.string(),
  /** Best-effort label: id_prefix (agent), skill name (skill), or 'compose'. */
  label: z.string().optional(),
});

export const WorldChangesSchema = z.object({
  files_written: z.number().int(),
  files_edited: z.number().int(),
  bash_commands: z.number().int(),
  commits: z.number().int(),
  /** True if the session performed any state-mutating action. */
  mutated: z.boolean(),
});

/**
 * Token and cost breakdown for a session (populated when session.totalCostUsd is present).
 *
 * Contract: cost_usd is always present when token_breakdown is included.
 * input/output/cache_read/cache_creation are omitted rather than zero-filled
 * because StoredSession only carries totalTokens (a scalar sum); per-direction
 * counts are not available from the persisted session shape and zero-filling
 * would imply they are real measurements.
 */
export const TokenBreakdownSchema = z.object({
  input: z.number().optional(),
  output: z.number().optional(),
  cache_read: z.number().optional(),
  cache_creation: z.number().optional(),
  /** Root-only cost from the session sidecar (back-compat; see #3879). */
  cost_usd: z.number(),
  /** Root + every subagent, from the witness trace (`agent/trace/cost.ts`). */
  total_cost_usd: z.number().optional(),
  /** `total_cost_usd` minus the root's cost. */
  subagent_cost_usd: z.number().optional(),
});
export type TokenBreakdown = z.infer<typeof TokenBreakdownSchema>;

/**
 * Parallel dispatch ratio — measures how often the model chose to issue
 * multiple tool calls in a single assistant turn ("parallel dispatch") vs.
 * issuing them one at a time.
 *
 * Derivation: the session sidecar groups all tool calls emitted in one
 * assistant turn under a single TurnRecord.toolEvents array. A turn is
 * "parallel" when it contains more than one deduplicated tool call (i.e.
 * the model returned multiple tool_use blocks at once). The ratio is:
 *
 *   parallel_tool_calls / total_tool_calls
 *
 * where `parallel_tool_calls` is the count of tool calls that belong to turns
 * with >1 call, and `total_tool_calls` is the total deduplicated call count.
 *
 * `ratio` is null when there are no tool calls (avoids 0/0).
 *
 * This metric enables before/after comparison of parallel-first prompt changes
 * (e.g. #1676): a higher ratio means the model more often batched tool calls.
 * Historical sidecars can be retroactively scored because the per-turn grouping
 * is already captured in the sidecar format.
 */
export const ParallelDispatchStatsSchema = z.object({
  /** Total deduplicated tool calls across all turns. */
  total_tool_calls: z.number().int(),
  /** Tool calls that belong to turns with more than one call (parallel turns). */
  parallel_tool_calls: z.number().int(),
  /** Number of turns that had more than one tool call (parallel turns). */
  parallel_turns: z.number().int(),
  /** Total turns that had at least one tool call. */
  tool_turns: z.number().int(),
  /**
   * Fraction of tool calls that occurred in a parallel turn.
   * Null when total_tool_calls === 0 (no tool calls to measure).
   */
  ratio: z.number().nullable(),
});
export type ParallelDispatchStats = z.infer<typeof ParallelDispatchStatsSchema>;

/**
 * Session yield tracking — records whether a top-level implementation session
 * produced a GitHub PR and whether that PR was subsequently merged.
 *
 * Fields:
 *   - `is_scheduled_session`: true when the session was launched by the daemon
 *     (source === 'daemon'). Scheduled sessions are excluded from the yield
 *     denominator; only human-initiated implementation sessions count.
 *   - `produced_pr`: true when the session produced a PR (detected either
 *     mechanically from `gh pr create` bash output in derive.ts, or by the
 *     async yield probe at teardown); false when none was found; null when
 *     the check could not run (gh unavailable, not a git repo, etc.).
 *     Note: derive.ts only ever sets produced_pr=true (never false); the
 *     yield probe fills in false when no PR is found on the branch.
 *   - `pr_merged`: true when the associated PR's state is MERGED; false when
 *     open or closed-unmerged; null when produced_pr is false or the check
 *     could not run.
 *   - `pr_url`: the GitHub PR URL when `produced_pr` is true and the URL was
 *     found in the `gh pr create` output. Null when not available. Added v7.
 *
 * Derivation: populated by `createFacetSessionEndHook` after session teardown.
 * Pure-derive callers (no I/O) receive null for produced_pr and pr_merged;
 * the hook overwrites the cached facet with real values once the async gh
 * probe completes. When derive.ts detects a `gh pr create` result URL, it
 * sets produced_pr=true and pr_url in the initial derivation.
 */
export const YieldTrackingSchema = z.object({
  /** True when the session was launched by the daemon scheduler. */
  is_scheduled_session: z.boolean(),
  /**
   * True when the session produced a GitHub PR (mechanical or probe-confirmed).
   * Null when the gh probe could not run (no gh CLI, not a git repo, etc.).
   * derive.ts only sets this true when a `gh pr create` URL is detected;
   * the yield probe fills false when no PR is found on the branch.
   */
  produced_pr: z.boolean().nullable(),
  /**
   * True when the associated PR was merged.
   * Null when produced_pr is false or the probe could not run.
   */
  pr_merged: z.boolean().nullable(),
  /**
   * The GitHub PR URL when produced_pr is true and the URL was detected from
   * a `gh pr create` bash result. Null when URL not available.
   * Added v7 (#2777).
   */
  pr_url: z.string().nullable().default(null),
});
export type YieldTracking = z.infer<typeof YieldTrackingSchema>;

/**
 * Per-subagent tool call breakdown (#2461).
 * Populated in the facet when the parent session has a message journal and at
 * least one subagent journal exists. Each entry covers ONE subagent's own
 * tool calls — they are excluded from the parent's `tool_counts` / `tool_errors`.
 */
export const SubagentToolSummarySchema = z.object({
  subagent_id: z.string(),
  tool_calls: z.number().int(),
  tool_errors: z.number().int(),
  tool_counts: z.record(z.string(), z.number()),
  /**
   * GitHub PR URL detected from a `gh pr create` bash result in this subagent's
   * journal. Set only when the subagent itself opened a PR. (#2795 gap 6)
   */
  detected_pr_url: z.string().nullable().optional(),
});
export type SubagentToolSummary = z.infer<typeof SubagentToolSummarySchema>;

export const SessionFacetSchema = z
  .object({
    // provenance & identity
    facet_version: z.number().int(),
    session_id: z.string(),
    source: z.enum(['cli', 'telegram', 'web', 'daemon', 'unknown']),
    /**
     * First-class structural copy of the sidecar `source` field. Added in v14
     * (#4645) so daemon filtering and surface-aware logic can use a structural
     * predicate on the facet rather than a separate sidecar read.
     *
     * Values are a subset of `source`: `'cli' | 'telegram' | 'daemon' | 'web'`
     * (`'unknown'` is excluded because surface is only set when the value is
     * known). Absent on cached facets written before v14 — treat as `'cli'`
     * when `facet_version < 14` and this field is missing.
     */
    surface: z.enum(['cli', 'telegram', 'daemon', 'web']).optional(),
    model: z.string(),
    derived_at: z.string(),
    derived_from: z.literal('afk-session'),
    source_session_path: z.string(),
    source_session_mtime_ms: z.number(),
    subagent_persistence: SubagentPersistenceSchema,

    // timestamps
    start_time: z.string(),
    end_time: z.string(),
    duration_minutes: z.number(),

    // goal / ask
    underlying_goal: z.string(),
    first_prompt: z.string(),
    goal_categories: z.record(z.string(), z.number()),
    session_type: z.string(),
    brief_summary: z.string(),

    // activity: tools / commands / skills / subagents
    total_turns: z.number().int(),
    user_message_count: z.number().int(),
    assistant_message_count: z.number().int(),
    tool_counts: z.record(z.string(), z.number()),
    commands: z.array(z.string()),
    skills: z.array(z.string()),
    subagents: z.array(SubagentInvocationSchema),

    // errors / friction
    tool_errors: z.number().int(),
    /**
     * Total tool errors across the parent session AND all subagents.
     * = tool_errors + sum(subagent_breakdown[].tool_errors).
     * Added v7 (#2777).
     */
    tool_errors_total: z.number().int(),
    tool_error_categories: z.record(z.string(), z.number()),
    friction_counts: z.record(z.string(), z.number()),
    friction_detail: z.string(),
    /**
     * Number of compose CALLS in which at least one node succeeded with a
     * partial result: soft-deadline wind-down, tool-use-iteration cap, or
     * another incomplete stop reason (#2970). Such calls stay `isError: false`.
     * It counts calls, not nodes; see `compose_partial_node_count`. Added in v8
     * and omitted when zero, so on `facet_version >= 8` absence means zero,
     * while on older facets it means "not measured". Optional so old cached
     * facets still validate.
     */
    compose_partial_nodes: z.number().int().nonnegative().optional(),
    /**
     * Number of partial compose NODES, summed across compose calls (#2978).
     * A partial call recorded without a node count (sessions written before
     * #2978) contributes 1, so this is never below `compose_partial_nodes`.
     * Added in v9 and omitted when zero.
     */
    compose_partial_node_count: z.number().int().nonnegative().optional(),

    // outcome / world changes
    outcome: FacetOutcomeSchema,
    /**
     * How the `outcome` field was determined.
     *
     * - `'terminal_state'`: from a Done/Blocked/Asking/Interrupted heading in
     *   the last non-empty assistant message.
     * - `'structural'`: from structural rules — zero turns (aborted) or empty
     *   last assistant message (partially_achieved).
     * - `'none'`: non-empty last assistant with no recognizable heading
     *   (outcome = 'unknown').
     *
     * Added v7 (#2777).
     */
    outcome_source: FacetOutcomeSourceSchema,
    /**
     * Why a self-reported `fully_achieved` (Done heading) was downgraded to
     * `partially_achieved`. Present only when a downgrade occurred. Added v10
     * (#2798). Consumers on `facet_version >= 10` may inspect this to
     * distinguish a genuine Done from a downgraded self-report.
     *
     * Values: `'deferred_items'` | `'no_corroborating_evidence'` |
     * `'compose_partial_nodes'`. See FacetOutcomeDowngradeReasonSchema.
     */
    outcome_downgrade_reason: FacetOutcomeDowngradeReasonSchema.optional(),
    primary_success: z.string(),
    world_changes: WorldChangesSchema,

    // token / cost breakdown (optional; populated when session.totalCostUsd present)
    token_breakdown: TokenBreakdownSchema.optional(),

    // parallel dispatch ratio — measures how often the model batched tool calls (#2015)
    parallel_dispatch: ParallelDispatchStatsSchema,

    // session yield tracking (#2016)
    yield_tracking: YieldTrackingSchema,

    // decisions / evidence (v1-thin; semantic-enrichable)
    decisions: z.array(z.string()),
    evidence_pointers: z.array(z.string()),

    // subagent tool-call breakdown (#2461): excluded from parent tool_counts.
    // Optional: absent when the journal is unavailable or there are no subagents.
    subagent_breakdown: z.array(SubagentToolSummarySchema).optional(),
  })
  .passthrough();

export type SessionFacet = z.infer<typeof SessionFacetSchema>;
export type SubagentInvocation = z.infer<typeof SubagentInvocationSchema>;
export type WorldChanges = z.infer<typeof WorldChangesSchema>;
