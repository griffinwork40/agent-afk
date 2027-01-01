/**
 * Model provider abstraction.
 *
 * Decouples `AgentSession` from any single model SDK. A provider owns a
 * single backend session (an Anthropic Claude Agent SDK query, an OpenAI
 * Codex thread, etc.) and translates its native event stream into the
 * harness-native {@link ProviderEvent} shape. The shared stream consumer
 * (`src/agent/session/stream-consumer.ts`) only understands these normalized
 * events — the Anthropic Zod schemas, the Codex `ThreadEvent` union, etc.
 * are entirely internal to each adapter.
 *
 * Two bundled providers live under `src/agent/providers/`:
 *   - `anthropic-direct/` — wraps `@anthropic-ai/sdk` Messages API (default).
 *   - `openai-compatible/` — wraps the official `openai` npm package and
 *     supports any OpenAI-compatible endpoint via `baseURL`.
 *
 * Selection is model-based by default (see `resolveProvider`). A caller
 * may still inject a fully custom `ModelProvider` via `AgentConfig.provider`.
 *
 * @module agent/provider
 */
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { AgentConfig } from './types/config-types.js';
import type { ToolFailureClass } from './trace/types.js';
import type { UsageLimitProvider } from '../utils/errors.js';
import type { OneShotStopReason } from './providers/anthropic-direct/oneshot.js';
import type { CompactionNotice } from './compaction-notice.js';

/**
 * Normalized session identity emitted on the synthetic `session.init` event.
 *
 * Fields that the underlying provider does not surface are optional; the
 * consumer merges them onto {@link SessionMetadata} as-is.
 */
export interface ProviderSessionInfo {
  sessionId: string;
  model?: string;
  permissionMode?: string;
  cwd?: string;
  tools?: string[];
  slashCommands?: string[];
  skills?: string[];
  plugins?: Array<{ name: string; path: string }>;
  mcpServers?: Array<{ name: string; status: string }>;
  apiKeySource?: string;
  /** Provider version string (e.g. `claude_code_version`, codex CLI version). */
  version?: string;
  outputStyle?: string;
}

/**
 * Normalized token / cost usage for a single completed turn.
 *
 * Providers that don't surface a particular field leave it undefined. The
 * `raw` escape hatch carries the provider's full usage object for callers
 * that want provider-specific extensions.
 */
export interface ProviderUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /**
   * The model's context-window occupancy after the MOST RECENT model call of
   * the turn (the last tool-loop round) — i.e. "how full is the window right
   * now", used for the context-usage % and auto-compaction.
   *
   * Distinct from `inputTokens`/`outputTokens`, which `sumProviderUsage`
   * accumulates CUMULATIVELY across rounds (billing). The footprint is a
   * single-round measurement and must NOT be summed: each round re-sends the
   * whole prior conversation as `cache_read`, so adding cumulative input on
   * top of the latest `cache_read` double-counts everything already cached.
   *
   * Computed per-provider because the cache accounting differs:
   *   - Anthropic: `input_tokens` EXCLUDES cache (docs: "tokens which were not
   *     read from or used to create a cache"), so
   *     footprint = input + cache_read + cache_creation + output.
   *   - OpenAI-compatible: `prompt_tokens` already INCLUDES cached tokens
   *     (`cached_tokens` is a subset), so footprint = prompt + completion
   *     (= input + output); adding cache would double-count.
   *
   * Optional: consumers fall back to `computeUsedTokens` (input + output) when
   * a provider has not populated it.
   */
  contextWindowTokens?: number;
  /**
   * Billing-normalized token counts (#3878). Additive: every legacy field above
   * keeps its meaning. Unlike `cachedInputTokens`/`cacheCreationTokens` (latest
   * round only — context occupancy), every field here is SUMMED across rounds
   * by `sumProviderUsage`, and `uncachedInput` EXCLUDES cache reads on every
   * provider (OpenAI's subset `cached_tokens` is subtracted once, at translate
   * time). Absent when the provider reported no usage.
   */
  billing?: BillingUsage;
  totalCostUsd?: number;
  /**
   * Cost of the model calls in this usage that were served from subscription
   * overage (#4883), summed per response. Present (possibly 0) only when at
   * least one summed response carried `anthropic-ratelimit-unified-*` headers;
   * absent means "not measured". Paired with `overageRequests`.
   */
  overageCostUsd?: number;
  /** Count of overage-flagged responses; same presence rule as `overageCostUsd`. */
  overageRequests?: number;
  stopReason?: string | null;
  durationMs?: number;
  durationApiMs?: number;
  isError?: boolean;
  resultSubtype?: string;
  modelUsage?: Record<string, unknown>;
  permissionDenials?: unknown[];
  errors?: string[];
  raw?: Record<string, unknown>;
}

/**
 * Contract: billing-semantics token counts for one or more model calls.
 * `uncachedInput + cacheRead + cacheWrite` is the full prompt across the summed
 * calls; hit rate = `cacheRead / (uncachedInput + cacheRead + cacheWrite)`.
 *
 * `provider` is one of:
 *   - `'anthropic'` — Anthropic Messages API adapter (sessions recorded
 *     before the canonical-id change used `'anthropic-direct'`).
 *   - `'openai-compatible'` — OpenAI-compatible adapter.
 *   - `'mixed'` — sentinel emitted by `sumBillingUsage` when two records from
 *     different providers are summed (e.g. a multi-provider child session).
 *     Per-provider cache-hit metrics are not meaningful for a `mixed` bucket;
 *     only the `total` counters should be used. `BillingRollup.snapshot().byProvider`
 *     will surface a `'mixed'` key when this occurs. `billingLifecycleFields`
 *     propagates `provider` (including `'mixed'`) into `subagent_lifecycle`
 *     payloads so the sentinel is visible in the trace.
 *
 * Rollups are split by `provider` via `BillingRollup` (schema:
 * `BillingRollupSchema` in `trace/events.billing.ts`); analytics consumers
 * must treat `byProvider` as an open map and handle unexpected keys gracefully.
 */
export interface BillingUsage {
  provider: string;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** Provider-native progress event (long subagent / tool run summaries). */
export interface ProviderProgress {
  taskId: string;
  description: string;
  summary?: string;
  roundsUsed?: number;
  budget?: number;
  lastToolName?: string;
  totalTokens: number;
  toolUses: number;
  durationMs: number;
}

/**
 * Why a provider asked to switch the main session to its fallback model
 * (`models.fallback`). See the `model.fallback_request` ProviderEvent.
 */
export type ModelFallbackReason = 'usage-limit' | 'credit-exhausted' | 'model-rejected';

/** Harness-native event lane emitted by every `ProviderQuery`. */
export type ProviderEvent =
  | { type: 'session.init'; info: ProviderSessionInfo }
  | {
      type: 'session.status';
      sessionId: string;
      status?: string | null;
      permissionMode?: string;
    }
  | { type: 'delta.text'; text: string; sessionId?: string }
  | { type: 'delta.reasoning'; text: string; sessionId?: string }
  | { type: 'assistant.message'; text: string; sessionId?: string }
  | {
      /**
       * Display-only harness notice — carries an operator-facing message that
       * must render on live surfaces (REPL, Telegram, chat) but MUST NOT enter
       * `conversationHistory`, become a subagent's `finalMessage`, or appear in
       * `input.messages`. Distinct from `assistant.message` so the zero-output
       * detection chain in `handle.ts` remains reachable for textless turns.
       *
       * Contract (exhaustiveness): every consumer that switches on ProviderEvent
       * must add an explicit `case 'notice':` arm. Failing to do so leaves the
       * notice silently dropped — the same visibility gap this event exists to
       * close. No @anthropic-ai/sdk import — this is a harness-owned type.
       */
      type: 'notice';
      /** Short human-readable operator message (one sentence, no markdown). */
      text: string;
      /**
       * Semantic category of the notice. Guides rendering (icon, color) and
       * lets consumers programmatically distinguish notice classes without
       * substring-matching `text`. Extend as new harness notice classes emerge.
       */
      kind: 'truncation' | 'refusal' | 'fast-tier' | 'image-omitted' | 'model-fallback' | 'compaction';
      /** Set on `kind: 'model-fallback'`: the switch the router just made. */
      fallback?: { from: string; to: string; reason: ModelFallbackReason };
      /** Present exactly when `kind` is `'compaction'`: automatic compaction started or ended. */
      compaction?: CompactionNotice;
      sessionId?: string;
    }
  | {
      type: 'tool.use.start';
      toolUseId: string;
      toolName: string;
      toolInput: string;
      /** Raw JSON-serialized tool input object — used by facet derivation for exact field extraction. */
      toolInputRaw?: string;
      /**
       * Contract: `true` marks a PENDING paint — the block was announced but its
       * arguments have not finished streaming, so `toolInput` is a placeholder
       * rather than real content. anthropic-direct emits `tool.use.start` twice
       * per call: once at `content_block_start` (pending, args still arriving via
       * `input_json_delta`) and again before dispatch (complete). Live surfaces
       * want the early paint; anything PERSISTING a record must skip `pending`
       * or it writes a duplicate with placeholder args. Absent means complete —
       * openai-compatible emits only the complete event and never sets this.
       */
      pending?: true;
      /**
       * Pre-classified bash mutation/verification booleans, computed from the FULL
       * raw command before the 160-char `toolInput` summary is applied. Present only
       * for `bash` tool calls; absent for all other tools.
       *
       * Carrying these two booleans — rather than the raw command — keeps secret
       * command text out of at-rest storage (the raw command is never persisted;
       * only these derived, non-sensitive flags flow through the event pipeline).
       * Done-evidence classification reads these instead of the truncated `toolInput`
       * so a mutation or verification after char 160 is never invisible.
       */
      isMutatingBash?: boolean;
      isVerificationBash?: boolean;
      sessionId?: string;
    }
  | {
      type: 'tool.use';
      summary: string;
      toolUseIds?: string[];
      sessionId?: string;
    }
  | {
      type: 'tool.output';
      toolUseId: string;
      content: string;
      isError?: boolean;
      /**
       * Plumbed from `ToolResult.truncated` — `true` when the handler hit
       * its output-byte cap and forcibly truncated the buffer (e.g. bash's
       * 100KB SIGKILL path or post-close slice). Distinct from `isError`:
       * an overflowed command may still have exited 0. Consumers
       * (subagent traces, hooks) that need to distinguish "got 100KB of
       * legitimate output" from "got 100KB then killed" read this field
       * rather than substring-scanning `content` for the `[output
       * truncated …]` sentinel.
       */
      truncated?: boolean;
      /**
       * Absolute path to the full bash output capture file when `truncated`
       * is true and the middle was retained on disk (not a SIGKILL). Absent
       * for all non-bash tools and for the SIGKILL overflow path where the
       * middle bytes were never collected. TUI-only — the model never sees it.
       */
      capturePath?: string;
      sessionId?: string;
      /**
       * Originating tool name. Used by `buildToolOutputEvent` to look up
       * per-tool display formatters in `src/agent/tools/render-registry.ts`,
       * and available to hooks/metrics/logging. Optional because not every
       * provider can supply it (the OpenAI Codex adapter synthesizes some
       * `tool.output` events from raw SDK item shapes that don't carry the
       * tool name); when absent, the renderer falls back to its existing
       * preview path.
       */
      toolName?: string;
      /**
       * Concurrency-batch membership, plumbed from `ToolResult.batchIndex` /
       * `.batchSize` (set by the dispatcher's `executeBatch`). `batchSize > 1`
       * means this call ran in a parallel wave; `=== 1` (or absent) means it
       * ran alone. The interactive tool-lane reads these to badge a parallel
       * wave distinctly from back-to-back sequential dispatch. Optional: absent
       * on the single-tool `execute()` path and on providers that don't batch.
       */
      batchIndex?: number;
      batchSize?: number;
      /**
       * Plumbed from `ToolResult.incomplete` — `true` when this result carries
       * a subagent's capped/stream-cut partial answer rather than a clean
       * completion. Distinct from `truncated` (tool-OUTPUT byte-cap slicing):
       * a subagent result can be `incomplete` with no truncation involved at
       * all. Lets non-model consumers (subagent traces, hooks) branch on the
       * same fact `annotateIfIncomplete` banners into `content` without
       * substring-matching that banner text. Both providers expose this
       * symmetrically. Absent for a clean completion or any non-subagent tool.
       */
      incomplete?: boolean;
      /**
       * The subagent's `stopReason` that produced `incomplete: true` (e.g.
       * `tool_use_loop_capped`, `stream_incomplete`). Present only alongside
       * `incomplete: true`; absent otherwise.
       */
      incompleteReason?: string;
      /**
       * Compose only: number of partial DAG nodes, plumbed from
       * `ToolResult.partialNodeCount`. Present only alongside
       * `incomplete: true` (#2978).
       */
      partialNodeCount?: number;
      /**
       * Plumbed from `ToolResult.failureClass` — WHY this call returned
       * `isError: true`. Present only alongside `isError: true`; an absent
       * class on an errored result means "unclassified failure", which is the
       * pre-classification default and is never treated as benign.
       *
       * The interactive tool-lane reads this to render a rejection the system
       * issued on purpose (permission gate, hook block, domain policy) with a
       * neutral glyph instead of a red `✗`, so an agent probing a gated tool
       * mid-run does not look like a fault (#75). Non-render consumers
       * (`receipt.ts`, the trace writer) already read the same field off the
       * dispatcher result directly.
       */
      failureClass?: ToolFailureClass;
      /**
       * Wall-clock milliseconds from tool invocation to settle, set by the
       * bash handler and plumbed here so the TUI can surface it in the outcome
       * line. Not model-facing. Optional — absent for non-bash tools and for
       * providers that don't supply it.
       */
      durationMs?: number;
      /**
       * Numeric process exit status for bash commands when the OS reports one.
       * Present for normal close results (including 0 and non-zero), absent for
       * timeout/abort/spawn-error/signal-only outcomes.
       */
      exitCode?: number;
    }
  | {
      /**
       * Live tool-activity marker (Phase 2, issue #516).
       *
       * Invariant: this reports OBSERVED parallelism, not predicted. The
       * dispatcher's concurrency pool calls back from inside each worker — on
       * start and on settle — so `activeToolUseIds` is exactly the set of
       * handlers running at that moment. Provider generators relay the event
       * while `executeBatch` is still pending, which is what lets the TUI badge
       * a wave DURING execution rather than after it. A queued, deferred, or
       * hook-blocked call is absent by construction, so a later group is never
       * announced before it actually starts.
       *
       * Every observed membership change is emitted. `activeCount >= 2` is a
       * genuine parallel wave; `activeCount === 1` immediately clears the badge
       * when a wave drops to one straggler; `activeCount === 0` confirms the wave
       * drained. Surfaces never render `[×1]`.
       *
       * `activeCount` is redundant with `activeToolUseIds.length` and is
       * carried for consumers that only need the width; producers MUST keep
       * them consistent.
       */
      type: 'tool.activity';
      /** Number of tool handlers running right now. */
      activeCount: number;
      /** Ids of the tool calls running right now. Empty when the wave drained. */
      activeToolUseIds: string[];
      sessionId?: string;
    }
  | {
      /**
       * Sidecar render-only event for file-mutation tools. Emitted by the
       * provider loop AFTER the corresponding `tool.output` event, keyed by
       * `toolUseId`. Carries a structured diff that the CLI / Telegram /
       * JSON-output surfaces can render without parsing strings — and that
       * provably cannot leak into the model's `tool_result` content because
       * it travels on a separate event.
       *
       * Consumers correlate by `toolUseId`. Late arrival (after the result
       * has been rendered) is supported — renderers either attach
       * post-hoc to the existing entry or drop the event silently.
       */
      type: 'tool.diff';
      toolUseId: string;
      diff: import('../utils/diff.js').DiffPayload;
      sessionId?: string;
    }
  | {
      type: 'turn.completed';
      /** Public file rewind target, present when file checkpointing is enabled. */
      userMessageId?: string;
      usage: ProviderUsage;
      sessionId?: string;
    }
  | { type: 'progress'; progress: ProviderProgress; sessionId?: string }
  | { type: 'suggestion'; suggestion: string; sessionId?: string }
  | {
      /**
       * Mid-stream retry signal. Emitted by the anthropic-direct loop when a
       * transient overload (529 / overloaded_error) arrives DURING stream
       * consumption and the same request is about to be re-driven from
       * scratch. The current round's already-streamed text WILL be re-emitted
       * on the retry, so surfaces that accumulate streamed deltas should
       * discard the current round's uncommitted text on this event to avoid
       * visible duplication. Text already flushed to an append-only surface
       * (CLI scrollback past a block boundary) cannot be un-emitted and
       * remains. Per-round (not per-turn): only the in-flight round re-streams;
       * prior committed tool rounds do not.
       */
      type: 'stream.retry';
      sessionId?: string;
    }
  | {
      /**
       * Live rate-limit / backoff signal. Emitted when the Anthropic provider
       * is throttled (HTTP 429/503/529 with a `retry-after` header) and the
       * SDK is about to sleep-and-retry INSIDE a single `messages.create`
       * call. Because that backoff happens deep inside the wrapped `fetch`
       * (see `providers/anthropic-direct/tracing-fetch.ts`), the per-turn loop
       * is blocked awaiting the SDK and yields nothing — so a healthy session
       * waiting out a 70s `retry-after` (retried twice ≈ 140s) looks frozen.
       * This event is pushed out-of-band from the fetch throttle callback into
       * the loop's yield stream so the UI can surface a live
       * `rate-limited · retrying in ~70s` banner during the wait; the normal
       * activity resumes once the retried request streams.
       *
       * Distinct from `stream.retry` (a MID-stream 529 re-drive that discards
       * partial text) — this is a CONNECTION-phase throttle observed from
       * inside fetch, and it does NOT invalidate any already-streamed text. It
       * is purely observational: the SDK still owns the retry policy and
       * timing (this feature does not change either). Consumers that don't
       * render a live banner may ignore it. `retryAfterMs` is the parsed
       * `retry-after` value when present; `status` is the throttled HTTP
       * status; `attempt` is the 1-based throttle count within the call when
       * the emitter can supply it.
       */
      type: 'rate_limit';
      sessionId: string;
      retryAfterMs?: number;
      status?: number;
      attempt?: number;
    }
  | { type: 'error'; error: Error }
  | {
      /**
       * Contract: a provider retry tier asks to switch to the fallback model.
       * Emitted INSTEAD of `paused` (or the terminal error), and only when
       * `AgentConfig.modelFallbackArmed` is true AND nothing has been yielded
       * for the current turn, so the turn can be replayed on another model
       * without duplicating output. Consumed by `ProviderRouter`, which
       * rebuilds on the fallback model, replays the turn, and emits a
       * `notice` of kind `model-fallback`. It must never reach the session:
       * any other consumer drops it.
       */
      type: 'model.fallback_request';
      reason: ModelFallbackReason;
      error: Error;
      sessionId?: string;
    }
  | {
      type: 'paused';
      reason: 'usage-limit';
      resetsAt?: Date;
      accountId?: string;
      /**
       * Whether the provider will automatically wait for the limit to reset
       * (or a keychain hot-swap) and replay the turn. When false, the next
       * event is an `error` and the user must retry manually. Surfaces to
       * the UI layer so the "Usage paused" panel can show truthful copy
       * (auto-resume → "no need to retype"; manual → "send the message again").
       */
      autoResume?: boolean;
      /**
       * Absolute wall-clock deadline by which this park will end (either by
       * resuming or by surfacing the error). Present when the provider has
       * bounded the park (e.g. the hot-swap wait loop capped at TWO_HOURS_MS).
       * Absent for unbounded parks. The watchdog and pause-ceiling prefer this
       * over `resetsAt` when present, because `resetsAt` may be days away (a
       * far-reset park) while `waitDeadline` is always the actual exit time.
       * MUST NOT be used by UI layers to show "resumes at X" copy — that role
       * belongs to `resetsAt`. Use only for timeout arithmetic.
       */
      waitDeadline?: Date;
      /**
       * Which subscription hit its limit. `'anthropic'` = Claude, `'codex'` =
       * the ChatGPT/Codex subscription backend. Absent means unknown (a
       * generic OpenAI-compatible quota 429); UI layers treat absent as the
       * legacy Claude copy for backward compatibility.
       */
      provider?: UsageLimitProvider;
      /** Subscription plan label when the provider reports one (e.g. `plus`). */
      plan?: string;
    }
  | {
      /**
       * Emitted by the network-retry tier when a transient transport error
       * (ECONNREFUSED, ETIMEDOUT, ENOTFOUND, etc.) is detected. The tier will
       * backoff-retry automatically; `autoResume: true` means no user action is
       * needed. `waitDeadline` names the absolute cap (5 minutes from first
       * error). `attempt` is 1-based and counts how many failures have occurred.
       */
      type: 'paused';
      reason: 'network';
      autoResume: true;
      /** Wall-clock deadline after which the original error surfaces. */
      waitDeadline: Date;
      /** 1-based attempt count at the time of this pause event. */
      attempt: number;
    }
  | {
      type: 'resumed';
      hotSwapped: boolean;
      accountId?: string;
    };

/** Harness-native user input. Provider adapters translate this to the native input shape. */
export interface ProviderUserTurn {
  /**
   * User message payload. Strings cover the default text path; Anthropic
   * content-block arrays ride through for image paste (Ctrl+V) without a
   * tool-call round-trip. Non-Anthropic providers that cannot accept blocks
   * must stringify or reject array content at the adapter boundary.
   */
  content: string | ContentBlockParam[];
  /** Optional stable file rewind target; otherwise emitted on turn.completed. */
  userMessageId?: string;
  /** Associated harness session id, when known. */
  sessionId?: string;
}

/**
 * Arguments passed to {@link ModelProvider.query}.
 *
 * Providers receive the full harness {@link AgentConfig} and build their own
 * native options internally. The shared `buildQueryOptions` helper still
 * lives in `src/agent/session/query-options.ts` and is used by the Anthropic
 * adapter; Codex-only adapters build their own TypeScript config objects.
 */
export interface ProviderQueryArgs {
  prompt: AsyncIterable<ProviderUserTurn>;
  config: AgentConfig;
}

/**
 * Provider-side session handle.
 *
 * Mirrors the imperative methods `AgentSession` calls on its underlying
 * backend plus the async-iterable lane of translated {@link ProviderEvent}s.
 * Methods a particular provider does not natively support should resolve
 * with an empty list / no-op rather than throw, so the harness stays
 * provider-agnostic.
 *
 * Methods here intentionally use plain strings for model ids / permission
 * modes so providers can accept their own native identifiers without the
 * harness having to widen a Claude-specific union.
 */
export interface ProviderQuery extends AsyncIterable<ProviderEvent> {
  interrupt(reason?: import('./abort-reason.js').ProviderAbortReason): Promise<void>;
  setModel(model?: string): Promise<void>;
  setPermissionMode(mode: string): Promise<void>;
  /** Names advertised under live tool policy and mode; undefined if only init metadata is available. */
  advertisedToolNames?(): string[] | undefined;
  supportedCommands(): Promise<ProviderCommandInfo[]>;
  supportedModels(): Promise<ProviderModelInfo[]>;
  supportedAgents(): Promise<ProviderAgentInfo[]>;
  getContextUsage(): Promise<ProviderContextUsage>;
  mcpServerStatus(): Promise<ProviderMcpServerStatus[]>;
  accountInfo(): Promise<ProviderAccountInfo>;
  rewindFiles(
    userMessageId: string,
    options?: RewindFilesOptions,
  ): Promise<ProviderRewindResult>;
  /**
   * Optional. Summarize older history into a short preamble in place,
   * preserving the last few raw turns. Providers whose backend manages
   * history opaquely (e.g. Codex) leave this undefined; the harness checks
   * before calling and surfaces a not-supported result instead of throwing.
   */
  compact?(): Promise<ProviderCompactResult>;
  /**
   * Optional. Enumerate the genuine user-text turns in the current
   * conversation, newest-first, for the "rewind to a previous message"
   * picker. Each entry carries an opaque `turnIndex` handle the provider
   * maps back to its internal history, plus a short single-line `preview`.
   * Pure read — no mutation. Providers whose backend manages history
   * opaquely leave this undefined; the harness returns an empty list.
   */
  listRewindTargets?(): RewindTarget[];
  /**
   * Optional. Rewind the conversation to a `turnIndex` returned by
   * {@link listRewindTargets}: discard that user turn and everything after
   * it, repairing any orphaned tool_use at the new tail so the Messages API
   * contract holds. Returns the removed message's text as `reloadText` so
   * the surface can reload it into the input for editing. In-place history
   * mutation guarded by the same idle interlock as {@link compact} — a no-op
   * (`rewound: false`) mid-turn. Providers that manage history opaquely leave
   * this undefined; the harness surfaces a `not-supported` result.
   */
  rewindConversation?(turnIndex: number): Promise<ProviderRewindConversationResult>;
  /**
   * Optional. The live conversation in provider-neutral journal form (synced
   * first, so it is current), or `undefined` when this query keeps no
   * journal. The provider router hands it to a swapped-in inner as
   * `resumeMessages` so a `/model` swap continues the CURRENT conversation,
   * not the process-start resume snapshot (docs/message-journal.md).
   */
  journalSnapshot?(): import('./journal/types.js').JournalMessage[] | undefined;
  /**
   * Optional. Update the working directory used by the system prompt and
   * tool handlers for all **subsequent** turns in this query's lifetime.
   *
   * Implemented by `AnthropicDirectQuery` and `OpenAICompatibleQuery`.
   * Providers that manage session state opaquely leave this undefined;
   * `AgentSession.setCwd()` calls it only when present.
   */
  setCwd?(cwd: string): void;
  /**
   * Optional. Replace the composed base system prompt for all **subsequent**
   * turns in this query's lifetime, without resetting the session or touching
   * conversation history.
   *
   * Contract: `basePrompt` is the FULLY COMPOSED base prompt — the framework
   * doctrine (`system-prompt.md`) plus the `# Operator configuration`
   * overlay — i.e. exactly the shape of `AgentConfig.systemPrompt`, as produced
   * by `resolveBaseSystemPrompt()`. It is NOT the bare AFK.md overlay text;
   * passing only the overlay would silently drop the framework prompt from a
   * live session.
   *
   * Returns `true` when the live prompt was actually rebuilt, `false` when the
   * provider accepted the call but could not apply it (e.g. no rebuild factory
   * was wired because the caller owns an external dispatcher). The return value
   * is the honesty channel for `/afk-md`: a surface must never report a
   * hot-reload it did not achieve, so a `false` here means "saved to disk,
   * applies on next launch".
   *
   * Implemented by `AnthropicDirectQuery`, `OpenAICompatibleQuery`, and
   * forwarded by `ProviderRouter`. `AgentSession.setSystemPrompt()` calls
   * this only when present.
   */
  setSystemPrompt?(basePrompt: string | undefined): boolean;
  /**
   * Optional. Wire an inter-round steering callback for background subagents.
   * Called after each tool-round before the next opens. When set, the callback
   * is invoked by the provider loop; the return value (if non-empty) is
   * injected as a user-turn steering message before the next round.
   *
   * `AgentSession.setBeforeNextRound()` calls this only when present.
   */
  setBeforeNextRound?(cb: (() => string | undefined) | undefined): void;
  /**
   * Optional. Wire the provider-side stop-hook seam (issue #2714).
   * When wired, the provider calls this callback before emitting `turn.completed`
   * on natural turn ends. A return value of `{ continueWith: string }` causes
   * the provider to push a framework user message and re-enter the model loop
   * in the same turn. `undefined` / `{}` ends the turn normally.
   *
   * Wired by `AgentSession.wireStopHook()` via the session layer, so the same
   * mechanism that delivers Stop on every surface also enables continuation.
   */
  setBeforeTurnEnd?(cb: BeforeTurnEndFn | undefined): void;
  close(): void | Promise<void>;
}

/** Live per-turn facts the provider hands the turn-end seam (persistent-mode caps). */
export interface TurnEndInfo {
  /** Cost of every model call in this user turn so far, including continuation segments. */
  turnCostUsd?: number | undefined;
}

/** Provider-side turn-end seam callback; see {@link ProviderQuery.setBeforeTurnEnd}. */
export interface BeforeTurnEndFn {
  (continuation: number, assistantText?: string, info?: TurnEndInfo): Promise<{ continueWith?: string } | undefined>;
  /** Check persistent limits without dispatching Stop hooks or issuing a nudge. */
  shouldStopRound?: (turnCostUsd: number | undefined, signal: AbortSignal) => Promise<boolean>;
}

/** Loose structural shape for slash-command discovery across providers. */
export interface ProviderCommandInfo {
  name: string;
  description?: string;
  argumentHint?: string;
  whenToUse?: string;
  /** Long-form CLI flags parsed during skill discovery (#3332). */
  flags?: readonly string[];
  /** Job-to-be-done category authored on the skill. */
  category?: string;
  /**
   * Origin of the underlying skill/command. Inlined literal union (rather
   * than importing `SkillManifestEntry['source']` from
   * `tools/skill-bridge.js`) to keep this foundational, widely-imported file
   * free of a dependency on the heavy skill-discovery module.
   */
  source?: 'builtin' | 'user' | 'project' | 'plugin' | 'imported' | 'command';
  /** Alternative slash names that resolve to this skill. */
  aliases?: readonly string[];
}

/** Loose structural shape for model catalog entries. */
export interface ProviderModelInfo {
  value: string;
  displayName?: string;
  description?: string;
}

/** Loose structural shape for agent discovery. */
export interface ProviderAgentInfo {
  name: string;
  description?: string;
}

/** Loose structural shape for context-usage reporting. */
export interface ProviderContextUsage {
  tools?: unknown[];
  agents?: unknown[];
  isAutoCompactEnabled?: boolean;
  totalTokens?: number;
  maxTokens?: number;
  percentage?: number;
  autoCompactThreshold?: number;
  categories?: { name: string; tokens: number; color: string; isDeferred?: boolean }[];
  systemTools?: { name: string; tokens: number }[];
  mcpTools?: { name: string; serverName: string; tokens: number; isLoaded?: boolean }[];
  skills?: { includedSkills: number; totalSkills: number; tokens: number };
  slashCommands?: { includedCommands: number; totalCommands: number; tokens: number };
  apiUsage?: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
    context_window_tokens?: number;
  } | null;
  [key: string]: unknown;
}

/** Loose structural shape for MCP server status rows. */
export interface ProviderMcpServerStatus {
  name: string;
  status: string;
  /** Number of tools exposed by this server; undefined when not yet known. */
  toolCount?: number;
}

/** Loose structural shape for account info. */
export interface ProviderAccountInfo {
  email?: string;
  organization?: string;
  subscriptionType?: string;
  [key: string]: unknown;
}

/** Loose structural shape for rewindFiles results. */
export interface ProviderRewindResult {
  canRewind: boolean;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
  /** Paths that could not be (or, on dry-run, would not be) restored, with why. */
  failures?: RewindFileFailure[];
  /** Paths changed outside the agent since the last recorded state (drift guard). */
  conflicts?: string[];
  /**
   * Human-readable warnings for bash calls in the rewound range whose effects
   * were not captured (ignored/outside-repo files, skipped background jobs,
   * detached-partial captures). Present when at least one `bash` turn-log entry
   * in the folded suffix has `status !== 'captured'`, OR when a `captured` entry
   * noted files that were excluded (git-ignored or outside the repo root).
   *
   * These are advisory: the file restore still proceeds. Callers and surfaces
   * should display each warning so the user understands what the restore does NOT
   * undo.
   */
  uncaptured?: string[];
  /**
   * Dry-run only: an opaque fingerprint (resolved location and current bytes) of
   * every path the restore would change. Pass back unchanged as
   * {@link RewindFilesOptions.expectObserved}.
   */
  observed?: Record<string, string>;
}

/** One path a rewind could not restore. */
export interface RewindFileFailure {
  path: string;
  error: string;
}

/** Options for {@link ProviderQuery.rewindFiles}. */
export interface RewindFilesOptions {
  /** Report what would change without touching disk. */
  dryRun?: boolean;
  /**
   * Also restore paths flagged as `conflicts` (changed outside the agent since
   * the last recorded state). Without it, those paths are reported as failures.
   */
  overwriteConflicts?: boolean;
  /**
   * `observed` from the preview the user confirmed. A path that is missing from
   * it, or whose bytes or location changed since, is reported as a failure and left alone,
   * even with `overwriteConflicts`: the user never saw that change.
   */
  expectObserved?: Record<string, string>;
}

/**
 * Result of a {@link ProviderQuery.compact} call.
 *
 * `compacted: false` is not an error — it signals a deliberate no-op (history
 * too short, provider doesn't support it, or the user aborted). `reason`
 * carries a short identifier the surface can render to the user.
 *
 * The `reason: 'microcompacted'` outcome is a special "success-ish" no-op:
 * turn-granular summarization found nothing to do (the session is short but the
 * window is full), so a deterministic tool-result microcompaction pass cleared
 * large tool_result payloads in place instead. No messages were removed
 * (`messagesBefore === messagesAfter`), so callers key off `microcompaction`
 * rather than the message-count delta to report the reclaimed bytes/blocks.
 */
export interface ProviderCompactResult {
  compacted: boolean;
  reason?: string;
  messagesBefore: number;
  messagesAfter: number;
  /** Best-effort estimate of input tokens saved on subsequent turns. */
  tokensSavedEstimate?: number;
  /**
   * Why the summary failed, when a microcompaction pass then replaced `reason`
   * with `'microcompacted'`. Absent when there was simply nothing to summarize.
   */
  summaryFailure?: string;
  /**
   * Present only when a deterministic tool-result microcompaction pass ran and
   * reclaimed context: paired with `reason: 'microcompacted'` on a no-op, or
   * attached to a `compacted: true` result when the post-summary pass also
   * cleared blocks. No message was
   * removed — only large `tool_result` block CONTENT was replaced by a
   * placeholder — so this carries the win the message-count delta cannot.
   */
  microcompaction?: {
    /** Number of tool_result blocks whose content was cleared. */
    blocksCleared: number;
    /** Total content bytes reclaimed. */
    bytesReclaimed: number;
    /**
     * Message index of the earliest cleared block. The edit is IN PLACE on
     * already-journaled messages, so the provider re-syncs its message
     * journal from here (docs/message-journal.md).
     */
    firstClearedIndex?: number;
  };
}

/**
 * One rewindable user turn, surfaced to the "edit a previous message" picker
 * by {@link ProviderQuery.listRewindTargets}.
 */
export interface RewindTarget {
  /**
   * Opaque handle the provider maps back to its internal history position.
   * For {@link ProviderQuery.rewindConversation}. Callers must not assume it
   * is a contiguous 0..N index — treat it as a token from `listRewindTargets`.
   */
  turnIndex: number;
  /** Short, single-line preview of the user message text (already truncated). */
  preview: string;
  /**
   * Checkpoint turnId of the file checkpoint this prompt started, for
   * {@link ProviderQuery.rewindFiles}. Absent when checkpointing was off, the
   * turn predates a resume or `/model` swap, or compaction replaced the message:
   * surfaces must then offer conversation-only rewind, never guess a turn.
   */
  checkpointTurnId?: string;
}

/**
 * Result of a {@link ProviderQuery.rewindConversation} call.
 *
 * `rewound: false` is not necessarily an error — it signals a deliberate no-op
 * (session busy, turn in flight, invalid target, or provider doesn't support
 * it). `reason` carries a short identifier the surface can render.
 */
export interface ProviderRewindConversationResult {
  rewound: boolean;
  reason?: string;
  /**
   * Text of the discarded user message, for reloading into the input box so
   * the user can edit and resend. Present only when `rewound: true`.
   */
  reloadText?: string;
  messagesBefore: number;
  messagesAfter: number;
}

/**
 * Arguments for {@link ModelProvider.complete} — a single-shot, non-streaming
 * completion for lightweight side-channel use (inline suggestions,
 * classification, slug-generation, short summaries). Deliberately minimal: no
 * tools, no hooks, no conversation history, no skill manifest. The full
 * `query()` lifecycle would be massive overkill for these.
 *
 * Auth note: when `apiKey` is omitted the provider falls back to the SAME env
 * precedence as `query()`, so a Claude-subscription OAuth token resolved into
 * the environment (or an `OPENAI_API_KEY`) Just Works without the caller
 * re-resolving credentials.
 */
export interface ProviderCompleteArgs {
  /** System prompt. Sent as a single text block. */
  system: string;
  /** User message content. Sent as a single text block. */
  user: string;
  /**
   * Model id. Full ids or short aliases (`haiku`) are accepted; the provider
   * resolves aliases the same way `query()` does. When omitted, the provider
   * selects a cheap default.
   */
  model?: string;
  /** Hard cap on output tokens. Provider chooses a small default when unset. */
  maxTokens?: number;
  /** Caller-controlled cancellation — aborts the in-flight request. */
  signal?: AbortSignal;
  /**
   * Explicit auth material, mirroring `AgentConfig.apiKey`. When omitted the
   * provider falls back to its standard env precedence (see auth note above).
   */
  apiKey?: string;
  /** Endpoint override (local OpenAI-shim / Anthropic-shim baseURL). */
  baseUrl?: string;
}

/**
 * Reply of {@link ModelProvider.completeWithStop}: the trimmed text plus why the
 * model stopped. `'max_tokens'` means the reply was cut at the token cap, so
 * its final word may be partial.
 */
export interface ProviderCompleteResult {
  text: string;
  stopReason: OneShotStopReason;
}

export interface ModelProvider {
  /** Human-friendly name for diagnostics. */
  readonly name: string;
  query(args: ProviderQueryArgs): ProviderQuery;
  /**
   * Optional single-shot completion. Returns the model's reply text, trimmed.
   * Throws on provider errors (auth, rate-limit, network, abort) — callers own
   * retry/fallback. Providers that don't support it omit the method; callers
   * MUST feature-detect (`if (typeof provider.complete === 'function')`).
   */
  complete?(args: ProviderCompleteArgs): Promise<string>;
  /**
   * Optional {@link complete} variant that also reports the stop reason, so a
   * small-budget caller can tell a finished reply from one cut at `maxTokens`.
   * Same auth, error, and trimming contract as `complete()`. Callers MUST
   * feature-detect and fall back to `complete()` when it is absent.
   */
  completeWithStop?(args: ProviderCompleteArgs): Promise<ProviderCompleteResult>;
  /**
   * Optional disposal hook. Releases provider-held resources — notably the
   * SQLite `MemoryStore` handle opened in the constructor. Callers that build a
   * provider purely for side-channel `complete()` use SHOULD call this when
   * done; otherwise the DB handle leaks for the process lifetime. Providers
   * that hold no resources may omit it, so callers MUST feature-detect
   * (`provider.close?.()`).
   */
  close?(): void | Promise<void>;
  /**
   * Optional tool-grant query: `false` when a call to `toolName` through this
   * provider is certain to be refused (permission gate, or a store-backed tool
   * such as `workspace_publish` with no store). Prompt assemblers use it so
   * instruction text never names a tool the model cannot call (#4060). Callers
   * MUST feature-detect and treat an absent method as "unknown", never as
   * "denied". Implementations: `providers/shared/tool-grant.ts`.
   */
  grantsTool?(toolName: string): boolean;
}
