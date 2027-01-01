/**
 * Zod schemas for `session_phase` trace payloads, extracted from
 * {@link ./events} to keep that module under the 350-code-line ceiling.
 * Re-exported from `./events` — import from there. The TypeScript
 * `SessionPhaseName` union in {@link ./types} is the canonical list; this
 * enum must mirror it (see session-phase.test.ts parity check).
 *
 * @module agent/trace/events.session-phase
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// session_phase
// ---------------------------------------------------------------------------

export const SessionPhaseNameSchema = z.enum([
  'bootstrap_start',
  'bootstrap_done',
  'session_init_start',
  'session_init_done',
  'mcp_connect_start',
  'mcp_connect_done',
  'mcp_server_start',
  'mcp_server_done',
  'loop_start',
  'loop_end',
  'model_ttfb',
  'model_request_start',
  'model_request_done',
  // Interrupt→halt latency (single event, no paired start). See SessionPhaseName
  // JSDoc in types.ts — carries the ESC→terminal wall-clock in durationMs.
  'interrupt_halt',
  'rate_limit',
  // Client-side TTFB watchdog re-drive — distinct from `rate_limit` (no server
  // throttle, no retry-after). See SessionPhaseName JSDoc in types.ts.
  'ttfb_timeout',
  'usage_limit_pause',
  'usage_limit_resume',
  // Turn-start OAuth account adoption. See SessionPhaseName JSDoc in types.ts.
  'credential_swap',
  // Mid-stream overload (529) exhaustion park/unpark. See SessionPhaseName
  // JSDoc in types.ts — wall-clock bounded, no reset deadline to key on.
  'overload_pause',
  'overload_resume',
  // Transient network-error park. See SessionPhaseName JSDoc in types.session-phase.ts.
  'network_retry_pause',
  'idle_watchdog_fired',
  // A fork's wall-clock ceiling granted a bounded pause extension (see
  // subagent/pause-ceiling.ts). Single event per grant; metadata carries
  // subagentId, grantMs, totalGrantedMs, remainingCapMs, grantCount, and
  // optionally pauseDescription.
  'pause_extension_granted',
  'suspected_loop',
  // Per-session compaction disable (single event, at most once). See
  // SessionPhaseName JSDoc in types.ts — metadata names the wire and cause.
  'compaction_disabled',
  // One bootstrap warning, emitted per-warning at push time (#754). See
  // SessionPhaseName JSDoc in types.ts — metadata carries producer + message.
  'boot_warning',
  // Workspace subscription lifecycle. See SessionPhaseName JSDoc in types.ts.
  'workspace_subscribed',
  'workspace_delivery',
  // Gate-shape telemetry for parallel dispatch (#1924). See SessionPhaseName
  // JSDoc in types.ts — metadata carries safeCount, unsafeCount, parallelGatesMs.
  'gate_shape',
  // Session-identity assignment. See SessionPhaseName JSDoc in types.ts.
  // `sessionId` on the payload carries the provider-issued id; present only
  // on this phase kind. Absent on all older traces — treat absence as unknown.
  'session_id_assigned',
  // Per-image pixel-ceiling guard replacement. See SessionPhaseName JSDoc in
  // types.ts — metadata carries degradedCount, imageCount, threshold,
  // maxDimension (the ceiling that applied) and manyImage.
  'many_image_degraded',
  // Mid-stream transport drop accepted as clean completion (#2780).
  // See SessionPhaseName JSDoc in types.ts for the full contract.
  'stream_accepted_after_drop',
  // Connection-phase network retry. See SessionPhaseName JSDoc in types.ts.
  'connection_retry',
  // One-shot retry budget exhausted. See SessionPhaseName JSDoc in types.ts.
  'connection_retry_exhausted',
  'usage_notice',
  // Per-session tool-degradation signal (#2774). Emitted at most once per
  // (tool, errorHead) per session. See SessionPhaseName JSDoc in types.ts.
  // metadata: { tool, errorHead, errorCount, callCount }
  'tool_degraded',
  // Advisory same-error strategy nudge. See SessionPhaseName JSDoc in
  // types.session-phase.ts. metadata: { tool, errorHead, occurrences, distinctCalls }
  'strategy_nudge_fired',
  // Stop-hook injectContext dropped on one-shot surfaces (no next user turn).
  // See SessionPhaseName JSDoc in types.session-phase.ts for the full rationale.
  'stop_inject_dropped',
  // A blocking Stop hook triggered a same-turn continuation round. Emitted
  // once per continuation. `metadata` carries `continuation` (1-based count)
  // and `reasonHead` (first ≤200 chars of the blocking reason, passed through
  // redactSecrets). See SessionPhaseName JSDoc in types.ts.
  'stop_hook_continuation',
  // The per-turn same-turn continuation cap was reached; the turn ends
  // normally. `metadata` carries `cap` (the configured ceiling). See
  // SessionPhaseName JSDoc in types.ts.
  'stop_hook_cap_reached',
  // Last-resort orphan repair fired (single event, no paired start). Emitted
  // from openRound only when repairOrphanToolUses actually changed history —
  // i.e. a corruption path evaded both the tool-round rollback (tool-round.ts)
  // and the turn-driver repair (query-turn-driver.ts:132). metadata carries
  // hoistedIndices, orphanIds, assistantIndices, bridgedIndices, messageCount,
  // and shapeBefore (structural summary, never message content). See #2136.
  'orphan_repair',
  // Server dropped thinking blocks via `input_transformations` (drop_block beta).
  // Emitted per drop-bearing frame (message_start and message_delta paths).
  // metadata: { droppedCount, source, reason_<code>: count, ... } (flat scalar
  // tallies). Independent of the session console notice; no paths or content.
  // See SessionPhaseName JSDoc in types.session-phase.ts.
  'thinking_block_dropped',
  // Background process lifecycle. See SessionPhaseName JSDoc in
  // types.session-phase.ts for the full contract.
  'background_process_started',
  'background_process_settled',
  // Held REPL auto-resume (#6080). Must mirror types.session-phase.ts.
  'auto_resume_suppressed',
  // Compose node transport-failure recovery decision (dag-subagent.recovery.ts).
  // Must mirror the SessionPhaseName union in types.session-phase.ts;
  // session-phase.test.ts parity enforces it.
  'compose_recovery_decision',
  'compose_leaf_tools_stripped',
  // Hook-block repeat breaker trip (#3736). Emitted once when N consecutive
  // PreToolUse blocks on the same gate key trip the breaker. metadata carries
  // { tool, count, fork } where fork is true for forked children.
  'hook_block_repeat_tripped',
  // Per-endpoint concurrency semaphore wait (#3886). metadata: { baseUrl, activeCount }.
  'endpoint_semaphore_wait',
  // Denial circuit breaker trip (#3849). Emitted exactly once when a forked
  // sub-agent accumulates DENIAL_CIRCUIT_BREAKER_THRESHOLD consecutive
  // path-approval containment read denials. metadata carries
  // { count, fork, deniedPaths } where deniedPaths is comma-separated.
  'denial_circuit_breaker_tripped',
  // Post-cancel late billing delta (#3931). See SessionPhaseName JSDoc in
  // types.session-phase.ts. metadata: { subagentId, provider, uncachedInput,
  // cacheRead, cacheWrite, output }. At most one per cancelled run.
  'billing_settled',
  // Streaming connection opener diagnostics (opt-in AFK_CONNECT_RETRY_BUDGET_MS).
  // Must mirror the SessionPhaseName union in types.session-phase.ts;
  // session-phase.test.ts parity enforces it.
  'connection_failure',
  'connection_recovered',
  'connection_budget_exhausted',
  // In-turn context guard and catalog model awareness. Must mirror the
  // SessionPhaseName union in types.session-phase.ts; session-phase.test.ts
  // parity enforces it.
  'context_pressure_wind_down',
  'context_pressure_relief',
  'catalog_model_upgrade',
  // Default-tier subagent model rejected → one re-run on the parent model
  // (subagent/handle.model-fallback.ts). metadata: { subagentId, fromModel,
  // toModel, reason }. Must mirror types.session-phase.ts.
  'subagent_model_fallback',
  // Main-session switch to `models.fallback` (provider router). metadata:
  // { fromModel, toModel, reason }. Must mirror types.session-phase.ts.
  'model_fallback',
  // Round-cap delivery notice silently dropped — tail message shape did not
  // allow injection. See SessionPhaseName JSDoc in types.session-phase.ts.
  // metadata: { provider, round }
  'round_cap_notice_dropped',
  // Same-turn recovery after a truncation cut off a tool call (#5905).
  // metadata: { provider, attempt, toolNames, stopReason }. Must mirror types.session-phase.ts.
  'truncation_recovery',
  // Continuation chain settling ended degraded (continuation-dispatch.ts).
  // metadata: { chainId, childId, reason }. Must mirror types.session-phase.ts.
  'continuation_settle_degraded',
  // Kept-chain worktree keep/release outcomes and bounded teardown wait.
  'continuation_worktree',
  // Per-fragment token-count snapshot at prompt assembly time (#4449).
  // Must mirror the SessionPhaseName union in types.session-phase.ts;
  // session-phase.test.ts parity enforces it.
  'prompt_fragment_sizes',
  // Raw unified rate-limit header evidence for the overage rule (#4883).
  // Must mirror types.session-phase.ts.
  'ratelimit_unified_state',
  // Auth-retry tier outcome (#5022, item 1). Single event emitted on every
  // 401/403 trigger; metadata carries outcome, status, authMode. See
  // SessionPhaseName JSDoc in types.session-phase.ts for the full contract.
  'auth_retry_outcome',
  // Early-exit when client is already closed before any 401/403 is seen.
  // metadata carries authMode only (no status, no outcome). Must mirror
  // SessionPhaseName union in types.session-phase.ts.
  'auth_retry_closed',
  // Pre-delay sentinel for the cache-bypass second-refresh path (#5558).
  // Emitted before setTimeoutPromise so analytics can filter terminal outcomes
  // without special-casing a sentinel outcome string. Must mirror
  // SessionPhaseName union in types.session-phase.ts.
  'auth_retry_cache_bypass',
  // Closed-router credential rotation attempt (#5048). Single event emitted
  // fire-and-forget by `tryClosedRouterRotate` on every failure path. Only
  // emitted on failure; a successful rotation is visible via the subsequent
  // `usage_limit_resume` event. Must mirror types.session-phase.ts.
  'closed_router_rotate',
  // Send-behind-a-turn wait timeout (R1.7, Refs #5174, #6142). Emitted from
  // ProviderTurns.drain() when a send's wait expires before the earlier turn
  // ends. `durationMs` is the wait that expired.
  // Must mirror SessionPhaseName union in types.session-phase.ts.
  'drain_timeout',
  // Abandoned-turn settlement error (R1.7, Refs #5174). Emitted from
  // settleAbandonedTurn() when the settlement catch block fires.
  // `metadata.error` carries the error message (truncated).
  // Must mirror SessionPhaseName union in types.session-phase.ts.
  'settle_error',
  // Gap-triggered cache-TTL upgrade (#6062). Must mirror
  // SessionPhaseName union in types.session-phase.ts.
  'cache_ttl_upgrade',
]);

export const SessionPhasePayloadSchema = z.object({
  phase: SessionPhaseNameSchema,
  durationMs: z.number().nonnegative().optional(),
  /** Milliseconds inside elicitation/approval calls this turn (loop_end only). */
  awaitingUserMs: z.number().nonnegative().optional(),
  /** Milliseconds parked in operator-pause or provider-backoff this turn (loop_end only). */
  pausedMs: z.number().nonnegative().optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  // Model provenance — see SessionPhasePayload JSDoc in types.ts. `model` is
  // the operator-typed alias, `resolvedModel` the wire id. Both optional:
  // present on session_init_start; resolvedModel also on model_ttfb.
  model: z.string().optional(),
  resolvedModel: z.string().optional(),
  // Session-identity attribution — see SessionPhasePayload JSDoc in types.ts.
  // `origin` = user-facing surface; `actor` = main vs subagent. Both set on
  // session_init_start. Orthogonal to the JSONL `surface: 'afk'|'plugin'`
  // provenance tag.
  //
  // Invariant: this enum must list every member of the `origin` union in
  // types.ts. It is a runtime value, so `tsc` cannot flag divergence — a
  // surface present in the TS union but missing here makes writer.ts's
  // `.parse()` throw, which emit.ts swallows, silently dropping the whole
  // session_init_start record for that surface. That is how `'web'` lost its
  // trace events until this line was widened.
  origin: z.enum(['cli', 'telegram', 'daemon', 'web', 'unknown']).optional(),
  actor: z.enum(['main', 'subagent']).optional(),
  // Session id assignment — set ONLY on `session_id_assigned` phase events.
  // Absent on all other phase kinds and on older traces. See SessionPhasePayload
  // JSDoc in types.ts for the backward-compat contract.
  sessionId: z.string().optional(),
  priorSessionId: z.string().optional(),
  // Emitting fork's subagent id, set ONLY on a child's `session_id_assigned`.
  subagentId: z.string().optional(),
  // Running afk version, set ONLY on `session_id_assigned`. Absent on older
  // traces and all other phase kinds. (#3808)
  afkVersion: z.string().optional(),
  // Credential/auth source id, set ONLY on `session_init_start`. Absent on
  // older traces, subagent sessions, and all other phase kinds.
  // Anthropic: 'ANTHROPIC_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN' | 'claude-code-keychain' | 'claude-code-session-refresh'
  // OpenAI: 'chatgpt-oauth' | 'config' | 'env' | 'codex-cli' | etc.
  credentialSource: z.string().optional(),
});
