/**
 * `ProviderQuery` for the `anthropic-direct` provider.
 *
 * Owns the **multi-turn outer loop** across user inputs:
 *   1. Synthesizes a `session.init` event before any user input arrives so
 *      `waitForInitialization()` resolves without a round-trip — Anthropic
 *      itself only assigns nothing here (we mint our own UUID).
 *   2. Pulls user turns from the harness `promptStream` one at a time, races
 *      against an internal `closedPromise` so `close()` unblocks a pending
 *      `next()`.
 *   3. Builds a fresh `AbortController` per turn (with `interrupt()` /
 *      `close()` early-abort handling), composes the OAuth-recipe headers +
 *      system prefix + `messages.create` params, and delegates the per-turn
 *      agentic loop to {@link runTurn}.
 *   4. Maintains a single `messages: MessageParam[]` array across turns —
 *      `runTurn` mutates it in place to append assistant + tool_result
 *      rounds, so the next iteration sees the full history.
 *
 * Imperative methods (`setModel`, `setPermissionMode`, `supportedModels`, ...)
 * are intentionally minimal: model is per-call so `setModel` only mutates the
 * stored value, and discovery methods return empty/static data so the
 * harness stays provider-agnostic. `setPermissionMode` updates a live field
 * read by {@link AnthropicDirectQuery.composeSystem} each turn — when the
 * mode is `'plan'`, a posture addendum is appended to the system payload
 * so the model knows planning is the only legal output (writes are still
 * refused at the hook layer; see `agent/plan-mode-gate`).
 *
 * @module agent/providers/anthropic-direct/query
 */
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { randomUUID } from 'node:crypto';
import { isFable51, isFable52, resolveThinkingParam, resolveEffort } from './resolve-params.js';
import type {
  ProviderAccountInfo,
  ProviderAgentInfo,
  ProviderCommandInfo,
  ProviderCompactResult,
  ProviderContextUsage,
  ProviderEvent,
  ProviderMcpServerStatus,
  ProviderModelInfo,
  ProviderQuery,
  ProviderRewindConversationResult,
  ProviderRewindResult,
  ProviderUserTurn,
  RewindTarget,
} from '../../provider.js';
import { collectSupportedCommands } from '../shared/supported-commands.js';
import type { ToolDispatcher } from './tool-dispatcher.js';
import type { AnthropicToolDef } from './types.js';
import { type SessionState, createSessionState } from './query/session-state.js';
import { AbortCoordinator } from '../shared/abort-coordinator.js';
import { RetryLayer } from './query/retry-layer.js';
import type { HookRegistry } from '../../hooks.js';
import type { CompactionTrigger } from '../../trace/types.compaction.js';
import type { AnthropicDirectQueryOptions } from './query-options.js';
import { starterModels } from './query-options.js';
import { activeTools, driveTurns, type TurnDriverContext } from './query-turn-driver.js';
import {
  accountInfoFor,
  computeContextUsage,
  mcpServerStatusList,
} from './query-capabilities.js';
import { composeQuerySystem } from './query-system.js';
import {
  setLiveCwd,
  setLiveModel,
  setLivePermissionMode,
  setLiveSystemPrompt,
} from './query-live-updates.js';
import { interruptedTurnCompletedEvent } from './query-events.js';
import type { JournalMessage } from '../../journal/index.js';
import {
  compactQueryHistory,
  queryRewindTargets,
  rewindQueryConversation,
} from './query-maintenance.js';
import { rewindFiles as rewindFilesImpl } from '../../file-checkpoint/rewind-files.js';
import { currentWritePolicy } from '../../file-checkpoint/write-policy.js';
import { slotDenyKey } from '../../tools/operator-denied.slots.js';

// Re-exported so the historical `from './query-runtime.js'` (and thence
// `query.js` / `index.js`) import paths stay valid after the #824 split.
export type { AnthropicDirectQueryOptions } from './query-options.js';

/**
 * Per-session `ProviderQuery` for the direct Anthropic SDK adapter.
 *
 * Constructed synchronously by {@link AnthropicDirectProvider.query}; the
 * outer `for await` loop is driven by the harness via the async-iterable
 * lane. Owns no SDK lifecycle of its own beyond the per-turn `messages.create`
 * calls and the per-turn `AbortController`.
 */
export class AnthropicDirectQuery implements ProviderQuery {
  private readonly initSessionId: string;
  private readonly promptStream: AsyncIterable<ProviderUserTurn>;
  /**
   * Mutable: updated by {@link updateCwdDependents} when the session's
   * working directory changes mid-session (e.g. after worktree rename).
   * Rebuilt by `AnthropicDirectProvider.setCwd()` and flushed here so
   * the next `composeSystem()` call picks up the new cwd line without
   * requiring a session reset.
   */
  private readonly maxTokens: number;
  private tools: AnthropicToolDef[] | null;
  private currentSlotDenyKey: string;
  private readonly modelToolsFactory: AnthropicDirectQueryOptions['modelToolsFactory'];
  private readonly onModelChange: AnthropicDirectQueryOptions['onModelChange'];
  private readonly systemPrefix: ContentBlockParam[] | null;
  /** Resolved thinking config for the LAUNCH model. Used as the per-turn value
   * when no rawThinkingConfig is available (external/legacy callers). */
  private readonly thinking?: import('@anthropic-ai/sdk/resources').ThinkingConfigParam;
  /** Original unresolved ThinkingConfig from AgentConfig — used to re-resolve
   * per-turn when the current model changes mid-session. */
  private readonly rawThinkingConfig?: import('../../types/sdk-types.js').ThinkingConfig;
  /** Resolved effort for the LAUNCH model. */
  private readonly effort?: import('../../types/sdk-types.js').EffortLevel;
  /** Original unresolved caller effort — used to re-resolve per-turn on model switch. */
  private readonly rawEffort?: import('../../types/sdk-types.js').EffortLevel;
  /** The wire model id that was active when thinking/effort were first resolved. */
  private readonly launchModel: string;
  private readonly temperature?: number;
  private readonly baseUrl?: string;
  private readonly endpointConcurrency?: number;
  private readonly maxToolUseIterations?: number;
  private readonly softDeadlineMs?: number;
  private readonly traceWriter?: import('../../trace/index.js').TraceSink;
  /** Per-turn origin (issue #2906, PR A). Read by the TurnDriverContext getter. */
  readonly turnProvenance: import('../../turn-provenance.js').TurnProvenance | undefined;
  /** Owning subagent id (fork only); stamped onto tool_call trace events. */
  private readonly subagentId?: string;
  /**
   * True when `assembleChildConfig` injected a workspace preamble into this
   * fork's system prompt. Gates `splitAtWorkspacePreamble` in `composeSystem`
   * so root sessions whose operator prompt contains a preamble header string
   * are not incorrectly split. See #3924.
   */
  private readonly hasWorkspacePreamble: boolean;
  private readonly persistentMode: import('../../persistent/state.js').PersistentModeState | undefined;
  /**
   * The session's configured working directory — `opts.cwd ?? process.cwd()`.
   * Surfaced via `TurnDriverContext.cwd` so `session.init` reports the
   * session's own directory rather than the host process's cwd — they differ
   * for daemon tasks whose per-task `cwd` or `AFK_DAEMON_CWD` is set.
   */
  private readonly _cwd: string;

  /**
   * Per-session mutable state — see {@link SessionState}. Held as a
   * single bag so the orchestrator's invariants live in one place and
   * future extractions (compact, abort, retry) can be passed the same
   * reference without each carrying its own copy.
   *
   * `userSystem` and `toolDispatcher` are mutable here even though they
   * look like construction-time values — `setCwd()` flushes both in
   * place so the next turn picks up the new working directory.
   *
   * `messages` is a stable array reference: `runTurn` mutates it in
   * place and `compact()` splices it; never reassign.
   */
  private readonly state: SessionState;

  /**
   * Per-session abort coordination — see {@link AbortCoordinator}.
   * Owns the only write path to the current-controller slot via
   * `abort.clear(controller)`; `abort.begin()` mints fresh controllers
   * and drains queued `interrupt()` / `close()` reasons onto them.
   */
  private readonly abort: AbortCoordinator;
  /**
   * Wraps `runTurn` with the OAuth-aware retry tiers (429 usage-limit
   * and 401 auth refresh). Owns the writable SDK client; the orchestrator
   * reads the current value via `this.retry.client` for paths like
   * `compact()` that bypass `runTurn`.
   */
  private readonly retry: RetryLayer;
  private readonly cwdDependentsFactory?: (cwd: string) => { userSystem: string; dispatcher: ToolDispatcher };
  private readonly systemPromptRebuildFactory?: (basePrompt: string | undefined) => string;
  private readonly onPermissionMode?: (mode: string) => void;
  private readonly mcpManager?: import('../../mcp/index.js').McpManager;
  private readonly hookRegistry?: HookRegistry;
  /** Shared live-throttle mailbox; wired to the client fetch callback. See options doc. */
  private readonly throttleQueue?: import('./throttle-queue.js').ThrottleQueue;
  private readonly overageTracker?: import('./overage-tracker.js').OverageTracker;
  private readonly usageHeadersWriter?: import('./usage-headers-writer.js').UsageHeadersTurnWriter;
  private readonly fastModeController?: import('../../fast-mode.js').FastModeController;
  /** Inter-round steering callback; set via setBeforeNextRound() from the subagent layer. */
  private beforeNextRound?: () => string | undefined;
  /** Provider-side stop-hook seam; set via setBeforeTurnEnd() from AgentSession. */
  private beforeTurnEnd?: import('../../provider.js').BeforeTurnEndFn;

  constructor(opts: AnthropicDirectQueryOptions) {
    this.initSessionId = opts.sessionId ?? randomUUID();
    this.promptStream = opts.promptStream;
    this.maxTokens = opts.maxTokens;
    this.tools = opts.tools;
    this.currentSlotDenyKey = slotDenyKey(opts.requestedModel ?? opts.model);
    this.modelToolsFactory = opts.modelToolsFactory;
    this.onModelChange = opts.onModelChange;
    this.systemPrefix = opts.systemPrefix;
    this.thinking = opts.thinking;
    if (opts.rawThinkingConfig !== undefined) this.rawThinkingConfig = opts.rawThinkingConfig;
    if (opts.effort !== undefined) this.effort = opts.effort;
    if (opts.rawEffort !== undefined) this.rawEffort = opts.rawEffort;
    this.launchModel = opts.model;
    if (opts.temperature !== undefined) this.temperature = opts.temperature;
    if (opts.baseUrl !== undefined) this.baseUrl = opts.baseUrl;
    if (opts.endpointConcurrency !== undefined) this.endpointConcurrency = opts.endpointConcurrency;
    if (opts.maxToolUseIterations !== undefined)
      this.maxToolUseIterations = opts.maxToolUseIterations;
    if (opts.softDeadlineMs !== undefined) this.softDeadlineMs = opts.softDeadlineMs;
    this.traceWriter = opts.traceWriter;
    this.turnProvenance = opts.turnProvenance;
    if (opts.subagentId !== undefined) this.subagentId = opts.subagentId;
    this.hasWorkspacePreamble = opts.hasWorkspacePreamble ?? false;
    this.persistentMode = opts.persistentMode;
    this._cwd = opts.cwd ?? process.cwd();
    this.cwdDependentsFactory = opts.cwdDependentsFactory;
    this.systemPromptRebuildFactory = opts.systemPromptRebuildFactory;
    this.onPermissionMode = opts.onPermissionMode;
    this.mcpManager = opts.mcpManager;
    if (opts.hookRegistry !== undefined) this.hookRegistry = opts.hookRegistry;
    if (opts.throttleQueue !== undefined) this.throttleQueue = opts.throttleQueue;
    if (opts.overageTracker !== undefined) this.overageTracker = opts.overageTracker;
    if (opts.usageHeadersWriter !== undefined) this.usageHeadersWriter = opts.usageHeadersWriter;
    if (opts.fastModeController !== undefined) this.fastModeController = opts.fastModeController;
    if (opts.beforeNextRound !== undefined) this.beforeNextRound = opts.beforeNextRound;
    this.retry = new RetryLayer({
      client: opts.client,
      authMode: opts.authMode,
      initSessionId: this.initSessionId,
      ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
      ...(opts.tokenRefresher ? { tokenRefresher: opts.tokenRefresher } : {}),
      autoResumeOnUsageLimit: opts.autoResumeOnUsageLimit ?? true,
      ...(opts.modelFallbackArmed !== undefined ? { modelFallbackArmed: opts.modelFallbackArmed } : {}),
      ...(opts.surface !== undefined ? { surface: opts.surface } : {}),
      credentialFromStore: opts.credentialFromStore,
    });
    this.state = createSessionState({
      model: opts.model,
      ...(opts.requestedModel !== undefined ? { requestedModel: opts.requestedModel } : {}),
      permissionMode: opts.permissionMode ?? 'bypassPermissions',
      userSystem: opts.userSystem,
      toolDispatcher: opts.toolDispatcher,
      ...(opts.initialMessages ? { initialMessages: opts.initialMessages } : {}),
      ...(opts.messageJournal ? { messageJournal: opts.messageJournal } : {}),
      ...(opts.autoCompactThreshold !== undefined ? { autoCompactThreshold: opts.autoCompactThreshold } : {}),
      ...(opts.initialUsageInputTokens !== undefined ? { initialUsageInputTokens: opts.initialUsageInputTokens } : {}),
      ...(opts.enableFileCheckpointing ? { enableFileCheckpointing: true } : {}),
    });
    this.abort = new AbortCoordinator();
  }

  /**
   * Live view handed to the extracted turn driver.
   *
   * Invariant: every member is a getter or a method, never a captured value.
   * `state.toolDispatcher` and `state.currentModel` are swapped between turns
   * by `setCwd()` / `setModel()`, so a snapshot would freeze the session on
   * its launch-time dispatcher and model.
   */
  private turnDriverContext(): TurnDriverContext {
    const query = this;
    return {
      get initSessionId() { return query.initSessionId; },
      get promptStream() { return query.promptStream; },
      get state() { return query.state; },
      get abort() { return query.abort; },
      get retry() { return query.retry; },
      get maxTokens() { return query.maxTokens; },
      get tools() { return query.tools; },
      get persistentMode() { return query.persistentMode; },
      get thinking() {
        // Re-resolve per-turn when we have the original config AND the current
        // model has changed from the launch model — prevents a Sonnet-resolved
        // `{type:'enabled', budget_tokens}` from being replayed on Fable 5.1
        // (which only accepts adaptive thinking) after a mid-session /model switch.
        if (
          query.rawThinkingConfig !== undefined &&
          query.state.currentModel !== query.launchModel
        ) {
          const currentEffort = resolveEffort(query.rawEffort, query.state.currentModel);
          try {
            return resolveThinkingParam(
              query.rawThinkingConfig,
              query.maxTokens,
              query.state.currentModel,
              currentEffort,
            );
          } catch {
            // Resolution can throw for unsatisfiable configs; fall through to
            // the launch-time value so the session degrades rather than errors.
            return query.thinking;
          }
        }
        return query.thinking;
      },
      get effort() {
        // Re-resolve per-turn when the current model has changed from the launch
        // model — Fable 5.1 defaults to 'high', not Sonnet's 'max'.
        if (query.state.currentModel !== query.launchModel) {
          return resolveEffort(query.rawEffort, query.state.currentModel);
        }
        return query.effort;
      },
      get temperature() { return query.temperature; },
      get thinkingBlockBinding() {
        return (isFable51(query.state.currentModel) || isFable52(query.state.currentModel)) && query.baseUrl === undefined
          ? ({ prefix_mismatch_behavior: 'drop_block' as const })
          : undefined;
      },
      get baseUrl() { return query.baseUrl; },
      get endpointConcurrency() { return query.endpointConcurrency; },
      get maxToolUseIterations() { return query.maxToolUseIterations; },
      get softDeadlineMs() { return query.softDeadlineMs; },
      get traceWriter() { return query.traceWriter; },
      get turnProvenance() { return query.turnProvenance; },
      get subagentId() { return query.subagentId; },
      get mcpManager() { return query.mcpManager; },
      get hookRegistry() { return query.hookRegistry; },
      get throttleQueue() { return query.throttleQueue; },
      get overageTracker() { return query.overageTracker; },
      get usageHeadersWriter() { return query.usageHeadersWriter; },
      get fastModeController() { return query.fastModeController; },
      get beforeNextRound() { return query.beforeNextRound; },
      get beforeTurnEnd() { return query.beforeTurnEnd; },
      get cwd() { return query._cwd; },
      composeSystem: () => query.composeSystem(),
      makeInterruptedTurnEvent: () => query.makeInterruptedTurnEvent(),
      compact: (trigger) => query.compact(trigger),
    };
  }

  /** Wire a steering callback for inter-round message injection. Called from the subagent layer. */
  setBeforeNextRound(cb: (() => string | undefined) | undefined): void {
    this.beforeNextRound = cb;
  }

  /** Wire the provider-side stop-hook seam (issue #2714). Called from AgentSession.wireStopHook(). */
  setBeforeTurnEnd(cb: (import('../../provider.js').BeforeTurnEndFn) | undefined): void {
    this.beforeTurnEnd = cb;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ProviderEvent> {
    yield* driveTurns(this.turnDriverContext());
  }

  private composeSystem(): ContentBlockParam[] | null {
    return composeQuerySystem({
      state: this.state,
      systemPrefix: this.systemPrefix,
      ...(this.baseUrl !== undefined ? { baseUrl: this.baseUrl } : {}),
      hasWorkspacePreamble: this.hasWorkspacePreamble,
      persistentMode: this.persistentMode,
    });
  }

  async interrupt(reason: import('../../abort-reason.js').ProviderAbortReason = 'interrupted'): Promise<void> {
    this.abort.requestAbort(reason);
  }

  private makeInterruptedTurnEvent(): ProviderEvent {
    return interruptedTurnCompletedEvent(this.initSessionId);
  }

  async setModel(model?: string): Promise<void> {
    if (model === undefined || model.length === 0) return;
    const key = slotDenyKey(model);
    if (key !== this.currentSlotDenyKey) {
      if (!this.modelToolsFactory) throw new Error('Slot tool policy changed; rebuild the session before changing model.');
      const { dispatcher, tools } = this.modelToolsFactory(model, this.state.currentPermissionMode);
      this.state.toolDispatcher = dispatcher;
      this.tools = tools;
      this.currentSlotDenyKey = key;
    }
    this.onModelChange?.(model);
    setLiveModel(this.state, model);
  }

  async setPermissionMode(mode: string): Promise<void> {
    setLivePermissionMode({
      state: this.state,
      mode,
      ...(this.onPermissionMode ? { onPermissionMode: this.onPermissionMode } : {}),
    });
  }

  setCwd(cwd: string): void {
    setLiveCwd({
      state: this.state,
      cwd,
      ...(this.cwdDependentsFactory
        ? { cwdDependentsFactory: this.cwdDependentsFactory }
        : {}),
    });
    // Refresh the advertised catalog so it stays consistent with the freshly
    // rebuilt dispatcher. `setLiveCwd` re-runs `buildDispatcher` (which re-reads
    // `tools.disabledBySlot` for the live model), but `this.tools` was set only
    // at construction and in `setModel`. Without this refresh the execution guard
    // and the wire catalog can diverge when a slot deny is added while the
    // session is live and the session then re-anchors its cwd. The slot deny key
    // is unchanged (no model switch), so `currentSlotDenyKey` stays as-is.
    // Documented contract: live edits take effect at the next `/model` switch or
    // session; a cwd re-anchor is treated as a second synchronisation point.
    // Both factories are required: without cwdDependentsFactory, setLiveCwd only
    // moves the resolve base (no dispatcher rebuild or policy re-read); without
    // modelToolsFactory, there is no way to regenerate the advertised catalog.
    if (this.modelToolsFactory && this.cwdDependentsFactory) {
      const { tools } = this.modelToolsFactory(
        this.state.requestedModel ?? this.state.currentModel,
        this.state.currentPermissionMode,
      );
      this.tools = tools;
    }
  }

  setSystemPrompt(basePrompt: string | undefined): boolean {
    return setLiveSystemPrompt({
      state: this.state,
      basePrompt,
      ...(this.systemPromptRebuildFactory
        ? { systemPromptRebuildFactory: this.systemPromptRebuildFactory }
        : {}),
    });
  }

  advertisedToolNames(): string[] {
    return activeTools(this.turnDriverContext())?.map(t => t.name) ?? [];
  }

  async supportedCommands(): Promise<ProviderCommandInfo[]> { return collectSupportedCommands(); }
  async supportedModels(): Promise<ProviderModelInfo[]> { return starterModels(); }
  async supportedAgents(): Promise<ProviderAgentInfo[]> { return []; }

  async getContextUsage(): Promise<ProviderContextUsage> {
    return computeContextUsage(this.state);
  }

  async mcpServerStatus(): Promise<ProviderMcpServerStatus[]> {
    return mcpServerStatusList(this.mcpManager);
  }

  async accountInfo(): Promise<ProviderAccountInfo> {
    return accountInfoFor(this.retry.authMode);
  }

  /**
   * Force-rebuild the underlying Anthropic SDK client from the current
   * keychain credentials. See {@link RetryLayer.forceClientRefresh} for the
   * detailed rationale (TL;DR: the SDK caches `authToken` at construction
   * time, so a fresh token in the keychain is not picked up without a new
   * client instance).
   *
   * `runInput.client` for any **in-flight** turn is not retroactively
   * patched here — that runInput is owned by the turn generator and gets a
   * fresh `this.retry.client` read at the start of every new turn. The next
   * user message therefore sees the swapped client automatically.
   */
  async rewindFiles(
    userMessageId: string,
    options?: { dryRun?: boolean },
  ): Promise<ProviderRewindResult> {
    if (this.state.currentTurnId !== undefined) {
      return { canRewind: false, error: 'Cannot rewind files while a turn is in flight.' };
    }
    return rewindFilesImpl(
      {
        sessionId: this.initSessionId,
        enableFileCheckpointing: this.state.enableFileCheckpointing,
        writePolicy: currentWritePolicy(this.state.toolDispatcher, { resolveBase: this._cwd }),
      },
      userMessageId,
      options,
    );
  }

  async compact(trigger: CompactionTrigger = 'manual'): Promise<ProviderCompactResult> {
    const r = await compactQueryHistory({
      state: this.state, abort: this.abort, retry: this.retry,
      initSessionId: this.initSessionId, trigger,
      ...(this.traceWriter ? { traceWriter: this.traceWriter } : {}),
    });
    if (r.compacted) this.state.lastUsage = null; // #962: stale usage → false-positive
    return r;
  }

  listRewindTargets(): RewindTarget[] {
    return queryRewindTargets(this.state);
  }

  /** Live conversation in journal form (router `/model` swap carry); undefined without a journal. */
  journalSnapshot(): JournalMessage[] | undefined {
    const sync = this.state.journalSync;
    if (!sync.enabled) return undefined;
    sync.sync(this.state.messages);
    return sync.snapshot();
  }

  async rewindConversation(
    turnIndex: number,
  ): Promise<ProviderRewindConversationResult> {
    return rewindQueryConversation(this.state, this.abort, turnIndex);
  }

  close(): void {
    this.state.closed = true;
    this.abort.requestAbort('closed');
    this.abort.markClosed();
  }
}
