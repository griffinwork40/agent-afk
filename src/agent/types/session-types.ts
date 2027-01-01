/**
 * Session identity, metadata, and the IAgentSession interface.
 * @module agent/types/session-types
 */

import type {
  AccountInfo,
  AgentInfo,
  ApiKeySource,
  ModelInfo,
  PermissionMode,
  SDKStatus,
} from './sdk-types.js';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { AgentModelInput } from './model-types.js';
import type { InputStreamRef } from './permission-types.js';
import type {
  Message,
  MessageChunk,
  ResponseMetadata,
  SendMessageOptions,
  StructuredMessageOptions,
} from './message-types.js';
import type {
  ModelFallbackReason,
  ProviderCommandInfo,
  ProviderCompactResult,
  ProviderContextUsage,
  ProviderMcpServerStatus,
  ProviderQuery,
  ProviderRewindConversationResult,
  RewindTarget,
} from '../provider.js';
import type { CompactionNotice } from '../compaction-notice.js';
import type { HookRegistry } from '../hooks.js';
import type { MessageJournal } from '../journal/types.js';
import type { ZodType } from 'zod';
import type { UsageLimitProvider } from '../../utils/errors.js';

/** Agent session state */
export type SessionState = 'idle' | 'processing' | 'streaming' | 'compacting' | 'closed';

/** Snapshot of the Claude session identity / persistence configuration. */
export interface SessionIdentity {
  sessionId?: string;
  /** Explicit session ID configured at construction time */
  configuredSessionId?: string;
  /** Resumed source session ID, when applicable */
  resume?: string;
  /** Resume boundary assistant message UUID */
  resumeSessionAt?: string;
  /** Continue the most recent persisted session in cwd */
  continue?: boolean;
  /** Fork resumed session state into a new session */
  forkSession?: boolean;
  /** Whether the SDK should persist the session on disk */
  persistSession: boolean;
}

/** Runtime metadata surfaced by the native Claude SDK. */
export interface SessionMetadata {
  sessionId?: string;
  model?: string;
  /**
   * Set when the session switched to the `models.fallback` model. `model`
   * above already names the fallback; this keeps what it replaced, why, and
   * the notice sentence, for surfaces that read a run after the fact (the
   * daemon) instead of consuming the event stream. Cleared by an explicit
   * model switch.
   */
  modelFallback?: { from: string; to: string; reason: ModelFallbackReason; text: string };
  permissionMode?: PermissionMode;
  cwd?: string;
  tools?: string[];
  slashCommands?: string[];
  skills?: string[];
  plugins?: Array<{ name: string; path: string }>;
  mcpServers?: Array<{ name: string; status: string }>;
  apiKeySource?: ApiKeySource;
  claudeCodeVersion?: string;
  outputStyle?: string;
  status?: SDKStatus;
  /**
   * `true` when skills were discovered by the skill-bridge but the session has
   * no `skillExecutor` — meaning the model cannot invoke `skill`, `agent`, or
   * `compose` tools. This is the normal state for sessions created via the
   * public SDK (`AgentSession` / `query()` / `queryText()`) without executor
   * wiring. CLI/REPL/Telegram/web/daemon surfaces always wire executors, so
   * this field is absent (or `false`) there. SDK callers clear it by passing
   * `executors` from `createWiredExecutors()` with the `skill` tool enabled.
   *
   * Embedders can inspect this field after `waitForInitialization()` to decide
   * whether to display their own warning or proxy to a fully-wired surface.
   * See `docs/sdk-surface.md` for the full explanation.
   */
  reducedToolSurface?: boolean;
}

/**
 * Structural shape for a `panel` OutputEvent payload. The CLI renderer
 * (`src/cli/render.ts` `card()`) defines the strict `CardSpec` whose `kind`
 * is a literal-union; this interface is a structural subset so the agent
 * layer doesn't depend on CLI rendering types. CardSpec is assignable to
 * PanelSpec by construction.
 */
export interface PanelSpec {
  /** Visual category — narrowed by the renderer to `CardKind` at render time. */
  kind: string;
  /** Optional title shown as a chip in the panel header. */
  title?: string;
  /** Body content. Strings split on `\n`; arrays joined line-by-line. */
  body: string | string[];
}

/**
 * Semantic category for a `notice` OutputEvent / ProviderEvent.
 *
 * Exported as a named union to enable exhaustive switch checks in consumers.
 * New notice kinds must be added here so downstream switch statements are
 * flagged by the TypeScript compiler.
 */
export type NoticeKind = 'truncation' | 'refusal' | 'fast-tier' | 'image-omitted' | 'model-fallback' | 'send-waiting' | 'compaction';

/** Output stream event types */
export type OutputEvent =
  | { type: 'message'; message: Message }
  | { type: 'chunk'; chunk: MessageChunk }
  | { type: 'error'; error: Error }
  | { type: 'done'; metadata?: ResponseMetadata }
  // Lane D additions — richer streaming surfaces gated by
  // Options.agentProgressSummaries / Options.includePartialMessages /
  // Options.promptSuggestions. Consumers can ignore these and keep
  // receiving the legacy events unchanged.
  | { type: 'progress'; progress: ProgressEvent }
  | { type: 'suggestion'; suggestion: string }
  // Mid-stream retry marker (anthropic-direct overload re-drive). Surfaces
  // that accumulate streamed content deltas reset their current-round buffer
  // on this event so the re-streamed text does not visibly duplicate. See
  // ProviderEvent 'stream.retry' for the full contract.
  | { type: 'stream_retry' }
  // Live rate-limit / backoff marker. Emitted while the anthropic-direct
  // provider is throttled (429/503/529 + retry-after) and the SDK is sleeping
  // out the backoff inside a single request. Surfaces that render a live status
  // banner show `rate-limited · retrying in ~Ns` for the duration; unlike
  // `stream_retry` it does NOT invalidate already-streamed text. See
  // ProviderEvent 'rate_limit' for the full contract.
  | { type: 'rate_limit'; retryAfterMs?: number }
  // Skill-emitted panel/card payload. Skills call `emitCard(spec)` from
  // `src/skills/_lib/emit-card.ts`; the renderer flushes pending content
  // and renders via `card(spec)` from `src/cli/render.ts`.
  | { type: 'panel'; spec: PanelSpec }
  // Display-only harness notice (issue #970). Renders on live surfaces;
  // never enters conversationHistory or a subagent's finalMessage. See
  // ProviderEvent 'notice' for the full contract and exhaustiveness mandate.
  | {
      type: 'notice';
      /** Short operator-facing message (one sentence, no markdown). */
      text: string;
      /** Semantic category — guides rendering and programmatic branching. */
      kind: NoticeKind;
      /** Set on `kind: 'model-fallback'`: the model switch that just happened. */
      fallback?: { from: string; to: string; reason: ModelFallbackReason };
      /** Present exactly when `kind` is `'compaction'`: automatic compaction started or ended. */
      compaction?: CompactionNotice;
    }
  // Live tool-activity marker (Phase 2, issue #516). Mirrors ProviderEvent
  // 'tool.activity'. Reports the tool calls ACTUALLY running at this instant,
  // pushed from inside the dispatcher's concurrency pool while the batch is
  // still in flight, so the TUI can display a truthful `[×N]` indicator.
  // Every observed membership change is relayed: `activeCount >= 2` is a
  // genuine parallel wave; `activeCount === 1` clears the badge when a wave
  // drops to one straggler; `activeCount === 0` confirms the wave drained.
  // See ProviderEvent 'tool.activity' for the full contract.
  | {
      type: 'tool-activity';
      /** Number of tool handlers running right now (0, 1, or >= 2). */
      activeCount: number;
      /** Ids of the tool calls running right now. Empty when the wave drained. */
      activeToolUseIds: string[];
    }
  // Usage-limit pause/resume events emitted by the provider layer when an
  // OAuth subscription limit is hit and the provider is waiting to auto-resume.
  | {
      type: 'paused';
      reason: 'usage-limit';
      resetsAt?: Date;
      accountId?: string;
      /**
       * Mirror of {@link import('../provider.js').ProviderEvent.paused.autoResume} —
       * whether the provider will auto-wait + replay the turn (true) or surface
       * an error next (false). UI layers use this to choose between
       * "no need to retype" and "send the message again" copy.
       */
      autoResume?: boolean;
      /**
       * Mirror of {@link import('../provider.js').ProviderEvent.paused.waitDeadline}.
       * Absolute wall-clock deadline by which this park will end (resume or
       * surface error). Watchdog/ceiling arithmetic prefers this over `resetsAt`
       * when present. Never shown to users as "resumes at X" copy.
       */
      waitDeadline?: Date;
      /**
       * Mirror of {@link import('../provider.js').ProviderEvent.paused.provider}.
       * Absent = unknown; UI layers render the legacy Claude copy for it.
       */
      provider?: UsageLimitProvider;
      /** Mirror of {@link import('../provider.js').ProviderEvent.paused.plan}. */
      plan?: string;
    }
  // Network-retry pause: the network-retry tier is backing off after a transient
  // transport error. The turn will be replayed automatically; `autoResume: true`
  // so the UI can render "no need to retype" copy. Mirrors
  // {@link import('../provider.js').ProviderEvent} `paused` with `reason: 'network'`.
  | {
      type: 'paused';
      reason: 'network';
      autoResume: true;
      /** Absolute deadline after which the original error surfaces (5 min). */
      waitDeadline: Date;
      /** 1-based attempt count at the time of this pause event. */
      attempt: number;
    }
  | {
      type: 'resumed';
      hotSwapped: boolean;
      accountId?: string;
    }
  // Subagent lifecycle marker (Wave 0-C). Mirrors the trace-level
  // 'subagent_lifecycle' event so live surfaces can display per-fork
  // status (started / succeeded / failed / cancelled) and cost/timing
  // metadata without scraping the witness trace. Wave 1 handles emission.
  | {
      type: 'subagent_lifecycle';
      subagentId: string;
      status: 'started' | 'succeeded' | 'failed' | 'cancelled';
      model?: string;
      agentType?: string;
      durationMs?: number;
      totalCostUsd?: number;
      outputBytes?: number;
      errorClass?: string;
      errorMessage?: string;
      promptHead?: string;
      /** Number of turns the subagent completed (present on succeeded events). */
      turnCount?: number;
      /** Provider stop reason from the subagent's last turn (present on succeeded events). */
      stopReason?: string;
      /**
       * The tool_use_id of the `agent` / `compose` call that dispatched this
       * subagent — links a subagent card to the tool row that spawned it,
       * enabling topology rendering. Present on 'started' events only.
       */
      parentToolUseId?: string;
      /**
       * True when the subagent technically succeeded but its output indicated
       * it could not complete the task (scope_check refusal, Blocked terminal
       * state). Present on 'succeeded' events only.
       */
      blocked?: true;
      /** `<source>: <short reason>`; present only alongside `blocked: true`. */
      blockedReason?: string;
    }
  // Background-job state marker (Wave 0-C). Surfaces job transitions
  // (started / completed / failed / cancelled / delivered) to live UIs
  // without requiring a separate polling channel. Wave 1 handles emission.
  | {
      type: 'background_job';
      jobId: string;
      status: 'started' | 'completed' | 'failed' | 'cancelled' | 'delivered';
      label?: string;
    }
  // Plan-mode transition marker (Wave 0-C). Emitted when the session
  // enters or exits plan mode so surfaces can update their rendering
  // without parsing assistant text. Wave 1 handles emission.
  | {
      type: 'plan_mode';
      mode: PermissionMode;
    }
  // MCP server status change (#4064 item 3). Emitted when a configured
  // server's status changes (startup failure, mid-session disconnect, or
  // oauth_pending) so embedders can show accurate health UI without polling
  // mcpServerStatus(). Also emitted at session-init for every non-healthy
  // server — but OutputBroadcast has no replay, so getOutputStream() must
  // be subscribed BEFORE awaiting waitForInitialization() to observe the
  // startup snapshot. Late subscribers should poll mcpServerStatus() instead.
  | {
      type: 'mcp_server_status';
      /** Operator-assigned name (from .mcp.json / mcpServers config key). */
      serverName: string;
      /**
       * Current server state as seen by the session layer:
       * - 'error'         — failed to start or mid-session transport error
       * - 'oauth_pending' — waiting for user to complete the OAuth flow
       * - 'disconnected'  — transport closed, no reconnect will be attempted
       *
       * Reserved (not yet emitted by any code path):
       * - 'connected'     — healthy (intended for future reconnect-success events)
       */
      status: 'error' | 'oauth_pending' | 'connected' | 'disconnected';
      /** Raw error message (sanitised, secrets redacted). Present when status is 'error' or 'disconnected'. */
      reason?: string;
    };

/** Summary of in-flight subagent / task progress, emitted by the SDK. */
export interface ProgressEvent {
  taskId: string;
  description: string;
  summary?: string;
  /** Completed tool rounds, distinct from the tool call count. */
  roundsUsed?: number;
  budget?: number;
  lastToolName?: string;
  totalTokens: number;
  toolUses: number;
  durationMs: number;
}

/** Metadata for routing progress events to a subagent sink. */
export interface SubagentProgressMeta {
  /** Resolved display metadata for the skill tool entry keyed by parentId. */
  skillIdentity?: import('./skill-identity.js').SkillIdentity;
  subagentId: string;
  parentId?: string;
  agentType?: string;
  /** Resolved model string for the subagent (e.g. `'claude-sonnet-4-6'`). Used
   * by the REPL renderer to color the `◉` turn-root glyph by model tier. */
  model?: string;
}

/** Ambient sink function for subagent progress streaming. */
export type SubagentProgressSink = (
  event: OutputEvent,
  meta: SubagentProgressMeta,
) => void;

/** Result of a rewindFiles operation (SDK type). */
export interface RewindFilesResult {
  canRewind: boolean;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
  /** Per-path restore failures (never silently partial). */
  failures?: Array<{ path: string; error: string }>;
  /** Paths changed outside the agent since the last recorded state. */
  conflicts?: string[];
  /**
   * Human-readable warnings for bash calls in the rewound range that were not
   * fully captured. See {@link import('../provider.js').ProviderRewindResult.uncaptured}.
   */
  uncaptured?: string[];
  /** Dry-run only. See {@link import('../provider.js').ProviderRewindResult.observed}. */
  observed?: Record<string, string>;
}

/** Agent SDK wrapper instance interface */
export interface IAgentSession {
  readonly state: SessionState;
  readonly sessionId?: string;
  /**
   * The session's configured working directory, if any. Mirrors
   * {@link AgentConfig.cwd} for callers that need to inherit it (e.g.
   * forking subagents that must share the parent's worktree). `undefined`
   * means "use the Node host's `process.cwd()`".
   */
  readonly cwd?: string;

  /**
   * The session's lifecycle hook registry, if any. Exposed so a
   * {@link SubagentManager} can resolve the registry to dispatch
   * SubagentStart/SubagentStop against (and thread into forked children) from
   * the forking *parent* at fork time — the production wiring path, since the
   * registry is typically constructed after the manager. `undefined` when the
   * session runs without hooks (e.g. tests, bare harnesses).
   */
  readonly hookRegistry?: HookRegistry;
  /**
   * The session's message journal, if any. Exposed so forks journal to
   * `messageJournal.forSubagent(childId)` (never to this journal itself); see
   * the invariant in ../subagent/fork-child-config.ts.
   */
  readonly messageJournal?: MessageJournal;

  sendMessage(content: string, options?: SendMessageOptions): Promise<Message>;
  sendMessageStream(content: string | ContentBlockParam[]): AsyncIterable<OutputEvent>;

  /**
   * Send a message and return its assistant response parsed against a Zod
   * schema. Extracts a JSON payload from the reply (last fenced ```json block
   * or last balanced object) and validates it; on mismatch, re-prompts the
   * model with the validation error up to `maxRetries` times (default 2)
   * before throwing. Mirrors the Claude Agent SDK's `outputFormat:
   * json_schema`. Composes `sendMessage` turns — no streaming-path changes.
   *
   * Optional (`?`) so adding it does not break external implementers of
   * `IAgentSession`. `AgentSession` always implements it; the library
   * `query()`/`queryStructured()` path calls it on the concrete class, never
   * through this interface.
   */
  sendMessageStructured?<T>(
    content: string,
    schema: ZodType<T>,
    options?: StructuredMessageOptions,
  ): Promise<T>;

  interrupt(): Promise<void>;

  /**
   * Set a callback invoked at each tool-call boundary (between tool-result
   * commit and next model API call) to inject a steering message. Pass
   * `undefined` to clear. Optional — providers that don't support inter-round
   * injection silently ignore it.
   */
  setBeforeNextRound?(cb: (() => string | undefined) | undefined): void;

  /**
   * Wire or update Stop-hook delivery callbacks. Called by surfaces (REPL,
   * Telegram, daemon) after session construction so each surface can supply
   * its own `getHasNextTurn` / `onStopInjectContext` / display callbacks.
   * The runner reads these lazily on each `done` event.
   */
  wireStopHook?(wiring: StopWiring): void;

  /**
   * Tear down the SDK conversation and rebuild it from the same config.
   * Used by `/clear` so the model genuinely loses prior-turn context —
   * forwarding the literal string `/clear` to a provider does not.
   */
  reset(): Promise<void>;

  /**
   * Internal abort signal. Fires when {@link IAgentSession.interrupt} is called,
   * when the external `abortSignal` fires, or when a turn times out.
   */
  readonly abortSignal: AbortSignal;

  /**
   * Pre-abort the session with a caller-supplied reason BEFORE calling
   * {@link IAgentSession.close}. Signal handlers (SIGINT/SIGTERM/SIGHUP)
   * and other external-teardown surfaces use this so `deriveClosureReason`
   * sees a non-'closed' reason and the trace records reason='abort'
   * instead of misclassifying user interrupts as 'model_end_turn'.
   *
   * Contract: `reason` must NOT be 'closed' (reserved for the internal
   * close() path) and must NOT start with 'Budget ' or contain 'timed out'
   * (reserved for budget/timeout classification). Violations throw.
   * Idempotent: a no-op once the signal is already aborted.
   */
  abort(reason: string): void;

  setModel(model?: AgentModelInput): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;

  /**
   * Return and CLEAR any implement-turn queued by an approved `exit_plan_mode`
   * tool call. Atomically applies the deferred permission-mode flip (closing the
   * mid-turn TOCTOU window) then returns BOTH the seed message AND the mode it
   * flipped to. The REPL drains this post-turn: it mirrors `mode` onto
   * `stats.permissionMode` (the value the plan-mode gate and prompt read — see
   * #495) and auto-submits `message` as a fresh user turn (reproducing
   * `/plan off`'s save-and-implement handoff). Returns `undefined` when nothing
   * is pending (or when the deferred flip rejected and the seed was dropped).
   */
  takePendingPlanExitSeed(): Promise<{ message: string; mode: PermissionMode } | undefined>;

  waitForInitialization(): Promise<SessionMetadata>;

  getSessionIdentity(): SessionIdentity;
  getSessionMetadata(): SessionMetadata;
  /**
   * Get the provider-neutral session handle. The shape is consistent across
   * Anthropic and OpenAI Codex backends; consumers that need provider-specific
   * escape hatches (e.g. the Anthropic SDK's `reloadPlugins()`) cast the
   * returned object at the call site.
   */
  getQuery(): ProviderQuery;
  getLastResponseMetadata(): ResponseMetadata | null;
  getOutputStream(): AsyncIterable<OutputEvent>;

  /**
   * Return a snapshot copy of the conversation history. Each entry is a
   * user or assistant message (including tool_use / tool_result blocks).
   * The array is disconnected from the session's internal state — mutations
   * do not propagate.
   *
   * Optional to preserve backward-compat with external implementers who did
   * not implement this method before it was added to the interface.
   */
  getHistory?(): readonly Message[];

  /**
   * Get a narrow reference to the session's input channels.
   *
   * `pushUserMessage` starts a standalone turn (live steering);
   * `queueFrameworkContext` holds hook-generated context (SubagentStop
   * `injectContext`) to be prepended to the next real user message so it can
   * never displace one. See `InputStreamRef` for the full contract.
   */
  getInputStreamRef(): Pick<InputStreamRef, 'pushUserMessage' | 'queueFrameworkContext' | 'withdrawFrameworkContext'>;

  supportedCommands(): Promise<ProviderCommandInfo[]>;
  supportedModels(): Promise<ModelInfo[]>;
  supportedAgents(): Promise<AgentInfo[]>;
  getContextUsage(): Promise<ProviderContextUsage>;
  mcpServerStatus(): Promise<ProviderMcpServerStatus[]>;
  accountInfo(): Promise<AccountInfo>;

  /** Rewind files to a prior user message (when file checkpointing is enabled). */
  rewindFiles?(
    userMessageId: string,
    options?: import('../provider.js').RewindFilesOptions
  ): Promise<RewindFilesResult>;

  /**
   * Compact older history into a synthetic preamble. Providers that don't
   * support compaction (e.g. Codex) return `{ compacted: false, reason:
   * 'not-supported' }` instead of throwing.
   */
  compact(): Promise<ProviderCompactResult>;

  /**
   * Enumerate the genuine user-text turns for the "edit a previous message"
   * rewind picker, newest-first. Empty when the provider manages history
   * opaquely (no rewind support).
   */
  listRewindTargets(): RewindTarget[];

  /**
   * Rewind the conversation to a `turnIndex` from {@link listRewindTargets}:
   * discard that user turn and everything after it, returning the removed
   * message's text as `reloadText` for reload-and-edit. `rewound: false`
   * (with a `reason`) on any no-op — session busy, invalid target, or a
   * provider without rewind support.
   */
  rewindConversation(turnIndex: number): Promise<ProviderRewindConversationResult>;

  close(): Promise<void>;
}

/**
 * A surface's Stop-hook delivery callbacks, supplied via
 * `IAgentSession.wireStopHook`. The session reads the CURRENT wiring on every
 * turn end (never a construction-time copy), so wiring after construction, or
 * re-wiring a swapped-in session, takes effect on the next turn.
 */
export interface StopWiring {
  /**
   * `true` on surfaces with a next user turn (REPL, Telegram per-chat): a Stop
   * `injectContext` goes to `onStopInjectContext`. `false` on one-shot surfaces
   * (daemon/cron task, `afk chat`): it is dropped with a `stop_inject_dropped`
   * trace event.
   */
  getHasNextTurn: () => boolean;
  /** Stash the string and prepend it to the next outbound user message. */
  onStopInjectContext?: (text: string) => void;
  /** A Stop handler blocked (log-only until same-turn continuation lands). */
  onStopBlocked?: (reason: string | undefined) => void;
  /** A Stop handler exceeded STOP_HOOK_HANDLER_TIMEOUT_MS. */
  onStopTimeout?: () => void;
  /**
   * Finding 2: set to `true` by `buildBeforeTurnEnd` after the provider seam
   * dispatches Stop. Checked by `dispatchTurnStop` in turn-stream-runner.ts to
   * avoid firing Stop twice on the same turn. Reset per turn by the session.
   *
   * @internal Runtime bookkeeping mutated by the session harness; not part of
   * the public surface contract. Surfaces must not set or read it.
   */
  stopDispatchedBySeam?: boolean;
}
