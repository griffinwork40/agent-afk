/**
 * Harness-owned hook infrastructure.
 *
 * Hooks fire at well-defined lifecycle points (session start/end, subagent
 * start/stop, tool use pre/post). Handlers register per-event and are
 * dispatched sequentially in registration order. A handler that returns
 * `continue: false` or `decision: 'block'` short-circuits the dispatch — any
 * remaining handlers for the event do not fire.
 *
 * Abort precedence is non-negotiable (see {@link AbortGraph} in
 * `abort-graph.ts`): if the caller's AbortSignal is aborted before dispatch
 * begins OR becomes aborted between handler awaits, dispatch throws
 * {@link AbortError} and no further handlers fire. A hook decision never
 * overrides an aborted signal.
 *
 * Handler errors fail safe: a thrown handler is treated as `decision: 'block'`
 * and surfaces to callers via {@link HookBlockedError} (in `../utils/errors`),
 * with the original error attached as `cause`. This prevents a bug in one
 * handler from silently skipping policy enforcement.
 *
 * **Context injection (PreToolUse, SubagentStop, UserPromptSubmit, Stop, and SessionStart):** Foreground
 * subagents hand their final assistant output to the parent through the normal
 * `agent` tool result; `injectContext` is a separate hook-generated framework
 * note, not text typed by the human user. When a `SubagentStop` handler returns
 * `injectContext`, the dispatch result is propagated to the caller, which queues
 * the context string to the parent session's input stream for the parent's next
 * turn. If the parent is aborting, the injection is skipped. DAG/compose and
 * background paths are not guaranteed to inject (some intentionally leave this
 * channel dark). When multiple non-blocking handlers each return `injectContext`,
 * all non-empty values are concatenated in registration order, joined by `'\n'`,
 * and returned as a single string — so no injection is silently dropped. A
 * blocking handler still short-circuits before any accumulation occurs.
 *
 * For `UserPromptSubmit`, `injectContext` works differently: the returned string
 * is prepended to the user's prompt text before `runTurn` is called — allowing
 * hook handlers to inject per-turn system notes or policy context inline with
 * the human's message. The injection is performed by the REPL loop immediately
 * after dispatch.
 *
 * For `Stop` (main-session post-turn), `injectContext` is stashed by the REPL
 * loop and prepended to the NEXT turn's prompt text — the same next-turn
 * delivery contract as `UserPromptSubmit`, but fired from the turn-completion
 * boundary rather than the submission boundary. This is the "bounce the turn
 * back" primitive: a post-turn policy handler (e.g. the terminal-state gate)
 * can read the parsed verdict on {@link StopContext} and inject a correction
 * the next turn must address.
 *
 * For `SessionStart`, `injectContext` is delivered during session init:
 * `dispatchSessionStart` returns the merged string to `AgentSession`, which
 * queues it via `queueFrameworkContext` so it prepends to the session's FIRST
 * outbound user message. SessionStart fires before any turn exists, so there is
 * no in-flight prompt to prepend to — the queue (drained behind `initPromise`
 * in `sendMessageStreamInternal`) bridges init to the first send. Delivery is
 * scoped to the top-level (parent) session: subagent forks run the same init
 * path with the bubbled registry, so `AgentSession` skips the queue when
 * `parentSessionId` is set rather than prepending priming context to every
 * subagent's first prompt. PreToolUse context is appended to the final tool
 * result (including non-blocking decisions). The remaining events ignore it.
 *
 * @module agent/hooks
 */

export { createHookRegistry } from './hook-registry.js';
import type { SubagentTrace } from './subagent/result.js';
import type { GrantManager } from './tools/grant-manager.js';

export type HarnessHookEvent =
  | 'SessionStart'
  | 'SessionEnd'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PreCompact'
  | 'PostToolUseFailure'
  | 'Stop'
  | 'UserPromptSubmit';

export interface HookDecision {
  /** False halts session lifecycle; undefined/true continues. */
  continue?: boolean;
  /** 'block' rejects the operation; 'approve' is explicit acceptance (same semantic as unset). */
  decision?: 'block' | 'approve';
  /** Human-readable rationale for blocking or approving. */
  reason?: string;
  /** Stable guard identifier forwarded verbatim to hook_decision traces. Optional for legacy hooks. */
  ruleId?: string;
  /**
   * Named risk category for the gate verdict — the stable "why" dimension
   * recorded in `hook_decision` trace events alongside `reason`. When set by
   * a hook handler (e.g. `release-boundary-detect`), the emission helpers in
   * `subagent-hooks.ts` and `session/hooks-dispatch.ts` forward it verbatim
   * so `afk trace show` can display the `[category]` bracket. Matches the
   * `RiskCategory` type from `risk-classifier.ts`; optional for backward
   * compatibility with handlers that predate #3900.
   */
  riskCategory?: import('./risk-classifier.js').RiskCategory;
  /**
   * (PreToolUse, SessionStart, SubagentStop, UserPromptSubmit, Stop) Framework-generated context to inject. For **PreToolUse**: appended to the final tool_result, including non-blocking decisions and later gate denials. Non-blocking context is appended after output capping and counted in a separate delivery hook_decision event only then; abandoned calls are not counted.
   *
   * For **SubagentStop**: queued to the parent session's input stream after
   * dispatch completes; dropped if the parent is aborting. DAG/compose and
   * background paths may intentionally not inject. When multiple non-blocking
   * handlers each return `injectContext`, all non-empty values are concatenated
   * in registration order (joined by `'\n'`) and returned as a single string —
   * no injection is silently dropped. A blocking handler short-circuits before
   * any accumulation.
   *
   * For **UserPromptSubmit**: prepended to the user's prompt text before
   * `runTurn` is called. Allows per-turn system notes or policy context to be
   * injected inline with the human's message. Same concatenation merge policy
   * applies when multiple handlers return `injectContext`.
   *
   * For **Stop**: stashed by the REPL loop and prepended to the NEXT turn's
   * prompt text (same next-turn delivery as UserPromptSubmit, fired from the
   * post-turn boundary). Lets a post-turn policy handler bounce a correction
   * into the next turn. Same concatenation merge policy across handlers.
   *
   * For **SessionStart**: returned by `dispatchSessionStart` during init and
   * queued via `queueFrameworkContext` so it prepends to the session's FIRST
   * outbound user message (SessionStart fires before any turn exists).
   * Delivered to the top-level (parent) session ONLY — subagent forks skip it
   * (see `AgentSession.pullInitialization`). Same concatenation merge policy
   * across handlers.
   *
   * Ignored for all other hook events (PostToolUse, PostToolUseFailure, SubagentStart, PreCompact).
   */
  injectContext?: string;
  /**
   * **(PreToolUse only)** Plain-object replacement for the tool's input. When
   * present and the event is `PreToolUse`, the dispatcher replaces `call.input`
   * with this value BEFORE the tool handler runs. The rewritten input goes
   * through the same permission gates and tool-schema validation that follow, so
   * a hook can narrow a call but cannot widen it past policy.
   *
   * Semantics mirror Claude Code's `hookSpecificOutput.updatedInput`:
   * - **Replace** (not shallow-merge): the hook returns the full desired input.
   * - **Multiple hooks** (registration order): the hook registry dispatches all
   *   handlers against the original context; each handler's `updatedInput` is
   *   last-writer-wins — the final non-blocking hook's value is used. Hooks do
   *   NOT see each other's rewrites during dispatch; only the winning value is
   *   applied after all hooks have run.
   * - A `block` decision from ANY hook short-circuits before the rewrite applies.
   * - Non-`PreToolUse` hooks set this field — it is silently ignored.
   *
   * Parsed from `hookSpecificOutput.updatedInput` in the command-executor
   * stdout JSON. Non-plain-object values (arrays, primitives) are ignored.
   */
  updatedInput?: Record<string, unknown>;
}

/** Status vocabulary mirrored from {@link SubagentStatus} without a runtime import. */
export type SubagentHookStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface SessionStartContext {
  event: 'SessionStart';
  sessionId?: string;
  /**
   * Parent session id when this SessionStart belongs to a forked subagent
   * (set from {@link AgentConfig.parentSessionId}). Top-level sessions leave
   * this undefined. `AgentSession` delivers SessionStart `injectContext` to the
   * parent's first turn ONLY — gated on this being undefined — never to
   * subagent forks; programmatic handlers can also read it to self-skip
   * subagent starts, mirroring the {@link SessionEndContext} convention.
   */
  parentSessionId?: string;
  /**
   * The resolved model identifier for this session — the concrete wire id sent
   * to the provider (e.g. `"claude-sonnet-4-6"`), after alias/slot expansion.
   * Absent when the model is not yet known at SessionStart time (rare).
   *
   * Shell hooks receive this as `model` in the stdin JSON payload and as
   * `AFK_HOOK_MODEL` in the subprocess environment.
   */
  model?: string;
}

export interface SessionEndContext {
  event: 'SessionEnd';
  sessionId?: string;
  reason?: string;
  /**
   * Parent session id when this SessionEnd belongs to a forked subagent
   * (set from {@link AgentConfig.parentSessionId}). Top-level sessions leave
   * this undefined. Session-scoped hooks (e.g. the memory SessionEnd writer)
   * use it to skip subagent teardowns so child sessions don't pollute
   * per-session state.
   */
  parentSessionId?: string;
  /**
   * Absolute path to this session's witness `trace.jsonl`, when a trace writer
   * is configured. Threaded from the writer because the trace directory is
   * keyed by the writer's session LABEL (a random UUID on the one-shot path),
   * which is NOT the same as {@link sessionId} — a handler cannot reconstruct
   * it from sessionId alone. Used by the run-receipt hook to read the sealed
   * trace after SessionEnd. Absent when tracing is disabled.
   */
  tracePath?: string;
  /**
   * Effective working directory for the session, from AgentConfig.cwd.
   * Threaded so yield-probe git/gh calls run against the session's repo,
   * not process.cwd().
   */
  cwd?: string;
  /**
   * Assistant message texts from this session's in-memory history, in order.
   * Provided because several surfaces (one-shot `afk chat`, daemon, web) never
   * write a session sidecar, so `loadStoredSession` cannot see their turns.
   * In-process only: command hooks receive an explicit field allowlist
   * (`buildStdinPayload`), so this text never reaches external processes.
   */
  assistantTexts?: readonly string[];
}

export interface SubagentStartContext {
  event: 'SubagentStart';
  subagentId: string;
  parentSessionId?: string;
  /** Continuation chain id (docs/subagent-continuation.md); set only on continuation forks. */
  chainId?: string;
  /** 1-based continuation index within the chain; set only on continuation forks. */
  continuationIndex?: number;
}

export interface SubagentStopContext {
  event: 'SubagentStop';
  subagentId: string;
  status: SubagentHookStatus;
  reason?: string;
  /**
   * Content of the most recent successful `run()` on this handle, or
   * `undefined` if no run ever succeeded (e.g., the subagent was cancelled
   * before any run completed, or every run threw). Only successful runs
   * populate this field — failed runs leave the prior value in place. Used
   * by hooks (e.g., the shadow-verify nudge) to inspect the child's final
   * output before the parent acts on it.
   */
  lastMessage?: string;
  /**
   * Human-readable agent-type label (sourced from `ForkSubagentOptions.idPrefix`).
   * Used by hooks to skip nudges when the child ran inside an already-verifying
   * orchestrator. Undefined when no prefix was set.
   */
  agentType?: string;
  /** Wall-clock milliseconds from `run()` entry to resolution. */
  durationMs?: number;
  /** Execution trace: tool calls made, results received, thinking presence, and token usage. */
  trace?: SubagentTrace;
}

export interface PreToolUseContext {
  event: 'PreToolUse';
  sessionId?: string;
  /** {@link AgentConfig.elicitationKey}; the ask-question gate prefers it over `sessionId`. */
  elicitationKey?: string;
  subagentId?: string;
  /**
   * Parent session id when the tool call originates inside a forked subagent
   * (set from {@link AgentConfig.parentSessionId}). Top-level sessions leave
   * this undefined. Session-scoped gates (e.g. the plan-mode gate, a
   * conversation-level affordance) use it to skip subagent tool calls.
   */
  parentSessionId?: string;
  /**
   * Effective cwd for this specific tool call, when known. Dispatchers set this
   * from their current resolve base so shared hook registries can classify
   * forked subagent calls against the child's worktree rather than the parent
   * session's construction-time cwd.
   */
  cwd?: string;
  toolName: string;
  input?: unknown;
  /**
   * Live grant manager of the session EXECUTING this call — the provider that
   * built the dispatcher dispatching this hook. Injected per-call by
   * {@link SessionToolDispatcher} so path-scoped hooks (path-approval,
   * bash-restriction) resolve the ACTUAL session's grants: a forked child's own
   * cwd/readRoots/writeRoots rather than a process-global ref pinned to the
   * top-level session (the #435/#514 write-confinement gap). When absent
   * (non-dispatcher-originated dispatch, unit tests), those hooks fall back to
   * their per-session closure state, preserving prior behavior.
   */
  grantManager?: GrantManager;
  /**
   * True when the session executing this call cannot reach a human to approve
   * anything (`isHeadlessSession(config)`: `afk chat`, every daemon task
   * including pull, forks unless they opt back in). Injected per-call by
   * {@link SessionToolDispatcher} from its `isNonInteractive` option; absent
   * (never `false`) on interactive sessions. This is the explicit headless
   * signal: {@link grantManager} presence is NOT, because every production
   * provider wires itself as the grant manager on every surface. Consumed by
   * the bash-restriction hook to select the unfiltered headless floor (#2302).
   */
  nonInteractive?: boolean;
  /**
   * The tool-call id from the model's request. Injected by
   * {@link SessionToolDispatcher.runPreDispatchGates} so hooks can correlate
   * the PreToolUse event with an in-flight tool-lane entry.
   */
  toolUseId?: string;
}

export interface PostToolUseContext {
  event: 'PostToolUse';
  /** Tool call id shared with the PreToolUse intent. */
  toolUseId?: string;
  sessionId?: string;
  subagentId?: string;
  /**
   * Parent session id when the tool call originates inside a forked subagent
   * (set from {@link AgentConfig.parentSessionId}). Top-level sessions leave
   * this undefined. Symmetric with {@link PostToolUseFailureContext} so hook
   * authors can treat both events uniformly for subagent correlation.
   */
  parentSessionId?: string;
  /**
   * Root (depth-0) session id, threaded from {@link AgentConfig.rootSessionId}.
   * For depth-1 children this equals `parentSessionId`; for deeper descendants
   * it points past the immediate parent to the original root. Child-attribution
   * hooks use this so grandchild artifacts are credited to the root record
   * rather than to an intermediate session that never writes a sidecar.
   */
  rootSessionId?: string;
  toolName: string;
  /**
   * Tool-call input passed through from {@link PreToolUseContext}. Carried
   * verbatim so hooks that need to correlate Pre/PostToolUse for the same
   * call (e.g. the path-approval hook's "Once" cleanup) can recompute the
   * resolved path identically.
   */
  input?: unknown;
  output?: unknown;
  /**
   * True when the tool returned an error result. Set by the dispatcher from the
   * full `ToolResult.isError` flag so hooks do not need to re-derive it from the
   * `output` shape. Absent when false (no key) to keep the context compact.
   */
  isError?: boolean;
  /**
   * Live grant manager of the executing session — see
   * {@link PreToolUseContext.grantManager}. Injected so the "Once"-grant revoke
   * in the path-approval PostToolUse hook mutates the SAME grant manager the
   * PreToolUse containment check consulted.
   */
  grantManager?: GrantManager;
  /**
   * True when `output` is a subagent's capped/stream-cut partial answer
   * rather than a clean completion. Mirrors `ToolResult.incomplete` (see
   * `agent/providers/anthropic-direct/types.ts`) — additive channel so a
   * hook can branch on the same structured fact the trace layer records,
   * without substring-matching the `[⚠ PARTIAL RESULT…]` banner already
   * present in `output`. Absent for a clean completion or any non-subagent
   * tool.
   */
  incomplete?: boolean;
  /**
   * The subagent's `stopReason` that produced `incomplete: true` (e.g.
   * `tool_use_loop_capped`, `stream_incomplete`). Present only alongside
   * `incomplete: true`; absent otherwise.
   */
  incompleteReason?: string;
}

export interface PreCompactContext {
  event: 'PreCompact';
  sessionId?: string;
  /**
   * 'manual' = /compact command or Telegram /compact. Only 'manual' is emitted today.
   * 'auto' (threshold-based) is reserved for future wiring -- see TODO in query.ts.
   */
  trigger?: 'manual' | 'auto';
}

export interface PostToolUseFailureContext {
  event: 'PostToolUseFailure';
  /** Tool call id shared with the PreToolUse intent. */
  toolUseId?: string;
  sessionId?: string;
  subagentId?: string;
  /**
   * Parent session id when the tool call originates inside a forked subagent
   * (set from {@link AgentConfig.parentSessionId}). Top-level sessions leave
   * this undefined.
   */
  parentSessionId?: string;
  toolName: string;
  /** Tool-call input, carried verbatim from the originating call. */
  input?: unknown;
  /** The error message string from the thrown handler. */
  error: string;
}

export interface StopContext {
  event: 'Stop';
  /** Session id from the REPL session that completed the turn. */
  sessionId?: string;
  /**
   * Parent session id when this Stop fires inside a forked subagent.
   * Top-level sessions leave this undefined.
   */
  parentSessionId?: string;
  /**
   * The parsed terminal-state kind of the turn that just completed, when the
   * surface parses one (REPL only — see `terminal-state.ts`). Absent when the
   * turn emitted no recognizable verdict, or on surfaces that do not parse
   * terminal states. Inlines the cli-layer `TerminalKind` union rather than
   * importing it, keeping the agent layer free of a cli runtime dependency.
   */
  terminalState?: 'done' | 'blocked' | 'asking' | 'interrupted';
  /**
   * True when the completed turn produced observable evidence supporting the
   * Done claim — at least one successful evidence tool AND, if code changed,
   * a verification step afterward (see `doneHasCorroboratingEvidence` in
   * `afk-push.ts`). Only meaningful when `terminalState === 'done'`. Absent
   * on surfaces that do not compute it.
   */
  doneHasCorroboratingEvidence?: boolean;
  /**
   * Code-verification classification for the completed turn. Three states:
   *   - `'no-code-changes'` — no successful edit/write; verification N/A
   *   - `'verified'` — code changed AND verification succeeded afterward
   *   - `'unverified'` — code changed but no verification afterward
   *
   * Distinct from {@link doneHasCorroboratingEvidence}: the boolean answers
   * "is there any evidence behind this Done?"; this field answers "if code
   * changed, was it verified?" The terminal-state gate uses this field to
   * decide whether to inject a code-verification correction (only on
   * `'unverified'`), while the Telegram push uses the boolean for the broader
   * "Done (unverified)" label.
   */
  doneEvidenceClassification?: 'no-code-changes' | 'verified' | 'unverified';
  /**
   * True when this Stop is firing during a same-turn continuation round
   * (issue #2714). A blocking hook that already triggered a continuation in
   * this turn receives this flag so it can decide not to block again —
   * mirroring Claude Code's `stop_hook_active` field in the shell stdin payload.
   *
   * Absent (undefined / falsy) on the first Stop dispatch for a turn.
   * True from the second dispatch onward (i.e. once at least one continuation
   * has already run). Shell hook stdin receives a matching `stop_hook_active`
   * boolean (see hook-executor.ts).
   */
  stopHookActive?: boolean;
  /**
   * 0-based index of the current continuation round within this turn.
   * 0 on the first Stop dispatch (no continuation has run yet).
   * Increments by 1 for every continuation round that fires.
   *
   * Shell hook stdin receives a matching `continuation` number so CC-style
   * hooks can count how many times they have already blocked this turn.
   */
  continuation?: number;
  /**
   * The final assistant text of the completed turn. Populated by
   * `buildStopContext` from the provider-side `assistantText` (or by scanning
   * message history when the direct value is absent). Available so Stop hook
   * handlers can inspect the turn's prose without access to the provider layer.
   * Absent on surfaces that do not compute it.
   */
  assistantText?: string;
  /**
   * Names of tools that executed successfully (no error) in this turn. Lets
   * Stop hook handlers check for instrumentation evidence (hash checks, counter
   * insertions, bypass reruns) without accessing the raw tool-event stream.
   * Absent on surfaces that do not compute it.
   */
  successfulToolNames?: readonly string[];
}

export interface UserPromptSubmitContext {
  event: 'UserPromptSubmit';
  /**
   * The full text of the user's prompt at the moment it is submitted to the
   * REPL loop, after shell injection and forward-manifest stitching but before
   * `runTurn`. Handlers may inspect it for policy enforcement; the
   * `injectContext` return value prepends additional context to this text.
   */
  prompt: string;
  /**
   * Session identifier, propagated from {@link SessionStats.sessionId}.
   * Optional because early turns may not yet have one.
   */
  sessionId?: string;
  /**
   * The resolved model identifier active for this turn — the concrete wire id
   * sent to the provider (e.g. `"claude-sonnet-4-6"`), after alias/slot
   * expansion. Reflects mid-session `/model` switches: each
   * `UserPromptSubmit` carries the model that will actually serve that turn.
   * Absent when the model is not yet known at dispatch time (rare).
   *
   * Shell hooks receive this as `model` in the stdin JSON payload and as
   * `AFK_HOOK_MODEL` in the subprocess environment.
   */
  model?: string;
}

/** Discriminated union — narrow via `switch (context.event)`. */
export type HookContext =
  | SessionStartContext
  | SessionEndContext
  | SubagentStartContext
  | SubagentStopContext
  | PreToolUseContext
  | PostToolUseContext
  | PreCompactContext
  | PostToolUseFailureContext
  | StopContext
  | UserPromptSubmitContext;

/**
 * A hook handler. `signal` is the turn/dispatch {@link AbortSignal} forwarded
 * by `dispatch()`; handlers that await human input (see `longRunning` below)
 * MUST observe it so session/turn teardown can cancel the wait. Synchronous
 * and short-lived handlers can ignore it.
 */
export type HookHandler = (
  context: HookContext,
  signal?: AbortSignal,
) => HookDecision | Promise<HookDecision>;

/**
 * Per-handler registration options.
 *
 * `longRunning` opts the handler out of the per-handler timeout enforced by
 * `dispatch()`. Use ONLY for handlers that legitimately need to await human
 * input (e.g. the path-approval hook calling `elicitationRouter.route()`,
 * which waits indefinitely for an operator who may be away from keyboard).
 * The default 30s per-handler timeout exists to bound hung policy handlers —
 * opting out of it means YOU own teardown: observe the turn `AbortSignal`
 * (passed as the second handler argument) so session/turn abort can still
 * cancel the wait. There is no time-based auto-decline.
 */
export interface RegisterOptions {
  longRunning?: boolean;
  /**
   * Contract: run this handler OFF the dispatch critical path. `dispatch()`
   * enqueues it on a registry-owned serialized chain and returns without
   * awaiting it; its decision is discarded, so it can never block, inject, or
   * see an abort signal. Background handlers run one at a time in enqueue
   * order (two `/clear`s cannot overlap the same handler), each still bounded
   * by the per-handler timeout unless `longRunning`. Owners await completion
   * via {@link HookRegistry.drainBackground}.
   *
   * Only legal for `SessionEnd` (whose decisions are already non-blocking);
   * `register()` throws for any other event. Use for slow best-effort
   * end-of-session work (e.g. the SPINE classifier's model call) so session
   * reset (`/clear`) is not gated on it.
   */
  background?: boolean;
}

export interface HookRegistry {
  /** Register a handler for an event. Returns an unsubscribe function. */
  register(event: HarnessHookEvent, handler: HookHandler, options?: RegisterOptions): () => void;
  /**
   * Dispatch a context through the handlers registered for its event.
   * Throws {@link AbortError} if `signal` aborts before or during dispatch.
   * Throws {@link HookBlockedError} on `decision: 'block'`, `continue: false`,
   * or handler error. Resolves to the last non-blocking decision (or an
   * empty decision if no handlers registered). For SubagentStop, callers
   * inspect the returned decision for `injectContext` and queue it to the
   * parent's input stream.
   *
   * `handlerTimeoutMs` — when set, each individual handler is raced against
   * a deadline. A handler that exceeds the deadline throws a timeout error
   * (observable via debugLog); the dispatch helper's catch path decides
   * whether to swallow or re-throw based on blocking semantics.
   */
  dispatch(
    context: HookContext,
    signal?: AbortSignal,
    handlerTimeoutMs?: number,
  ): Promise<HookDecision>;
  /** Number of handlers registered for an event (useful for tests/debugging). */
  count(event: HarnessHookEvent): number;
  /**
   * Resolve once every background handler enqueued so far (see
   * {@link RegisterOptions.background}) has settled. Never rejects. Optional
   * so hand-rolled test doubles need not implement it; callers use `?.()`.
   */
  drainBackground?(): Promise<void>;
}



/**
 * Resolve the hook registry a provider threads into its per-query dispatcher.
 * Precedence: the query-scoped session registry (`AgentConfig.hookRegistry`,
 * supplied per `provider.query({ config })` — the production path) wins over a
 * constructor-time registry (legacy / test convenience). `undefined` only when
 * neither is set.
 *
 * Single canonical merge point for every provider — do not re-implement the
 * precedence inline. `SessionToolDispatcherOptions.hookRegistry` is a required
 * key, so building a dispatcher without threading this result is a compile
 * error (the c6892c6 plan-mode write-gate regression, made structural).
 */
export function resolveSessionHookRegistry(
  queryScoped: HookRegistry | undefined,
  constructorScoped: HookRegistry | undefined,
): HookRegistry | undefined {
  return queryScoped ?? constructorScoped;
}
