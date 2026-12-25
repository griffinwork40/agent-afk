/**
 * ProviderRouter — per-turn, per-model provider routing for the interactive
 * main session.
 *
 * Problem it solves: `AgentSession` historically bound exactly ONE provider at
 * construction, and `setModel()` only changed the model STRING inside that
 * bound provider. So `/model gpt-5.5` in a session started on a Claude model
 * kept hitting the Anthropic API. Users worked around it with `AFK_PROVIDER`,
 * which force-routes EVERY model (including subagents' Claude picks) to one
 * provider — a sledgehammer that breaks mixed-provider orchestration.
 *
 * This class is a {@link ProviderQuery} facade the session installs as its
 * single `providerQuery`. It owns ONE active inner provider at a time; its
 * long-lived async-iterator pumps the active inner and yields its events
 * straight through. When the selected model's routing SIGNATURE changes — its
 * provider family OR its resolved endpoint/credentials (so a same-family switch
 * onto a different backend counts) — at the next turn boundary it tears down the
 * inner, constructs the target inner (seeded with a router-maintained text
 * shadow history), swallows the new inner's `session.init`, and keeps pumping.
 *
 * Why this beats a session-level reset (the rejected "fork-on-switch"): the
 * swap happens BELOW the session. `AgentSession`'s cost/token/turn accumulators
 * and its SessionStart/SessionEnd hooks (see `agent-session.ts` /
 * `hooks-dispatch.ts`) are untouched by an inner swap — only the inner provider
 * is replaced. So a model switch does not zero budgets or re-fire lifecycle
 * hooks.
 *
 * Invariant: this router is installed ONLY when `config.provider` is unset
 * (no caller-injected provider). When a caller injects a provider, the session
 * uses it directly and this router is never constructed — so injected-provider
 * behavior is unchanged.
 *
 * Invariant: history does NOT round-trip across families at full fidelity.
 * Anthropic `thinking` blocks carry crypto signatures with no OpenAI
 * equivalent, and tool-call ID schemas differ. The router therefore carries a
 * TEXT-ONLY shadow history (`ResumeHistoryTurn[]`) across a family switch — the
 * new model sees prior turns as plain prose, not structured tool/thinking
 * content. This is the documented, accepted degradation for any inner rebuild
 * (cross-family, or same-family onto a different endpoint); same-signature runs
 * keep full native fidelity inside the live inner. When the outgoing inner
 * keeps a message journal, its live {@link ProviderQuery.journalSnapshot} is
 * handed over as `resumeMessages` instead (structured, degraded only where
 * the new family cannot replay a block); the process-start resume snapshot is
 * never re-used on a swap (docs/message-journal.md).
 *
 * @module agent/providers/router/provider-router
 */

import type {
  ModelProvider,
  ProviderQuery,
  ProviderEvent,
  ProviderUserTurn,
  ProviderCommandInfo,
  ProviderModelInfo,
  ProviderAgentInfo,
  ProviderContextUsage,
  ProviderMcpServerStatus,
  ProviderAccountInfo,
  ProviderRewindResult,
  RewindFilesOptions,
  ProviderRewindConversationResult,
  ProviderCompactResult,
  RewindTarget,
} from '../../provider.js';
import type { AgentConfig, ResumeHistoryTurn } from '../../types/config-types.js';
import type { JournalMessage } from '../../journal/index.js';
import { QueryInputStream } from '../../session/input-iterable.js';
import { applySlotCredentials, slotDecidesKey, withoutStartupSlot } from '../../session/slot-credentials.js';
import { slotDenyKey } from '../../tools/operator-denied.slots.js';
import { debugLog } from '../../../utils/debug.js';

/** Collaborators injected for testability (real impls come from the providers/auth layer). */
export interface ProviderRouterDeps {
  /** Map a model id/alias to its concrete provider instance (e.g. `resolveProvider`). */
  resolveProvider: (model: string | undefined) => ModelProvider;
  /** Cheap classifier: the provider FAMILY name for a model (e.g. `providerForModel`). */
  providerNameForModel: (model: string | undefined) => string;
  /**
   * Resolve the API key for a model's OWN provider family, never another
   * family's (anti-leak). Returns undefined when the provider should fall back
   * to its own env source (e.g. `resolveCredentialForModel`).
   */
  resolveApiKey: (model: string | undefined) => string | undefined;
  /** Raw configured main-session fallback model (`models.fallback`), unresolved; omit to disable. */
  getFallbackModel?: () => string | undefined;
  /**
   * Awaited before an inner provider is built for `model`, so a credential
   * tier that needs async work (the stored Claude Code login refresh) is ready
   * before the synchronous `resolveApiKey` read. Must never throw.
   */
  primeCredential?: (model: string | undefined) => Promise<void>;
}

export interface ProviderRouterArgs {
  /** Outer input stream from the session (one long-lived iterable). */
  prompt: AsyncIterable<ProviderUserTurn>;
  config: AgentConfig;
}


// Switch-notice helpers extracted to keep this file within the 350-code-line
// ceiling. See provider-router.switch.ts for docs and rationale.
import {
  buildSwitchNotice,
  prependNotice,
  stringifyUserContent,
} from './provider-router.switch.js';
import { ModelFallbackController, type ActiveInner } from './provider-router.fallback.js';
import { pinSessionIds } from './provider-router.identity.js';

export class ProviderRouter implements ProviderQuery {
  private readonly outerIterator: AsyncIterator<ProviderUserTurn>;
  /** @internal read by the fallback controller. */
  readonly baseConfig: AgentConfig;
  private readonly deps: ProviderRouterDeps;

  /** The model the NEXT turn should run on (updated by `setModel`). */
  /** @internal mutated by the fallback swap. */
  currentModel: string | undefined;
  /** Permission mode / cwd carried across inner swaps. */
  private currentPermissionMode: AgentConfig['permissionMode'];
  private currentCwd: string | undefined;
  /**
   * Composed base system prompt carried across inner swaps, set by
   * `setSystemPrompt`. `undefined` is a MEANINGFUL value here (the operator
   * cleared their overlay), so a separate flag — not a null check — records
   * whether an override was ever applied.
   */
  private currentSystemPrompt: string | undefined;
  private systemPromptOverridden = false;
  /** The provider family `config.apiKey` was resolved for (anti-leak gate). */
  private readonly startupFamily: string;

  /** @internal swapped by the fallback controller. */
  active: ActiveInner | undefined;
  /**
   * The model the `active` inner was built for. Gates the per-turn signature
   * recompute in the event lane: an unchanged model skips resolution entirely,
   * so a session that never switches pays no per-turn cost.
   */
  activeModel: string | undefined;
  closed = false;

  /** Text-only conversation carry, seeded from any resumeHistory, grown per turn. */
  private readonly shadowHistory: ResumeHistoryTurn[];
  private pendingUserText: string | undefined;
  pendingAssistantText = '';
  /** sessionId of the most recent outer turn, forwarded to inner input streams. */
  private lastSessionId: string | undefined;
  /**
   * Steering callback registered via `setBeforeNextRound()`. Stored here so
   * it survives inner provider swaps: whenever `buildInner()` constructs a new
   * active inner, we immediately forward the stored callback if the inner
   * supports it — preventing a model-swap from silently dropping steering.
   */
  private _beforeNextRound: (() => string | undefined) | undefined;
  /**
   * Stop-hook seam callback registered via `setBeforeTurnEnd()`. Stored here
   * so it survives inner provider swaps: whenever `buildInner()` constructs a
   * new active inner, we immediately forward the stored callback if the inner
   * supports it — preventing a model-swap from silently dropping blocking-Stop
   * continuation wiring.
   */
  private _beforeTurnEnd: (import('../../provider.js').BeforeTurnEndFn) | undefined;
  /** Main-session fallback model: arming, swap, replay (provider-router.fallback.ts). */
  private readonly fallback: ModelFallbackController;

  constructor(args: ProviderRouterArgs, deps: ProviderRouterDeps) {
    this.outerIterator = args.prompt[Symbol.asyncIterator]();
    this.baseConfig = args.config;
    this.deps = deps;
    this.currentModel = typeof args.config.model === 'string' ? args.config.model : undefined;
    this.currentPermissionMode = args.config.permissionMode;
    this.currentCwd = args.config.cwd;
    this.startupFamily = deps.providerNameForModel(this.currentModel);
    this.shadowHistory = [...(args.config.resumeHistory ?? [])];
    this.fallback = new ModelFallbackController(this, deps);
  }

  // ---- inner construction -------------------------------------------------

  /**
   * Resolve the effective inner-construction inputs for `model`: its provider,
   * the fully credential-resolved inner config (per-family apiKey anti-leak +
   * per-slot provider/baseUrl/apiKey via {@link applySlotCredentials}), and a
   * routing SIGNATURE capturing the inner's identity.
   *
   * The signature is what {@link buildInner} stores and the event lane / setModel
   * compare against: two models with the same signature can share one live inner;
   * a differing signature forces a rebuild. Crucially it folds in the per-slot
   * endpoint/credentials — without that, a same-family switch onto a different
   * backend (a cloud OpenAI model → a local OpenAI-shim tier on its own baseUrl)
   * would reuse the old inner's frozen credentials and keep hitting the old
   * endpoint. Pure w.r.t. router state: operates on a fresh copy of baseConfig.
   */
  private resolveInner(model: string | undefined): {
    provider: ModelProvider;
    innerConfig: AgentConfig;
    signature: string;
  } {
    const provider = this.deps.resolveProvider(model);

    // Start from the endpoint and key the session had BEFORE its startup slot
    // was applied, or the credential resolved below goes to that slot's server.
    const innerConfig: AgentConfig = withoutStartupSlot(this.baseConfig);
    innerConfig.model = (model ?? this.baseConfig.model) as AgentConfig['model'];

    // Anti-leak credential rule: honor an explicit/startup-resolved key only
    // for the family it was resolved for; otherwise resolve the key for THIS
    // model's family (never inherit another family's credential).
    if (provider.name !== this.startupFamily) innerConfig.apiKey = undefined;
    // The lookup can open a macOS keychain prompt, so skip it when unused.
    if (!slotDecidesKey(model)) innerConfig.apiKey ??= this.deps.resolveApiKey(model);
    if (innerConfig.apiKey === undefined) delete (innerConfig as { apiKey?: string }).apiKey;

    // Per-tier slot credentials (model-slots Stage 2) override when a slot
    // carries explicit provider/baseUrl/apiKey for the (possibly aliased) model.
    applySlotCredentials(innerConfig);

    // Identity = family + resolved endpoint(s) + resolved key. NUL-joined so no
    // value can collide across fields. In-memory only — never logged/persisted.
    const signature = [
      provider.name,
      innerConfig.baseUrl ?? '',
      innerConfig.openaiBaseUrl ?? '',
      innerConfig.apiKey ?? '',
      // Fold the forced-ChatGPT-OAuth intent in: a `provider: 'chatgpt-oauth'`
      // tier clears apiKey + shares the openai base with a plain openai tier, so
      // without this a switch between them would collide and skip the rebuild.
      innerConfig.forceChatgptOAuth ? 'chatgpt-oauth' : '',
      // Symmetric for SuperGrok OAuth vs API-key xAI tiers.
      innerConfig.forceXaiOAuth ? 'xai-oauth' : '',
      innerConfig.forceXaiApiKey ? 'xai-apikey' : '',
      // Slot-only xAI endpoint (not global AFK_OPENAI_BASE_URL).
      innerConfig.xaiBaseUrl ?? '',
      // Per-slot tool deny list (tools.disabledBySlot): the live inner's
      // dispatcher froze the old model's list, so a switch onto a slot with a
      // different list must rebuild rather than forward setModel().
      slotDenyKey(innerConfig.model),
    ].join('\u0000');

    return { provider, innerConfig, signature };
  }

  /**
   * Build the inner provider for `model`. When `seed` is true (a swap), the
   * inner is seeded with `live` (the outgoing inner's journal snapshot, taken
   * BEFORE it closed) when non-empty, else with the text shadow history so
   * the new model sees prior turns as prose. Credentials/endpoint are resolved for the model's OWN family
   * + tier via {@link resolveInner}.
   */
  /** @internal also driven by the fallback swap. */
  buildInner(model: string | undefined, seed: boolean, live?: JournalMessage[]): ActiveInner {
    const { provider, innerConfig, signature } = this.resolveInner(model);
    const input = new QueryInputStream(() => this.lastSessionId);

    // Carry mid-session permission-mode / cwd changes onto the new inner. These
    // do not affect the routing signature (computed in resolveInner above).
    if (this.currentPermissionMode !== undefined) innerConfig.permissionMode = this.currentPermissionMode;
    if (this.currentCwd !== undefined) innerConfig.cwd = this.currentCwd;
    // Flag-gated, not `!== undefined`: clearing the operator overlay is a
    // legitimate override that must survive a model swap too.
    if (this.systemPromptOverridden) innerConfig.systemPrompt = this.currentSystemPrompt;

    if (seed) {
      // Keep the prose shadow for the overflow-guard seed / legacy replay,
      // but hand the new inner the LIVE structured conversation: baseConfig's
      // process-start resumeMessages is stale by now, and both providers
      // prefer it over resumeHistory. Empty/absent snapshot (no journal):
      // drop it so the shadow history is what gets replayed.
      innerConfig.resumeHistory = [...this.shadowHistory];
      if (live !== undefined && live.length > 0) innerConfig.resumeMessages = live;
      else delete innerConfig.resumeMessages;
    }

    // LIVE predicate: the tiers read it at decision time (model-fallback-armed.ts).
    if (this.deps.getFallbackModel !== undefined) innerConfig.modelFallbackArmed = this.fallback.armed;
    const query = provider.query({ prompt: input.createIterable(), config: innerConfig });
    // Forward the stored steering callback onto the new inner immediately so a
    // model swap never silently drops it. The inner silently ignores the call
    // when it does not implement `setBeforeNextRound` (the method is optional).
    if (this._beforeNextRound !== undefined) {
      query.setBeforeNextRound?.(this._beforeNextRound);
    }
    if (this._beforeTurnEnd !== undefined) {
      query.setBeforeTurnEnd?.(this._beforeTurnEnd);
    }
    return {
      family: provider.name,
      signature,
      query,
      iterator: (query as AsyncIterable<ProviderEvent>)[Symbol.asyncIterator](),
      input,
    };
  }

  /** @internal */
  async closeActive(): Promise<void> {
    const a = this.active;
    if (!a) return;
    this.active = undefined;
    try {
      await a.iterator.return?.(undefined as never);
    } catch {
      /* iterator already done */
    }
    try {
      await a.query.close();
    } catch {
      /* provider already closed */
    }
  }

  // ---- shadow history -----------------------------------------------------

  private observeEvent(ev: ProviderEvent): void {
    if (ev.type === 'assistant.message') {
      this.pendingAssistantText += (this.pendingAssistantText ? '\n' : '') + ev.text;
    }
  }

  private commitShadowTurn(): void {
    if (this.pendingUserText === undefined) return;
    this.shadowHistory.push({ user: this.pendingUserText, assistant: this.pendingAssistantText });
    this.pendingUserText = undefined;
    this.pendingAssistantText = '';
  }

  // ---- the multiplexing event lane ---------------------------------------

  // A rebuilt inner mints its own id; the session must keep the one it adopted.
  [Symbol.asyncIterator](): AsyncGenerator<ProviderEvent, void, unknown> {
    return pinSessionIds(this.lane());
  }

  private async *lane(): AsyncGenerator<ProviderEvent, void, unknown> {
    try {
      // Construct the first inner and surface its session.init to the session.
      await this.deps.primeCredential?.(this.currentModel);
      this.active = this.buildInner(this.currentModel, /* seed */ false);
      this.activeModel = this.currentModel;
      yield* this.driveUntilInit(/* swallow */ false);

      while (!this.closed) {
        const next = await this.outerIterator.next();
        if (next.done) break;
        const turn = next.value;
        this.lastSessionId = turn.sessionId;

        // Rebuild the inner at this turn boundary when the resolved routing
        // SIGNATURE for the current model differs from the active inner's. This
        // captures BOTH a provider-family swap AND a same-family endpoint/
        // credential change (e.g. a cloud OpenAI model → a local OpenAI-shim
        // tier on its own baseUrl) — the latter previously slipped through a
        // family-only check, leaving the request on the prior model's frozen
        // backend. Gated on a model change so an unchanged session never pays
        // the per-turn resolution cost (same model ⇒ same signature).
        const modelChanged = this.currentModel !== this.activeModel;
        const needSwap =
          !this.active ||
          (modelChanged && this.resolveInner(this.currentModel).signature !== this.active.signature);
        // Capture the outgoing identity BEFORE `activeModel` is overwritten, so a
        // swap can tell the new inner which model/family it succeeded.
        const previousModel = this.activeModel;
        const previousFamily = this.active?.family;
        this.activeModel = this.currentModel;
        let switchNotice: string | undefined;
        if (needSwap) {
          const live = this.active?.query.journalSnapshot?.(); // before close: the live conversation
          await this.closeActive();
          await this.deps.primeCredential?.(this.currentModel);
          this.active = this.buildInner(this.currentModel, /* seed */ true, live);
          debugLog(`🔀 ProviderRouter: switched inner provider → ${this.active.family} (model=${this.currentModel})`);
          // A rebuild is otherwise invisible to the model (init swallowed, history
          // carried as anonymous prose). On a genuine model change, prepend a
          // one-turn notice so the new inner knows it was switched and that the
          // carried history lost its structure. Guarded on a real prior model so
          // the first inner construction never emits one.
          if (previousModel !== undefined && previousModel !== this.currentModel) {
            switchNotice = buildSwitchNotice(
              previousModel,
              this.currentModel ?? '(unset)',
              previousFamily,
              this.active.family,
            );
          }
          // Swallow the new inner's session.init; propagate a construction error.
          const failed = yield* this.driveUntilInit(/* swallow */ true);
          if (failed) break;
        }

        // Route the user turn to the active inner and pump until turn end. The
        // shadow history records the user's REAL text (no notice); only the
        // outbound content handed to a freshly-swapped inner carries the notice.
        this.pendingUserText = stringifyUserContent(turn.content);
        this.pendingAssistantText = '';
        this.active!.input.pushUserMessage(
          switchNotice ? prependNotice(turn.content, switchNotice) : turn.content,
        );

        while (true) {
          const r = await this.active!.iterator.next();
          if (r.done) {
            this.closed = true;
            break;
          }
          const ev = r.value;
          // Consumed BEFORE the yield: the request never reaches the session.
          // true = replayed on the fallback, keep pumping this same turn.
          if (ev.type === 'model.fallback_request') {
            if (yield* this.fallback.consume(ev, turn)) continue;
            this.commitShadowTurn();
            break;
          }
          this.observeEvent(ev);
          yield ev;
          if (ev.type === 'turn.completed') {
            this.commitShadowTurn();
            break;
          }
          if (ev.type === 'error') {
            this.commitShadowTurn();
            break;
          }
        }
      }
    } finally {
      await this.closeActive();
    }
  }

  /**
   * Drive the active inner until its `session.init`. When `swallow` is false
   * (the first inner) the init is yielded to the session; when true (a swap)
   * it is swallowed so the session never sees a re-init. Returns `true` if the
   * inner failed during init (an `error` event was propagated and routing
   * should stop).
   */
  private async *driveUntilInit(swallow: boolean): AsyncGenerator<ProviderEvent, boolean> {
    while (true) {
      const r = await this.active!.iterator.next();
      if (r.done) {
        yield { type: 'error', error: new Error('provider ended before initialization') };
        this.closed = true;
        return true;
      }
      const ev = r.value;
      if (ev.type === 'session.init') {
        if (!swallow) yield ev;
        return false;
      }
      if (ev.type === 'error') {
        yield ev;
        this.closed = true;
        return true;
      }
      // Any other pre-init event: pass it through (rare; keeps the lane honest).
      yield ev;
    }
  }

  // ---- ProviderQuery delegation ------------------------------------------

  async interrupt(reason: import('../../abort-reason.js').ProviderAbortReason = 'interrupted'): Promise<void> {
    if (this.fallback.noteInterrupt()) return; // mid-swap: the swap synthesises the terminal
    await this.active?.query.interrupt(reason);
  }

  /**
   * Store and forward the steering callback. Stored on `this` so it survives
   * inner provider rebuilds (model swap); `buildInner()` forwards it onto
   * every newly-constructed inner immediately after construction.
   */
  setBeforeNextRound(cb: (() => string | undefined) | undefined): void {
    this._beforeNextRound = cb;
    this.active?.query.setBeforeNextRound?.(cb);
  }

  /**
   * Store and forward the stop-hook seam callback. Stored on `this` so it
   * survives inner provider rebuilds (model swap); `buildInner()` forwards it
   * onto every newly-constructed inner immediately after construction.
   */
  setBeforeTurnEnd(cb: (import('../../provider.js').BeforeTurnEndFn) | undefined): void {
    this._beforeTurnEnd = cb;
    this.active?.query.setBeforeTurnEnd?.(cb);
  }

  async setModel(model?: string): Promise<void> {
    if (this.fallback.deferSetModel(model)) return; // mid-swap: applied once the swap completes
    if (typeof model === 'string' && model.length > 0) {
      this.currentModel = model;
      // Forward to the live inner ONLY for a true same-inner switch — same
      // routing signature (family + endpoint + credentials). A switch that
      // changes the effective backend (e.g. a cloud OpenAI model → a local
      // OpenAI-shim tier on its own baseUrl) must NOT be forwarded: forwarding
      // would leave the request on the old inner's frozen endpoint/credentials.
      // Such a switch is recorded only; the turn-boundary rebuild in the event
      // lane re-points it. (A family-only check used to forward these wrongly.)
      if (this.active && this.resolveInner(model).signature === this.active.signature) {
        await this.active.query.setModel(model);
      }
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.currentPermissionMode = mode as AgentConfig['permissionMode'];
    await this.active?.query.setPermissionMode(mode);
  }

  setCwd(cwd: string): void {
    this.currentCwd = cwd;
    this.active?.query.setCwd?.(cwd);
  }

  /**
   * Contract: returns the INNER query's honest result, not merely "the router
   * accepted the call". The router always implements this method, so returning
   * `true` unconditionally would tell `/afk-md` a hot-reload succeeded even when
   * the active provider cannot apply one (openai-compatible leaves the hook
   * undefined). `?? false` collapses both "no active inner yet" and "inner does
   * not support live swaps" to an honest negative.
   *
   * The value is recorded either way so `buildInner()` carries it onto a fresh
   * inner after a `/model` swap — otherwise switching models would silently
   * revert to the launch-time prompt.
   */
  setSystemPrompt(basePrompt: string | undefined): boolean {
    this.currentSystemPrompt = basePrompt;
    this.systemPromptOverridden = true;
    return this.active?.query.setSystemPrompt?.(basePrompt) ?? false;
  }

  async supportedCommands(): Promise<ProviderCommandInfo[]> {
    return (await this.active?.query.supportedCommands()) ?? [];
  }

  async supportedModels(): Promise<ProviderModelInfo[]> {
    return (await this.active?.query.supportedModels()) ?? [];
  }

  async supportedAgents(): Promise<ProviderAgentInfo[]> {
    return (await this.active?.query.supportedAgents()) ?? [];
  }

  async getContextUsage(): Promise<ProviderContextUsage> {
    return (await this.active?.query.getContextUsage()) ?? {};
  }

  async mcpServerStatus(): Promise<ProviderMcpServerStatus[]> {
    return (await this.active?.query.mcpServerStatus()) ?? [];
  }

  async accountInfo(): Promise<ProviderAccountInfo> {
    return (await this.active?.query.accountInfo()) ?? {};
  }

  async rewindFiles(
    userMessageId: string,
    options?: RewindFilesOptions,
  ): Promise<ProviderRewindResult> {
    const a = this.active;
    if (!a) return { canRewind: false, error: 'no active provider' };
    return a.query.rewindFiles(userMessageId, options);
  }

  async compact(): Promise<ProviderCompactResult> {
    const a = this.active;
    if (a?.query.compact) return a.query.compact();
    return {
      compacted: false,
      reason: 'provider does not support compaction',
      messagesBefore: 0,
      messagesAfter: 0,
    };
  }

  advertisedToolNames(): string[] | undefined {
    return this.active?.query.advertisedToolNames?.();
  }

  journalSnapshot(): JournalMessage[] | undefined {
    return this.active?.query.journalSnapshot?.();
  }

  listRewindTargets(): RewindTarget[] {
    return this.active?.query.listRewindTargets?.() ?? [];
  }

  async rewindConversation(
    turnIndex: number,
  ): Promise<ProviderRewindConversationResult> {
    const a = this.active;
    if (a?.query.rewindConversation) return a.query.rewindConversation(turnIndex);
    return {
      rewound: false,
      reason: 'not-supported',
      messagesBefore: 0,
      messagesAfter: 0,
    };
  }

  /**
   * Duck-typed passthrough for `/reload-plugins` (the session reads this off
   * the live query via structural typing — see `plugin-skills.ts`). Forwards to
   * the active inner when it implements the method; no-op otherwise.
   */
  async reloadPlugins(...args: unknown[]): Promise<unknown> {
    const inner = this.active?.query as unknown as {
      reloadPlugins?: (...a: unknown[]) => unknown;
    };
    if (inner && typeof inner.reloadPlugins === 'function') {
      return inner.reloadPlugins(...args);
    }
    return undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.closeActive();
  }
}
