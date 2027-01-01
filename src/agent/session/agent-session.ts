/**
 * Provider-backed session wrapper.
 *
 * `AgentSession` is the harness's single runtime entry point; the underlying
 * backend (Anthropic Claude Agent SDK, OpenAI Codex SDK) is chosen by model
 * family via `providerForModel()` unless the caller injects a custom
 * `ModelProvider` on `AgentConfig.provider`. Everything downstream of the
 * provider's async-iterable lane speaks the harness-native `ProviderEvent`
 * dialect, so this class never imports from any model SDK.
 *
 * @module agent/session/agent-session
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { OutputBroadcast } from './output-broadcast.js';
import { emitSessionPhase } from '../trace/emit.js';
import type { TraceWriter } from '../trace/writer.js';
import type { HookRegistry } from '../hooks.js';
import { providerAbortReason } from '../abort-reason.js';
import type {
  ProviderCommandInfo,
  ProviderCompactResult,
  ProviderEvent,
  ProviderQuery,
  ProviderRewindConversationResult,
  RewindTarget,
} from '../provider.js';
import type {
  AccountInfo,
  AgentConfig,
  AgentInfo,
  AgentModelInput,
  IAgentSession,
  InputStreamRef,
  McpServerStatus,
  Message,
  ModelInfo,
  OutputEvent,
  PermissionMode,
  ResponseMetadata,
  RewindFilesResult,
  SDKControlGetContextUsageResponse,
  SendMessageOptions,
  SessionIdentity,
  SessionMetadata,
  SessionState,
  StructuredMessageOptions,
} from '../types.js';
import type { ZodType } from 'zod';
import { QueryInputStream } from './input-iterable.js';
import { LedgerLifecycle } from './ledger-lifecycle.js';
import { PlanExitBridge } from './plan-exit-bridge.js';
import type { ElicitationRequest } from '../types/sdk-types.js';
import type { StopWiring } from '../types/session-types.js';
import { resolveModelId } from './model-resolution.js';
import { deriveOrigin, deriveActor } from './session-identity.js';
import { scheduleTopLevelHousekeeping, seedResumeMessages, wireAbortSignal } from './session-setup.js';
import { sessionLabelFromTracePath } from '../../paths.js';
import { JournalLifecycle } from './journal-lifecycle.js';
import type { MessageJournal } from '../journal/index.js';
import { SessionStateManager } from './session-state.js';
import { AccountingAccumulator } from './accounting-accumulator.js';

import { TurnStreamRunner } from './turn-stream-runner.js';
import { SessionShutdown } from './session-shutdown.js';
import { withSessionTmpdir } from './session-tmpdir.js';
import { drainAndFinalizeClose } from './agent-session.close.js';
import { resetSession } from './session-reset.js';
import * as compact from './session-compact.js';
import * as ss from './session-send.js';
import * as sc from './session-config.js';
import { toModelInfo, toAgentInfo, toContextUsageResponse, toMcpServerStatus } from './provider-type-mappers.js';
import { applyStopHookWiring } from './agent-session.stop-hook-wiring.js';
import { attachPersistentMode } from '../persistent/wiring.js';
import { observeFallbackNotice } from './agent-session.fallback-observer.js';
import { bindSessionExecutors, recordSubagentCompletionInTree } from './agent-session.executors.js';
import { startMcpInit, disconnectOwnedManager } from './agent-session.mcp.js';
import { buildSessionRunner, buildSessionInitPromise, applyLifecycle } from './agent-session.lifecycle.js';
import type { McpManager } from '../mcp/manager.js';

export class AgentSession implements IAgentSession {
  /**
   * Owner-only handle retained for `sealTraceWriter()` calls. This capability
   * is supplied separately from `AgentConfig`, so write-only sinks and configs
   * inherited by forks can never be promoted to seal owners.
   */
  private readonly ownedTraceWriter: TraceWriter | undefined;
  private config: AgentConfig;
  private stopWiring: StopWiring | undefined;
  /**
   * MCP manager built and owned by the SDK when the caller passes
   * `config.mcpServers` without `config.mcpManager`. Must be disconnected on
   * close. Undefined when the caller supplied their own manager (they own
   * teardown) or when no MCP servers are configured.
   */
  private ownedMcpManager: McpManager | undefined;
  /**
   * Resolves once the SDK-owned MCP manager is connected (or immediately if
   * the caller supplied a manager or no servers are configured). Awaited by
   * `initSdkLifecycle` so the manager is patched into `config.mcpManager`
   * before `buildProviderLifecycle` runs.
   * Initialized to a resolved promise so that `reset()` → `initSdkLifecycle()`
   * re-uses the already-patched config without repeating MCP construction.
   */
  private mcpInitPromise: Promise<void> = Promise.resolve();
  /**
   * Plan-mode-exit state machine: the pending implement-turn seed, the captured
   * pre-plan mode to restore, and the transient Shift+Tab ring-gesture memory.
   * Lives on the session (not the per-turn dispatcher) so it survives from a
   * mid-turn `exit_plan_mode` tool call to the post-turn REPL boundary. See
   * {@link PlanExitBridge} for the ring-gesture rescue invariants.
   */
  private readonly planExit = new PlanExitBridge();
  private currentState: SessionState = 'idle';
  private providerQuery!: ProviderQuery;
  private providerIterator!: AsyncIterator<ProviderEvent>;
  private conversationHistory: Message[] = [];
  private turnCount = 0;
  /** Number of inbound messages submitted, including attempts that end in a
   * provider error and therefore never increment `turnCount`. */
  private inboundMessageCount = 0;
  /**
   * Hook-generated context (e.g. SubagentStop `injectContext`) waiting to be
   * prepended to the next outbound user message. Never delivered as its own
   * input-stream message — see `queueFrameworkContext`.
   */
  private pendingFrameworkContext: string[] = [];
  private lastResponseMetadata: ResponseMetadata | null = null;
  private initPromise: Promise<void> | null = null;
  private inputStream!: QueryInputStream;
  private readonly abortController: AbortController;
  private readonly _hookRegistry: HookRegistry | undefined;
  private readonly ownsTraceSeal: boolean;
  private stateManager!: SessionStateManager;
  /**
   * Accounting accumulator: cost/token rollups, terminal-cause flags, and
   * subagent completion counts extracted from the per-field inline state.
   * See {@link AccountingAccumulator} for the full field inventory.
   */
  private readonly accounting = new AccountingAccumulator();
  /**
   * Durable per-session event ledger (`~/.afk/state/sessions/<id>/events.jsonl`).
   * Created lazily on the first turn once the provider has issued a session id.
   * Top-level sessions only — subagents are observable via the bg-job log and
   * witness traces; mirroring them here would multiply files per session.
   * Inert (no writer) when disabled (env opt-out), gated off (subagent), or
   * after close. Lifecycle glue lives in {@link LedgerLifecycle}.
   */
  private readonly ledger = new LedgerLifecycle();
  /** Durable message journal (docs/message-journal.md); glue in {@link JournalLifecycle}. */
  private readonly journal = new JournalLifecycle(() => this.stateManager.getSessionId());
  private readonly outputBroadcast = new OutputBroadcast();
  private readonly shutdown: SessionShutdown;
  private runner!: TurnStreamRunner;

  constructor(config: AgentConfig, ownedTraceWriter?: TraceWriter) {
    // #3442: validate + bind opt-in executors before any provider exists.
    bindSessionExecutors(config, this);
    // Invariant: seal ownership requires the caller to explicitly supply the
    // owner handle (second arg) AND it must be the same object as
    // config.traceWriter. The TraceSink/TraceWriter type split prevents forks
    // from promoting a write-only sink — the two-arg ceremony is defence-in-depth.
    this.ownsTraceSeal =
      ownedTraceWriter !== undefined &&
      config.traceWriter === ownedTraceWriter;
    this.ownedTraceWriter = this.ownsTraceSeal ? ownedTraceWriter : undefined;
    // Wire the plan-exit control bridge for top-level sessions only (plan mode
    // is a REPL affordance; subagent/forked sessions carry a parentSessionId).
    // The model-callable `exit_plan_mode` tool uses these callbacks to flip the
    // live permission mode and queue the implement-turn the REPL drains. Inert
    // unless the session actually enters plan mode (the providers only register
    // the tool then). Respect a caller-supplied bridge if one is already set.
    this.config =
      config.parentSessionId === undefined && config.planExitControls === undefined
        ? {
            ...config,
            planExitControls: {
              setPermissionMode: (mode) => this.setPermissionMode(mode),
              requestImplementSeed: (message, mode) =>
                this.planExit.requestImplementSeed(message, mode),
              getPrePlanMode: () => this.planExit.getPrePlanMode(),
              checkPlanText: () => this.planExit.planText.check(),
            },
          }
        : config;
    this.config = attachPersistentMode(this.config);
    this.abortController = new AbortController();
    this._hookRegistry = config.hookRegistry;

    wireAbortSignal(config.abortSignal, this.abortController, () => {
      void this.onAbort();
    });

    this.shutdown = new SessionShutdown({
      getConfig: () => this.config,
      getAbortController: () => this.abortController,
      getHookRegistry: () => this._hookRegistry,
      accounting: this.accounting,
      getTurnCount: () => this.turnCount,
      getSessionId: () => this.sessionId,
      ownedTraceWriter: this.ownedTraceWriter,
      ownsTraceSeal: this.ownsTraceSeal,
      getAssistantTexts: () => this.conversationHistory.filter((m) => m.role === 'assistant').map((m) => m.content),
    });

    // Witness layer: mark the start of provider/SDK initialization so
    // downstream tooling can compute the session_init phase duration.
    const configuredModel = String(config.model);
    void emitSessionPhase(config.traceWriter, {
      phase: 'session_init_start',
      model: configuredModel,
      resolvedModel: resolveModelId(config.model) ?? configuredModel,
      origin: deriveOrigin(config.surface),
      actor: deriveActor(config.parentSessionId),
      ...(config.credentialSource !== undefined ? { credentialSource: config.credentialSource } : {}),
    });

    // SDK resume rehydration: when the caller passed `resume`/`sessionId` but
    // omitted `resumeMessages`, load the on-disk journal so the conversation
    // context is restored — matching the CLI's `resumeConfigFor()` behaviour.
    // Must run before `journal.open()` so the `mark('resume')` stamp in
    // `journal.arm()` sees the correct `resumeMessages` length.
    this.config = seedResumeMessages(this.config);

    // Private per-session TMPDIR (session-tmpdir.ts); a no-op for forks.
    this.config = withSessionTmpdir(this.journal.open(this.config));

    // #4063: start SDK-owned MCP manager construction before initSdkLifecycle.
    this.mcpInitPromise = startMcpInit(
      this.config,
      (m) => { this.ownedMcpManager = m; },
      (m) => { this.config = { ...this.config, mcpManager: m }; },
      () => this.currentState === 'closed',
    );

    this.initSdkLifecycle();
    this.journal.arm(this.config);

    // Top-level housekeeping (grants-log cap, witness + sidecar sweeps). See
    // scheduleTopLevelHousekeeping for the deferral / unref invariants.
    if (this.config.parentSessionId === undefined) {
      scheduleTopLevelHousekeeping(
        () => sessionLabelFromTracePath(this.config.traceWriter?.getTracePath()) ?? undefined,
        () => this.sessionId,
      );
    }
  }

  /**
   * Build (or rebuild) the SDK-side plumbing: provider query, input stream,
   * state manager, and the provider iterator. Pulls `session.init` eagerly
   * so `waitForInitialization` resolves without a user turn.
   *
   * #4063: two-phase init — see {@link buildSessionInitPromise} for the MCP
   * await / provider-rebuild logic extracted to `agent-session.lifecycle.ts`.
   */
  private initSdkLifecycle(): void {
    this.ledger.initialize(this.config);
    this.stateManager = applyLifecycle(this.config, {
      setStateManager: (v) => { this.stateManager = v; },
      setInputStream: (v) => { this.inputStream = v; },
      setProviderQuery: (v) => { this.providerQuery = v; },
      setProviderIterator: (v) => { this.providerIterator = v; },
    });

    this.conversationHistory = [];
    this.turnCount = 0;
    this.lastResponseMetadata = null;
    this.accounting.reset();
    this.shutdown.reset();
    this.currentState = 'idle';
    this.pendingFrameworkContext = [];

    this.runner = buildSessionRunner({
      getConfig: () => this.config,
      getAbortController: () => this.abortController,
      getProviderIterator: () => this.providerIterator,
      stateManager: this.stateManager,
      accounting: this.accounting,
      ledger: this.ledger,
      outputBroadcast: this.outputBroadcast,
      conversationHistory: this.conversationHistory,
      getInitPromise: () => this.initPromise,
      getSessionId: () => this.sessionId,
      getState: () => this.currentState,
      setState: (s) => { this.currentState = s; },
      getLastResponseMetadata: () => this.lastResponseMetadata,
      setLastResponseMetadata: (m) => { this.lastResponseMetadata = m; },
      getPendingFrameworkContext: () => this.pendingFrameworkContext,
      setPendingFrameworkContext: (v) => { this.pendingFrameworkContext = v; },
      getInboundMessageCount: () => this.inboundMessageCount,
      incInboundMessageCount: () => ++this.inboundMessageCount,
      getTurnCount: () => this.turnCount,
      incTurnCount: () => { this.turnCount++; },
      getProviderQuery: () => this.providerQuery,
      getStopWiring: () => this.stopWiring,
      observeProviderEvent: (e) => { this.planExit.planText.observe(e); observeFallbackNotice(e, () => this.makeConfigDeps()); },
    });

    this.initPromise = buildSessionInitPromise({
      mcpInitPromise: this.mcpInitPromise, stateManager: this.stateManager,
      getConfig: () => this.config, getRunner: () => this.runner,
      setProviderQuery: (q) => { this.providerQuery = q; }, setProviderIterator: (i) => { this.providerIterator = i; },
      getProviderIterator: () => this.providerIterator, getInputStream: () => this.inputStream,
      getProviderQuery: () => this.providerQuery, isClosed: () => this.currentState === 'closed',
      abortSignal: this.abortController.signal, accounting: this.accounting, shutdown: this.shutdown,
      hookRegistry: this._hookRegistry,
      queueFrameworkContext: (text) => this.queueFrameworkContext(text), pushSidebandEvent: (event) => this.pushSidebandEvent(event),
    });
  }

  get state(): SessionState { return this.currentState; }
  get sessionId(): string | undefined { return this.stateManager.getSessionId(); }
  get cwd(): string | undefined { return this.config.cwd; }
  get abortSignal(): AbortSignal { return this.abortController.signal; }
  get hookRegistry(): HookRegistry | undefined { return this._hookRegistry; }
  /** This session's message journal (forks fork from it via `forSubagent`). */
  get messageJournal(): MessageJournal | undefined { return this.journal.current; }

  /**
   * Abort the session with a caller-supplied reason BEFORE calling close().
   * Signal handlers (SIGINT, SIGTERM, SIGHUP) use this so that
   * deriveClosureReason sees a non-'closed' reason and returns 'abort'
   * instead of falling through to 'model_end_turn'.
   *
   * Contract: reason must NOT be 'closed' (reserved for the internal
   * close() path) and must NOT start with 'Budget ' or contain 'timed out'
   * (reserved for budget/timeout classification). Violations throw.
   * Idempotent: if the signal is already aborted, this is a no-op.
   */
  abort(reason: string): void {
    if (reason === 'closed' || reason.startsWith('Budget ') || reason.includes('timed out')) {
      throw new Error(`AgentSession.abort: reserved reason "${reason}" (use a caller-specific string like 'sigint')`);
    }
    if (!this.abortController.signal.aborted) this.abortController.abort(reason);
  }

  private makeSendDeps() {
    return {
      getConfig: () => this.config,
      getAbortController: () => this.abortController,
      getState: () => this.currentState,
      setState: (s: SessionState) => { this.currentState = s; },
      getSessionId: () => this.sessionId,
      runner: this.runner,
      getInputStream: () => this.inputStream,
      getProviderQuery: () => this.providerQuery,
      planExit: this.planExit, pushSidebandEvent: (e: OutputEvent) => this.pushSidebandEvent(e),
    };
  }

  async sendMessage(content: string, options: SendMessageOptions = {}): Promise<Message> {
    return ss.sendMessage(content, options, this.makeSendDeps());
  }

  async sendMessageStructured<T>(content: string, schema: ZodType<T>, options: StructuredMessageOptions = {}): Promise<T> {
    return ss.sendMessageStructured(content, schema, options, this.makeSendDeps());
  }

  async *sendMessageStream(content: string | ContentBlockParam[]): AsyncIterableIterator<OutputEvent> {
    yield* ss.sendMessageStream(content, this.makeSendDeps());
  }

  async interrupt(): Promise<void> {
    await ss.interrupt(this.makeSendDeps());
  }

  setBeforeNextRound(cb: (() => string | undefined) | undefined): void {
    ss.setBeforeNextRound(cb, this.makeSendDeps());
  }

  /**
   * Wire (or re-wire) this surface's Stop-hook delivery callbacks. Until a
   * surface calls this, the session layer does not dispatch Stop at all.
   * Read on every turn end, so calling it after construction is safe.
   *
   * Also wires the provider-side stop-hook seam (issue #2714) so blocking Stop
   * hooks can trigger same-turn continuations. Body extracted to
   * {@link agent-session.stop-hook-wiring} to keep this file under the ceiling.
   */
  wireStopHook(wiring: StopWiring): void {
    this.stopWiring = wiring;
    applyStopHookWiring(this.stopWiring, () => this.config, () => this.stateManager.getSessionId(), () => this.abortController.signal, () => this.conversationHistory, () => this.runner.getActiveTurnToolEvents(), this.providerQuery);
  }

  /**
   * Tear down the SDK lifecycle and rebuild it from the same `AgentConfig`,
   * yielding a session whose conversation context is empty. Forwarding the
   * literal string `/clear` to a provider does NOT clear context (the model
   * sees plain user text), so `/clear` in the CLI calls this method instead.
   *
   * Contract: `reset()` intentionally reuses the already-resolved
   * `mcpInitPromise` and the patched `config.mcpManager` from construction.
   *
   * This means a server that died mid-session is **not** reconnected on
   * reset — `initSdkLifecycle()` runs again (rebuilding the provider query
   * and input stream) but the MCP manager lifecycle is NOT restarted.
   *
   * Rationale: reconnecting MCP servers on every `/clear` would cause
   * observable side-effects (re-running stdio server startup, re-acquiring
   * sockets) that operators do not expect from a context-clear operation.
   * If reconnection after server failure is needed, close and reconstruct
   * the session. This is a deliberate product decision (#4074 item 5).
   */
  async reset(): Promise<void> {
    await resetSession({
      getState: () => this.currentState,
      setState: (s) => { this.currentState = s; },
      getAbortController: () => this.abortController,
      getProviderQuery: () => this.providerQuery,
      getProviderIterator: () => this.providerIterator,
      getInitPromise: () => this.initPromise,
      getShutdown: () => this.shutdown,
      getLedger: () => this.ledger,
      getJournal: () => this.journal,
      getStateManager: () => this.stateManager,
      reinitialize: (patch) => {
        this.config = this.journal.open(patch(this.config));
        this.initSdkLifecycle();
        this.journal.arm(this.config);
      },
    });
  }

  private async onAbort(): Promise<void> {
    void this.ledger.seal('abort');
    this.journal.flush();
    try {
      await this.providerQuery.interrupt(providerAbortReason(this.abortController.signal.reason));
    } catch {
      // Provider interrupt may fail if session is already torn down; swallow.
    }
  }

  private makeConfigDeps(): sc.ConfigDeps {
    return {
      getConfig: () => this.config,
      setConfig: (patch) => { this.config = patch(this.config); },
      getProviderQuery: () => this.providerQuery,
      getStateManager: () => this.stateManager,
      getPlanExit: () => this.planExit,
      pushSidebandEvent: (event) => this.pushSidebandEvent(event),
      getJournal: () => this.journal,
    };
  }

  async setModel(model?: AgentModelInput): Promise<void> { return sc.setModel(model, this.makeConfigDeps()); }
  async setPermissionMode(mode: PermissionMode): Promise<void> { return sc.setPermissionMode(mode, this.makeConfigDeps()); }
  setSystemPrompt(basePrompt: string | undefined): boolean { return sc.setSystemPrompt(basePrompt, this.makeConfigDeps()); }
  setCwd(cwd: string): void { return sc.setCwd(cwd, this.makeConfigDeps()); }
  getPrePlanMode(): PermissionMode | undefined { return this.planExit.getPrePlanMode(); }
  // Invariant: called by the REPL after construction to wire a queue-check
  // predicate into exit_plan_mode — when it returns true the handler skips the
  // elicitation picker so the queued user message drains first.
  setPlanExitQueueCheck(fn: () => boolean): void { if (this.config.planExitControls) this.config.planExitControls.hasPendingUserMessage = fn; }
  getPersistentMode(): import('../persistent/state.js').PersistentModeState | undefined { return this.config.persistentMode; }
  async takePendingPlanExitSeed(): Promise<{ message: string; mode: PermissionMode } | undefined> { return sc.takePendingPlanExitSeed(this.makeConfigDeps()); }

  waitForInitialization(): Promise<SessionMetadata> { return this.stateManager.waitForInitialization(); }
  getSessionIdentity(): SessionIdentity { return this.stateManager.getSessionIdentity(); }
  getSessionMetadata(): SessionMetadata { return this.stateManager.getSessionMetadata(); }
  getQuery(): ProviderQuery { return this.providerQuery; }

  supportedCommands(): Promise<ProviderCommandInfo[]> { return this.providerQuery.supportedCommands(); }
  supportedModels(): Promise<ModelInfo[]> { return this.providerQuery.supportedModels().then((ms) => ms.map(toModelInfo)); }
  supportedAgents(): Promise<AgentInfo[]> { return this.providerQuery.supportedAgents().then((as_) => as_.map(toAgentInfo)); }
  getContextUsage(): Promise<SDKControlGetContextUsageResponse> { return this.providerQuery.getContextUsage().then(toContextUsageResponse); }
  mcpServerStatus(): Promise<McpServerStatus[]> { return this.providerQuery.mcpServerStatus().then((ms) => ms.map(toMcpServerStatus)); }
  accountInfo(): Promise<AccountInfo> { return this.providerQuery.accountInfo(); }
  rewindFiles(userMessageId: string, options?: { dryRun?: boolean; overwriteConflicts?: boolean }): Promise<RewindFilesResult> { return this.providerQuery.rewindFiles(userMessageId, options); }
  compact(): Promise<ProviderCompactResult> { return compact.compactSession(this.makeCompactDeps()); }
  listRewindTargets(): RewindTarget[] { return compact.listRewindTargets(this.makeCompactDeps()); }
  rewindConversation(turnIndex: number): Promise<ProviderRewindConversationResult> { return compact.rewindConversation(turnIndex, this.makeCompactDeps()); }
  /** Idle surface projection replacement: flush the old inode and re-arm the lazy writer. */
  sealEventLedger(): Promise<void> { return this.ledger.seal('rewind'); }

  private makeCompactDeps() {
    return compact.makeCompactDeps(() => this.currentState, (s) => { this.currentState = s; }, () => this.providerQuery);
  }

  getLastResponseMetadata(): ResponseMetadata | null { return this.lastResponseMetadata; }
  getOutputStream(): AsyncIterable<OutputEvent> { return this.outputBroadcast.subscribe(); }

  /**
   * Queue hook-generated framework context (e.g. SubagentStop `injectContext`)
   * for delivery WITH the next real outbound user message.
   *
   * Contract: the provider consumes exactly one input-stream message per turn,
   * so delivering hook context via `pushUserMessage` makes it a turn of its
   * own — and a push that lands after the current turn ends displaces the
   * user's next real message by one queue position (every later send is then
   * answered by the message before it). Holding the context here and
   * prepending it in `sendMessageStreamInternal` keeps one send = one turn.
   */
  queueFrameworkContext(text: string): void { this.runner.queueFrameworkContext(text); }

  withdrawFrameworkContext(text: string): void { this.runner.withdrawFrameworkContext(text); }

  getInputStreamRef(): InputStreamRef {
    return this.runner.createInputStreamRef((content) => this.inputStream.pushUserMessage(content));
  }

  getHistory(): readonly Message[] { return [...this.conversationHistory]; }
  getTurnCount(): number { return this.turnCount; }

  async close(): Promise<void> {
    if (this.currentState === 'closed') return;
    this.currentState = 'closed';
    this.outputBroadcast.close();
    await this.ledger.seal('close');
    // Invariant: provider abort+drain precedes journal close (see agent-session.close.ts).
    await drainAndFinalizeClose({
      abortController: this.abortController, stateManager: this.stateManager,
      providerQuery: this.providerQuery, providerIterator: this.providerIterator,
      initPromise: this.initPromise, journal: this.journal, shutdown: this.shutdown,
      env: this.config.env,
    });
    // #4063: disconnect SDK-owned manager; caller-supplied mcpManager is not touched.
    await disconnectOwnedManager(this.ownedMcpManager);
  }

  /**
   * Accumulate token and cost data from a completed subagent into the
   * session-level rollup that is included in `session_sealed`.
   *
   * Called by the `SubagentManager` (or any caller that constructs a
   * `SubagentHandle`) after each fork reaches `succeeded` status.
   * Thread-safe for sequential single-session use (no concurrent mutation).
   *
   * @param usage   - Token breakdown from {@link SubagentTrace.usage}.
   * @param costUsd - Optional USD cost for this subagent (from
   *                  {@link SubagentSucceededPayload.totalCostUsd}).
   *
   * When `config.maxBudgetUsd` is set, the cost counts toward the same
   * ceiling as this session's own turns (tree budget, checked at completion
   * granularity); crossing it aborts with `BudgetExceededError`.
   */
  recordSubagentCompletion(
    usage?: import('../subagent/result.js').SubagentTrace['usage'],
    costUsd?: number,
  ): void {
    // Tree budget: subagent cost shares config.maxBudgetUsd with this session.
    recordSubagentCompletionInTree(this.accounting, this.config, this.abortController, usage, costUsd);
  }

  /**
   * Push a sideband OutputEvent (subagent lifecycle, background-job state,
   * plan-mode transition) into the broadcast channel and ledger WITHOUT starting
   * a new provider turn. Called by SubagentManager and BackgroundAgentRegistry
   * wired at bootstrap time so lifecycle events reach getOutputStream() consumers
   * (e.g. the web-UI SSE channel). No-op when the session is closed.
   */
  pushSidebandEvent(event: OutputEvent): void {
    if (this.currentState === 'closed') return;
    this.ledger.recordEvent(event);
    this.outputBroadcast.push(event);
  }

  /**
   * Append an AFK remote-control `elicitation` record to this session's own
   * ledger. No-op when the session is unledgered (subagent, ledger disabled,
   * or no provider session id yet).
   */
  recordLedgerElicitation(reqId: string, request: ElicitationRequest): void {
    this.ledger.recordElicitation(reqId, request);
  }
}
