/**
 * `session_phase` trace payload types, split out of `types.ts` under the
 * 350-code-line ceiling. `types.ts` re-exports both names, so importers are
 * unchanged; the Zod mirror lives in `events.session-phase.ts`.
 *
 * @module agent/trace/types.session-phase
 */

// ---------------------------------------------------------------------------
// Invariant: session_phase — per-session latency waterfall markers AND the
// root session's model-provenance anchor.
//
// Most phases emit a `*_start`/`*_done` pair bracketing the phase; together
// they form a latency waterfall without changing operational behavior.
// `model_ttfb` is the exception: a single event per model API call carrying
// time-to-first-byte in `durationMs`.
//
// Model provenance: `session_init_start` carries the session's `model` (the
// operator-typed alias) and `resolvedModel` (the wire id). It is emitted in
// the AgentSession constructor — provider-agnostic and the earliest event —
// so EVERY trace is self-identifying about its root model even with no
// subagents and no completed API call. `model_ttfb` additionally carries the
// `resolvedModel` for THAT call, capturing mid-session overrides/switches.
// (Child forks already record their model on `subagent_lifecycle.started`.)
//
// Chronological: bootstrap → session_init → mcp_connect → mcp_server (per
// server) → loop (per turn); model_ttfb fires per model call inside a turn.
//
// Deferred (no trace writer in scope at the call site — see PR notes):
// worktree_setup, boot_prune, plugin_scan, skill_manifest.
// ---------------------------------------------------------------------------

/** Instrumented lifecycle phases. Most appear twice — once as `*_start`,
 *  once as `*_done`. `model_ttfb` is a singleton (no paired start). */
export type SessionPhaseName =
  | 'bootstrap_start'
  | 'bootstrap_done'
  | 'session_init_start'
  | 'session_init_done'
  | 'mcp_connect_start'
  | 'mcp_connect_done'
  | 'mcp_server_start'
  | 'mcp_server_done'
  | 'loop_start'
  | 'loop_end'
  | 'model_ttfb'
  // Per stream attempt, joined to model_ttfb by metadata.requestId (docs/afk-witness.md).
  | 'model_request_start'
  | 'model_request_done'
  | 'context_pressure_wind_down'
  | 'context_pressure_relief'
  | 'catalog_model_upgrade'
  // Interrupt→halt latency. A SINGLE event (no paired start) emitted on the
  // turn's abort path when an ESC soft-stop (`interrupt()`) is what ended the
  // stream, carrying in `durationMs` the wall-clock from the abort signal firing
  // to the terminal `turn.completed` being emitted. This is the field-visible
  // proof of the ESC-lag fix: `abortableStream` races each stream pull against
  // the interrupt so the halt lands within an event-loop turn instead of lagging
  // seconds behind the keypress. Emitted fire-and-forget by both the
  // anthropic-direct and openai-compatible loops; absent on non-interrupted
  // turns and on a session `close()` (only a user/turn interrupt qualifies).
  | 'interrupt_halt'
  | 'rate_limit'
  // Client-side time-to-first-byte watchdog re-drive: OUR timer fired because no
  // content token arrived within the per-attempt bound (⌊2/3⌋ of
  // `AFK_MODEL_TTFB_TIMEOUT_MS` — 120s at the 180s default), so the request was
  // aborted and re-driven while the round's counted budget still had allowance.
  // `metadata.attempt` is the 1-based index of the re-drive being served.
  // Deliberately NOT `rate_limit`:
  // nothing throttled us and there is no server retry-after — conflating the two
  // made a self-inflicted 3-minute stall read as provider throttling in every
  // trace (5 such stalls in one `/ground-state` pre-flight were misattributed
  // this way). `durationMs` is the dead wait before the abort; metadata keeps
  // `reason: 'ttfb-timeout'` so pre-split analyses still match.
  | 'ttfb_timeout'
  // OAuth subscription usage-limit park/unpark. Unlike `rate_limit` (a short,
  // bounded retry-after backoff), these bracket a potentially multi-HOUR pause
  // while the turn waits for the subscription window to reset (or a keychain
  // hot-swap). `usage_limit_resume` carries the parked `durationMs`. Emitted as
  // a pair, but a pause may end without a resume (auto-resume off, abort, or the
  // 2-hour cap surfacing the error) — so a lone `usage_limit_pause` is expected.
  | 'usage_limit_pause'
  | 'usage_limit_resume'
  // The SDK client was rebuilt because the credential store held a different
  // OAuth token than the live client (the operator ran `claude login`, or
  // another process rotated the shared entry). Single event, no duration;
  // metadata carries `source` ('turn-start' | 'compaction'), `accountId`, and
  // `oldAccountId`. Emitted only on an actual token change (swapped === true).
  | 'credential_swap'
  // Mid-stream overload (529) exhaustion park/unpark (#762). Distinct from
  // `usage_limit_pause` — that brackets an OAuth subscription window with an
  // authoritative reset deadline; a 529 carries NO reset timestamp, so this pair
  // brackets a bounded PLAIN WALL-CLOCK park that re-probes upstream capacity on
  // a jittered interval. `overload_resume` carries the parked `durationMs`.
  // Emitted as a pair, but a pause may end without a resume (ceiling reached,
  // abort, or the pause disabled for the surface) — a lone `overload_pause` is
  // expected, and is always followed by a real `closure`.
  | 'overload_pause'
  | 'overload_resume'
  // Transient transport-layer error (ECONNREFUSED, ETIMEDOUT, ENOTFOUND, etc.)
  // caught by the network-retry tier. Single event per retry sequence; metadata
  // carries `attempt`, `maxAttempts`, `maxWaitMs`, and on completion `outcome`
  // ('recovered' | 'exhausted') and `durationMs`.
  | 'network_retry_pause'
  // A progress-aware watchdog fired on unexplained silence. Two sources, told
  // apart by `metadata.source`:
  //   - absent → a forked sub-agent turn: the child produced no observable
  //     OutputEvent for the idle window and its controller was aborted (see
  //     subagent/idle-watchdog.ts). Carries `idleTimeoutMs`,
  //     `elapsedSinceLastProgressMs`, and `lastEventType`.
  //   - `'model-stream'` → a provider stream that had ALREADY produced a first
  //     content token then went silent for the whole stall window, so the round
  //     was aborted instead of hanging (see providers/shared/stream-stall-timeout.ts,
  //     issue #762). Carries `stallTimeoutMs` + `elapsedSinceLastProgressMs`.
  // A single event either way (no paired start). Distinct from
  // `rate_limit`/`usage_limit_*`, which mark LEGITIMATE waits — this marks an
  // unexplained stall that fired.
  | 'idle_watchdog_fired'
  // A forked sub-agent turn's wall-clock ceiling granted a bounded extension
  // because the provider reported being parked (`paused` w/ resetsAt or
  // `rate_limit` w/ retryAfterMs). See subagent/pause-ceiling.ts. A single event
  // per grant (no paired start), emitted fire-and-forget from the handle when
  // `PauseAwareCeiling.onDeadline()` returns a positive grant. Carries, in
  // `metadata`, the `subagentId`, `grantMs`, `totalGrantedMs`, `remainingCapMs`,
  // `grantCount`, and (when known) the `pauseDescription`. PURE OBSERVABILITY:
  // without it, a pause-driven extension is invisible until the eventual
  // terminal timeout error — reconstructing "the child got N extensions
  // totaling Xms across this park" required the error string alone.
  | 'pause_extension_granted'
  // OBSERVE-ONLY loop telemetry (see tools/suspected-loop-detector.ts): a
  // FORKED sub-agent issued the same (tool, normalized-args) fingerprint
  // >= N times within the last M tool rounds on one dispatcher (per-turn).
  // A single event (no paired start), emitted AT MOST ONCE per detected loop
  // (debounced), carrying `tool`, `count`, and `windowSize` in `metadata`.
  // PURE OBSERVABILITY: unlike the repeat/denial circuit breakers, this NEVER
  // aborts the fork, sets a failureClass, or alters a tool result — it only
  // records that a genuine (tool,args) repetition was observed, so we can
  // measure whether real busy-loops occur before deciding if an enforcing
  // detector is ever warranted. Distinct from `idle_watchdog_fired` (a stall
  // with NO output) — this marks the opposite: a fork actively repeating work.
  | 'suspected_loop'
  // History compaction was DISABLED for the remainder of the session because the
  // backend proved it cannot serve the summarize request (e.g. the ChatGPT/Codex
  // Responses backend refusing the throwaway summarize turn — issue #653). A
  // single event (no paired start), emitted AT MOST ONCE per session, carrying
  // `wire`, `reason`, `error`, and (when present) `status` in `metadata`. High
  // signal: the auto-compaction caller discards its result, so without this the
  // disable is invisible until a human runs /compact — and an undisclosed
  // disable ends in a context-window overflow the operator cannot explain.
  | 'compaction_disabled'
  // A bootstrap-time warning (agent-registry builtin-shadow, MCP config) was
  // collected before `interactive.ts`'s startup-screen clear could destroy it
  // (issue #745). Emitted ONE EVENT PER WARNING at PUSH time inside
  // `bootstrapSession` (see `boot-warning-recorder.ts`) — never aggregated at
  // drain time — so a warning collected just before bootstrap THROWS is still
  // recorded even though the drain never runs on that path (issue #754).
  // `metadata.producer` names which producer pushed it (`agent-registry` |
  // `mcp`); `metadata.message` carries the warning text verbatim. HIGH
  // SIGNAL: the builtin-shadow warning from #739 is a safety signal (a user
  // agent file can silently convert a read-only verifier into a
  // write-capable agent machine-wide), so — like `rate_limit` — this renders
  // in the DEFAULT `afk trace show` view instead of behind `--all`.
  | 'boot_warning'
  // Workspace subscription lifecycle (Pillar 3, #1418).
  // `workspace_subscribed` is emitted when a child calls workspace_subscribe;
  // `workspace_delivery` is emitted each time entries are pushed to a
  // subscriber's ring buffer. Both carry agent + subscription context in
  // `metadata`. Fire-and-forget (consistent with other Pillar 1/2 events).
  | 'workspace_subscribed'
  | 'workspace_delivery'
  // Gate-shape telemetry for parallel dispatch (#1924). A single event emitted
  // from `executeBatchImpl` after Phase 1 gates settle, carrying the partition
  // sizes and wall-clock cost of the parallel gate wave. PURE OBSERVABILITY —
  // never alters dispatch. Absent for the length-1 fast path (no batching).
  // `metadata` keys: `safeCount` (tools gated in parallel), `unsafeCount`
  // (tools gated sequentially), `parallelGatesMs` (wall-clock for the parallel
  // gate wave, or 0 when there were no safe calls).
  | 'gate_shape'
  // Session-identity assignment event. Emitted whenever the provider-issued
  // session id first becomes known (or changes — e.g. a resumed/forked session
  // adopts its parent's id). The `sessionId` field on the payload carries the
  // value; `prior` carries the previous id when this is a change rather than a
  // first assignment. PURE OBSERVABILITY: this event exists solely so consumers
  // (friction analyzer, `afk insights`, harvest) can join a trace file to its
  // SessionFacet and ledger entry by session id without any side channel.
  //
  // Backward compat: old traces that predate this event simply lack it. Consumers
  // must treat its absence as "id unknown from trace alone" — the ledger
  // `traceLabel` bridge remains the fallback for those traces.
  | 'session_id_assigned'
  // Per-image pixel-ceiling guard fired at request-build time and replaced one
  // or more image blocks with imageOmitted text blocks (issue #2348; always-on
  // since the 8000px fix). Emitted once per round from `openRound` when at
  // least one image was replaced (single event, no paired start). The name is
  // historical: it also fires for the ≤20-image 8000px ceiling. `metadata`
  // carries `degradedCount` (blocks replaced), `imageCount` (images in the
  // request), `threshold` (MANY_IMAGE_THRESHOLD = 20), `maxDimension` (the
  // ceiling that APPLIED: 8000 or 2000) and `manyImage` (true when >20). PURE
  // OBSERVABILITY: the repair itself is in the mutated messages array.
  | 'many_image_degraded'
  // Mid-stream transport drop was accepted as a clean completion because a
  // terminal finish_reason had already arrived before the socket closed
  // (#2780). Emitted in the openai-compatible driveStream accept branch (single
  // event, no paired start). `metadata` carries only `usageReceived` (whether
  // the usage-only trailing chunk arrived before the drop; false means the
  // retry budget ran out and usage is degraded). PURE OBSERVABILITY.
  | 'stream_accepted_after_drop'
  // Connection-phase network retry (anthropic-direct `createWithRetry`): the
  // request failed before any stream body was consumed (SDK
  // `APIConnectionError`, a socket/DNS code, an SDK connect timeout, or a
  // 408/409/500/502/504 status), so nothing was generated and the round
  // re-sends. One event per retry; `durationMs` is the backoff about to be
  // slept, and `metadata` carries `attempt`, `maxRetries`, `error` (truncated,
  // passed through redactSecrets) and, when present, `code` and `status`.
  // Built by `connectionRetryMetadata`. Exists because #2422 disabled the
  // SDK's silent retries, which had been absorbing these blips. A lone event
  // followed by success means the retry saved the turn; `attempt === maxRetries`
  // then an error means it ran out.
  | 'connection_retry'
  // One-shot retry budget exhausted (withTransientRetry / traceExhaustedRetry):
  // all `maxRetries` attempts were spent and the error is about to be rethrown.
  // `durationMs` is 0 (no further backoff). Same `metadata` shape as
  // `connection_retry` — `attempt` is the last attempt number, `maxRetries`
  // is the configured ceiling, `error`/`code`/`status` identify the final failure.
  // PURE OBSERVABILITY — emitted as `onExhausted` fires, before the rethrow.
  | 'connection_retry_exhausted'
  // Streaming openers: pure diagnostics, including the final failed attempt.
  | 'connection_failure'
  | 'connection_recovered'
  // Separate from #3144's one-shot connection_retry_exhausted hook.
  | 'connection_budget_exhausted'
  // Fan-out dispatch usage notice (compose / agent wave start). Emitted once at
  // dispatch start when the Anthropic quota snapshot shows warn (≥80%) or over
  // (≥100%) usage. PURE OBSERVABILITY — no blocking, no routing change.
  // `metadata` carries `level` ('warn'|'over'), `pct` (0–100), `windowLabel`
  // ('5h window'|'7d window'), and optionally `resetsAtMs` (epoch ms).
  | 'usage_notice'
  // Per-session tool-degradation signal (#2774). Emitted at most once per
  // (tool, errorHead) pair per session when >= 90% of the last 10 calls to
  // a given tool fail with the same error. PURE OBSERVABILITY — never alters
  // dispatch or isError. A later daemon builtin (PR 3) counts these across
  // sessions and pushes a Telegram alert.
  // metadata: { tool, errorHead, errorCount, callCount }
  | 'tool_degraded'
  // Advisory same-error strategy nudge (src/agent/tools/strategy-nudge.ts).
  // Emitted at most once per normalized error signature per dispatcher when
  // the same error recurs within a short window of bash/test_run attempts, at
  // the moment the nudge text is appended to the failing result. PURE
  // OBSERVABILITY — never alters dispatch or isError. `distinctCalls` is true
  // when the recurrences came from different calls (the case the repeat-failure
  // guard cannot see). metadata: { tool, errorHead, occurrences, distinctCalls }
  | 'strategy_nudge_fired'
  // Stop-hook injectContext was returned on a one-shot surface (daemon/cron task,
  // `afk chat`) that has no next user turn. The context is dropped — delivery
  // requires a subsequent prompt, which never arrives. Emitted by the session-
  // layer Stop dispatch (turn-stream-runner.ts) so the gap is visible in the
  // trace. `metadata` carries `injectContextBytes` (byte length of the dropped
  // string) and `surface` (the session's origin surface).
  | 'stop_inject_dropped'
  // A blocking Stop hook triggered a same-turn continuation round (issue #2714).
  // Emitted once per continuation at the provider seam (turn-terminal.ts /
  // openai turn-driver.ts) before the framework user message is pushed and the
  // model loop re-runs. `metadata` carries `continuation` (1-based round index
  // within the turn) and `reasonHead` (first ≤200 chars of the block reason,
  // passed through redactSecrets). PURE OBSERVABILITY — the round already
  // ran; this event makes the continuation visible in the trace.
  | 'stop_hook_continuation'
  // The per-turn same-turn continuation cap (AFK_STOP_HOOK_MAX_CONTINUATIONS)
  // was reached; the turn ends normally without another model round.
  // `metadata` carries `cap` (the configured ceiling value). Distinct from
  // `stop_hook_continuation` — that fires per-round; this fires once at cap.
  | 'stop_hook_cap_reached'
  // Last-resort orphan repair fired (single event, no paired start). Emitted
  // from openRound only when repairOrphanToolUses actually changed history —
  // i.e. a corruption path evaded both the tool-round rollback and the
  // turn-driver repair. metadata carries hoistedIndices, orphanIds,
  // assistantIndices, bridgedIndices, messageCount, shapeBefore. See #2136.
  | 'orphan_repair'
  // Server dropped one or more thinking blocks via `input_transformations`
  // (thinking-binding-controls-2026-08-01 beta, `drop_block` policy). Emitted
  // per drop-bearing frame (both message_start and message_delta paths) so the
  // witness layer records each frame independently, even after the session's
  // single console notice. Metadata: droppedCount, source ('message_start' |
  // 'message_delta'), and flat numeric reason_<code> tallies (nonzero only),
  // e.g. reason_prefix_binding_mismatch: 3. Unknown identifier codes are kept;
  // malformed/missing reasons use reason_unknown_reason. Scalar fields support
  // witness where filters such as payload.metadata.reason_model_binding_mismatch.
  // No path values, thinking text, or signatures are recorded.
  | 'thinking_block_dropped'
  // Background process lifecycle — emitted by `bash run_in_background` so
  // `afk trace show` can reconstruct which background jobs ran in a session
  // (analogous to `background_agent` for subagent jobs).
  // `background_process_started`: emitted at launch from the bash handler;
  //   metadata carries `jobId`, `pid` (number, omitted when not yet known), `command`
  //   (first 200 chars), and `maxRuntimeMs`.
  // `background_process_settled`: emitted from ProcessJobRegistry.onSettled
  //   via the registry's optional traceWriter; metadata carries `jobId`,
  //   `status`, `exitCode` (number, omitted when process ended by signal only), `signal` (string|''), `durationMs`, and
  //   `bytes`. PURE OBSERVABILITY — never alters control flow.
  | 'background_process_started'
  | 'background_process_settled'
  // An idle REPL prompt held back an auto-resume because the user had input in
  // it. Once per hold (again only if another source joins); the wake is retried
  // when the prompt empties. metadata: `reason` ('draft' | 'queued_submission')
  // and `sources` ('background', 'peer' or 'background,peer'). No prompt text.
  | 'auto_resume_suppressed'
  // Bounded compose node replay eligibility and actual redispatch. No control-flow effects.
  | 'compose_recovery_decision'
  // Executor-backed tools (`agent`, `skill`) stripped from a named compose-node
  // allowlist at resolution time (compose-executor.ts). Emitted once per node
  // that had at least one tool stripped. PURE OBSERVABILITY — the strip already
  // happened; this makes it visible so operators can see which agent_type grants
  // were silently removed without inspecting the node's raw allowlist.
  // metadata: { agentType, strippedTools (comma-separated list) }
  | 'compose_leaf_tools_stripped'
  /** Hook-block repeat breaker trip (#3736). metadata: { tool, count, fork }. */
  | 'hook_block_repeat_tripped'
  /**
   * Denial circuit breaker trip (#3849). Emitted exactly once when a forked
   * sub-agent accumulates {@link DENIAL_CIRCUIT_BREAKER_THRESHOLD} consecutive
   * path-approval containment read denials with no successful tool call in
   * between, and the breaker aborts the fork fast.
   * `metadata`: `{ count, fork, deniedPaths }` where `count` is the total
   * consecutive denials at trip time, `fork` is always `true` (only forks
   * trip this breaker), and `deniedPaths` is a comma-separated list of the
   * distinct denied path strings accumulated so far.
   */
  | 'denial_circuit_breaker_tripped'
  // Per-endpoint concurrency semaphore wait (#3886). Emitted when a model
  // request queued behind the semaphore and the wait was non-zero. A single
  // event (no paired start); `durationMs` is the queue wait in ms. `metadata`
  // carries `baseUrl` (the normalised endpoint key) and `activeCount` (holders
  // at the moment the slot was granted). PURE OBSERVABILITY — never alters the
  // request; exists so operators can diagnose elevated latency on local servers.
  | 'endpoint_semaphore_wait'
  // Post-cancel late billing settled after the `cancelled` lifecycle row was
  // already written (#3931). Emitted only when spend accrued AFTER cancel()
  // emitted its row — i.e. a `done` drained on interrupt. Carries cumulative
  // run totals (not a delta) in `metadata` (`subagentId`, `provider`,
  // `uncachedInput`, `cacheRead`, `cacheWrite`, `output`); consumers derive
  // the post-cancel delta by subtracting the `cancelled` row's watermark.
  // At most one per run; only emitted when the delta is non-zero.
  | 'billing_settled'
  // Default-tier subagent model was rejected by the backend (a typed
  // ModelRejectedError, classified from structured provider error fields)
  // before the child made any progress, and the handle re-ran it once on the
  // parent session model (subagent/handle.model-fallback.ts). Emitted once,
  // before the retry starts. `metadata`: `subagentId`, `fromModel`, `toModel`,
  // `reason` (≤200 chars of the provider error). Only forks whose model came
  // from the default tier are eligible; explicit models fail loudly.
  | 'subagent_model_fallback'
  // Main-session fallback: the primary model hit a usage limit, exhausted
  // credit, or a rejected model id before anything was sent for the turn, and
  // ProviderRouter rebuilt on the configured `models.fallback` model and
  // replayed the turn. `metadata`: `fromModel`, `toModel`, `reason`
  // (ModelFallbackReason). Sticky: emitted at most once per session.
  | 'model_fallback'
  // The round-cap delivery notice (roundDeliveryNotice) could not be injected
  // into any valid message position — the tail message shape did not allow it
  // (e.g. anthropic: tail was not a user message; openai: no string-content
  // tool message to carry it). PURE OBSERVABILITY — the notice was
  // silently dropped before this event existed; now a trace row is written so
  // operators can detect the gap. `metadata` carries `provider` and `round`.
  | 'round_cap_notice_dropped'
  // An output-token truncation cut off a tool call and the loop recovered in
  // the same turn instead of ending it (providers/shared/truncation-recovery.ts,
  // #5905). One event per recovery. `metadata`: `provider`, `attempt` (1-based
  // consecutive recovery), `toolNames` (comma-joined), `stopReason`.
  | 'truncation_recovery'
  // A subagent-continuation chain's post-result bookkeeping (settling) ended
  // degraded (tools/subagent/continuation-dispatch.ts settleTerminal): the
  // child journal flush timed out or failed (the link does not advance), the
  // write-capable chain's workspace checkpoint is unavailable (the next
  // continuation is refused fail-closed), or an unexpected error forced the
  // fallback record. In-flight still clears. `metadata`: `chainId`, `childId`,
  // `reason` ('flush_timeout' | 'checkpoint_unavailable' | 'error').
  | 'continuation_settle_degraded'
  // Kept worktree lifecycle. metadata: chainId, worktreePath, operation
  // (keep | release_wait | release), outcome, and release waitMs/waitOutcome;
  // preserved releases also carry reason (dirty, commits-ahead, etc.).
  | 'continuation_worktree'
  // Per-fragment token-count snapshot emitted once per session at prompt
  // assembly time (#4449). `metadata` carries one key per named fragment
  // (e.g. `toolBase`, `userSystem`, `memoryPrompt`, `workspacePrompt`,
  // `hotMemory`, `goalPrompt`, `environment`, `manifest`, `agentTypeListing`)
  // whose value is `Math.ceil(chars / 4)` — a cheap chars-per-token proxy.
  // Absent fragments (empty strings) are omitted so the record is sparse.
  // Read-path only: the prompt itself is never mutated.
  | 'prompt_fragment_sizes'
  // Raw `anthropic-ratelimit-unified-*` evidence for the subscription-overage
  // rule (#4883), written at first observation and whenever the observed
  // combination changes, never per request. `metadata`: `status`,
  // `overageStatus`, `overageInUse`, `representativeClaim` (header values,
  // short strings, absent headers omitted) and `overage` (the rule's verdict).
  | 'ratelimit_unified_state'
  // Contract: auth-retry tier outcome (#5022 item 1). Single event emitted
  // fire-and-forget by `turnWithAuthRetry` on every 401/403 trigger. The tier
  // is only reached when a refresher is wired (api-key mode 401s bypass it
  // entirely), so 'no-refresher' is not a reachable outcome and is not emitted.
  // `metadata.outcome`: 'refresh-null' | 'replay-failed' | 'replayed'.
  // `metadata.status`: HTTP status (401 or 403).
  // `metadata.authMode`: 'oauth' | 'api-key'. PURE OBSERVABILITY.
  | 'auth_retry_outcome'
  // Emitted instead of `auth_retry_outcome` when the client is already closed
  // before any 401/403 is seen (the early-exit isClosed() check inside the
  // event loop). No `status` because no auth error was observed; `outcome` is
  // encoded in the phase name. `metadata.authMode` only. PURE OBSERVABILITY.
  | 'auth_retry_closed'
  // Pre-delay sentinel for the cache-bypass second-refresh path (#5558).
  // Emitted synchronously BEFORE the `setTimeoutPromise(CACHE_BYPASS_DELAY_MS)`
  // so trace analytics can distinguish 'we are about to wait' from the terminal
  // `auth_retry_outcome` that follows. Using a distinct phase name means
  // `outcome !== 'cache-bypass-delay'` filters are no longer needed to isolate
  // terminal outcomes from the sentinel. `metadata.status` and
  // `metadata.authMode` match the `auth_retry_outcome` convention.
  // PURE OBSERVABILITY.
  | 'auth_retry_cache_bypass'
  // Closed-router credential rotation attempt (#5048). Single event emitted
  // fire-and-forget by `tryClosedRouterRotate` on every failure path so that
  // `afk trace show` can confirm rotation was attempted and why it did not
  // succeed — previously these failures were only written to stderr and were
  // invisible in the trace. Only emitted on failure; a successful rotation is
  // visible via the subsequent `usage_limit_resume` event.
  // `metadata.kind`: always 'error'.
  // `metadata.reason`: 'binary-not-found' | 'non-json-output' |
  //   'unexpected-kind' | 'subprocess-failed'.
  // `metadata.exitCode`: child process exit/error code (subprocess-failed only).
  // `metadata.receivedKind`: serialised kind value (unexpected-kind only).
  // PURE OBSERVABILITY — the rotation result already determined control flow.
  | 'closed_router_rotate'
  // A send's wait behind an earlier provider turn ran out of time (R1.7,
  // Refs #5174, #6142). Emitted from `ProviderTurns.drain()` at most twice per
  // send: after `SETTLE_DRAIN_TIMEOUT_MS`, when the user is told that the
  // message is waiting, and at `SETTLE_WAIT_LIMIT_MS`, when it is refused. The
  // earlier turn is not ended. `durationMs` is the length of the wait that
  // expired. PURE OBSERVABILITY.
  | 'drain_timeout'
  // Abandoned-turn settlement ended on a provider-level error (R1.7,
  // Refs #5174). Emitted from `settleAbandonedTurn()` when the settlement
  // catch block fires, carrying the error message in `metadata.error`.
  // The send waiting behind this turn is not affected — settlement always
  // resolves, never rejects. PURE OBSERVABILITY.
  | 'settle_error'
  // Gap-triggered cache-TTL upgrade (#6062). Emitted fire-and-forget from
  // `openRound` when the inter-round gap exceeds LONG_INTER_ROUND_THRESHOLD_MS
  // and the messages breakpoint is upgraded from '5m' to '1h' for the current
  // request. Only emitted when the TTL actually changes — i.e. the upgrade
  // happens (forked child, no explicit operator override, gap ≥ threshold).
  // `metadata` carries `gapMs` (wall-clock since the previous request was
  // sent) and `resolvedTtl` (the TTL used: always '1h' today). PURE
  // OBSERVABILITY — never alters the decision, only records it.
  | 'cache_ttl_upgrade';

export interface SessionPhasePayload {
  /** Which lifecycle milestone this record marks. */
  phase: SessionPhaseName;
  /**
   * Wall-clock milliseconds elapsed from the paired `*_start` event.
   * Present on all `*_done` variants; absent on `*_start` variants.
   */
  durationMs?: number;
  /**
   * Milliseconds of `durationMs` spent waiting for a human response —
   * i.e. inside `ask_question`, `exit_plan_mode`, or `clipboard`
   * elicitation calls. Present on `loop_end` only when at least one
   * elicitation call occurred this turn; absent otherwise. The difference
   * `durationMs - awaitingUserMs - pausedMs` is the active working time.
   */
  awaitingUserMs?: number;
  /**
   * Milliseconds of `durationMs` spent in an operator-pause or provider-
   * backoff park. Present on `loop_end` only when at least one park
   * occurred this turn; absent otherwise.
   */
  pausedMs?: number;
  /** Phase-specific diagnostic context (e.g. MCP server count on connect). */
  metadata?: Record<string, string | number | boolean>;
  /**
   * Operator-typed model identifier as configured for the session (e.g.
   * `"sonnet"`, `"gpt-4o"`, `"mlx-community/…"`). Set on `session_init_start`
   * — the always-emitted, provider-agnostic attribution anchor — so a trace
   * names its root model even with zero subagents and zero completed calls.
   */
  model?: string;
  /**
   * Resolved wire model id the provider actually calls (e.g.
   * `"claude-sonnet-4-…"`). Set on `session_init_start` (the session default,
   * via `resolveModelId`) and on each `model_ttfb` (the id for THAT call —
   * captures mid-session model overrides/switches). Equals `model` when no
   * alias expansion applies (most non-Claude / raw ids).
   */
  resolvedModel?: string;
  /**
   * User-facing surface that produced this session. Set on `session_init_start`
   * (the always-emitted attribution anchor) so trace-only analysis can answer
   * "which entrypoint produced this work?" without consulting any sidecar.
   * Derived from the session's `surface` (repl collapses to 'cli'); a forked
   * subagent inherits its parent's origin. `'unknown'` when the surface was
   * never set. Orthogonal to the JSONL telemetry `surface: 'afk'|'plugin'`
   * provenance tag — that names the WRITER ecosystem, this names the entrypoint.
   */
  origin?: 'cli' | 'telegram' | 'daemon' | 'web' | 'unknown';
  /**
   * Actor role that produced this session. Set on `session_init_start`:
   * `'main'` for a top-level session, `'subagent'` for a forked child
   * (derived from `parentSessionId`). Answers "main session or subagent?"
   * orthogonally to `origin` — a subagent forked under a Telegram session is
   * `{ origin: 'telegram', actor: 'subagent' }`. Also set on
   * `session_id_assigned`, derived there from `subagentId` instead (a stub-
   * parented fork has no `parentSessionId`). Absent on older traces.
   */
  actor?: 'main' | 'subagent';
  /**
   * The emitting fork's own subagent id. Set ONLY on `session_id_assigned`
   * events written by a forked child into its parent's trace, so readers can
   * tell a child's provider id from the root's. Absent for a top-level session
   * and on older traces.
   */
  subagentId?: string;
  /**
   * Provider-issued session id. Set ONLY on `session_id_assigned` events —
   * the canonical durable bridge between a trace file (keyed by its directory
   * label) and the session store / SessionFacet (keyed by this id). Absent on
   * all other phase events and on older traces that predate this field.
   */
  sessionId?: string;
  /**
   * The previous session id, when this `session_id_assigned` event represents
   * a change rather than a first assignment (e.g. a resumed or forked session
   * adopting its parent's id). Absent on first-assignment events and on all
   * other phase kinds.
   */
  priorSessionId?: string;
  /**
   * Running afk package version at the time the session id was assigned.
   * Set ONLY on `session_id_assigned` events. Absent on older traces and all
   * other phase kinds. (#3808)
   */
  afkVersion?: string;
  /**
   * Stable credential/auth source id. Set ONLY on `session_init_start` —
   * the always-emitted attribution anchor — so a trace names its auth tier
   * even without consulting the sidecar. Absent on older traces, subagent
   * sessions, and all other phase kinds.
   * Anthropic: 'ANTHROPIC_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN' |
   *   'claude-code-keychain' | 'claude-code-session-refresh'
   * Other providers (#4882, provider-prefixed): 'openai:env' |
   *   'openai:config' | 'openai:codex-cli' | 'openai:chatgpt-oauth' |
   *   'xai:env' | 'xai:config' | 'xai:oauth' | 'anthropic:config' | 'local'.
   *   See src/agent/auth/credential-source.ts. Per-child ids live on
   *   subagent_lifecycle `started.credentialSource` instead.
   */
  credentialSource?: string;
}
