/**
 * Creates and drives `AgentSession`s that live inside the `afk web` process.
 *
 * Invariant: "owned" is the whole security and correctness boundary of this
 * surface. A session created here shares this process's memory, so its
 * elicitations reach the single-slot `elicitationRouter` that
 * {@link WebElicitationBridge} installs, and a browser can answer them. A
 * session discovered on disk belongs to ANOTHER OS process whose handler lives
 * in its own memory — unreachable from here, which is why the routes layer
 * hard-409s prompts and approvals addressed to it rather than accepting them
 * into a void. This class is the only thing that may add to that set.
 *
 * Streaming is deliberately NOT wired here. `AgentSession` writes its ledger
 * unconditionally (agent-session.ts records the user turn and every output
 * event), and the SSE route independently tails that file. So driving a session
 * needs no event plumbing back to the browser: write to the ledger, and the
 * existing replay-then-tail path delivers it. Draining the iterator here exists
 * only to run the turn to completion.
 */

import { AgentSession } from '../agent/session/agent-session.js';
import { createDefaultHookRegistry } from '../agent/default-hook-registry.js';
import { seedPersistedGrants } from '../agent/permissions-store.js';
import { resolveBaseSystemPrompt } from '../cli/shared-helpers.js';
import { resolveSessionEndpoint } from '../cli/session-endpoint.js';
import { assertWebModel, guardModelSwitch, webModelRefusal, webSessionsAreRouted } from './session-owner.route.js';
import { resolveTopLevelAutoCompact } from '../cli/config/auto-compact.js';
import { prewarmWebSessionMcp, wireWebSession, type WebSessionWiringInternal } from './session-owner.wiring.js';

import type { AgentConfig } from '../agent/types.js';
import type { PermissionMode } from '../agent/types/sdk-types.js';
import type { McpManager } from '../agent/mcp/index.js';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { SessionAutosaver } from '../cli/session-autosave.js';
import { FastModeController } from '../agent/fast-mode.js';
import { WebSessionControl, type SessionControlResult } from './session-owner.control.js';
import type { SlashCommand, SlashContext } from '../cli/slash/types.js';
import { drainAndPersistTurn } from './session-owner.autosave.js';
import type { LiveSink } from './live-broker.js';
import { errorMessage } from '../utils/errors.js';
import { initSessionStats, getStats } from './session-owner.slash.js';


export interface CreateSessionRequest {
  /** Working directory. Ignored unless `allowArbitraryCwd` — see the guard. */
  cwd?: string;
  model?: string;
  /**
   * Authenticated user id from a JWT `sub` claim, forwarded from the HTTP
   * dispatch layer for audit-trail purposes. Undefined in local/bearer mode.
   */
  userId?: string;
}

export interface OwnedSessionInfo {
  id: string;
  cwd: string;
  model: string;
  createdAt: string;
  name?: string;
}

export interface SessionOwnerOptions {
  /** Directory browser-started sessions run in. Defaults to the server's cwd. */
  cwd?: string;
  model: string;
  /**
   * Permission mode for browser-started sessions.
   *
   * `afk web` always passes this explicitly: it resolves the operator's
   * configured `permissionMode` from `afk.config.json` (defaulting to
   * `'bypassPermissions'` for new installs via `DEFAULT_CLI_PERMISSION_MODE`)
   * and the `--bypass-permissions` flag forces `'bypassPermissions'` regardless
   * of config. When this field is omitted (e.g. library/embedded use), the
   * in-class fallback is `'bypassPermissions'` — matching the install default
   * and consistent with `afk serve` (hosted mode), which sets it explicitly.
   *
   * Note: #5166 (2026-11-20) removed the old 'default' mode (per-tool approval
   * prompts); the only valid values today are `'bypassPermissions'` and
   * `'plan'`. The approval card UI and route remain and still carry the
   * model's questions (ask_question).
   */
  permissionMode?: PermissionMode;
  /**
   * Allow a browser-supplied `cwd`. Default false: an authenticated page could
   * otherwise start an agent anywhere on the filesystem, which converts a token
   * leak into arbitrary whole-machine access rather than access scoped to the
   * directory the operator launched the server in.
   */
  allowArbitraryCwd?: boolean;
  /**
   * Enable per-turn file checkpointing for /rewind (#4271).
   *
   * Default: `true` (on). Pass `false` to opt out, matching the REPL's
   * `fileCheckpoints: false` mechanism. When enabled, `write_file`, `edit_file`,
   * `patch_apply`, and bash calls in git repos snapshot file bytes each turn so
   * `/rewind → files | both` can restore them. Setting this to `false` leaves
   * conversation-only rewind available but prevents any file restoration.
   */
  fileCheckpoints?: boolean;
}

/** Owns the lifecycle of every session this process can actually drive. */
export class SessionOwner {
  readonly owned = new Set<string>();
  private readonly sessions = new Map<string, AgentSession>();
  private readonly info = new Map<string, OwnedSessionInfo>();
  /** MCP managers per session — disconnected on close. */
  private readonly mcpManagers = new Map<string, McpManager>();
  /** Per-session serialization chain — see {@link submitPrompt}. */
  private readonly turns = new Map<string, Promise<void>>();
  /**
   * Invariant: this counts prompts ACCEPTED but not yet finished, and it is
   * incremented synchronously inside `submitPrompt` — before it returns.
   * Marking busy from inside the chained `.then()` instead would leave a
   * microtask-wide window in which the turn is accepted but `isBusy` is still
   * false, and two POSTs landing in that window would BOTH clear
   * `handlePrompt`'s 409 gate and chain — the exact unbounded chaining that
   * gate exists to stop.
   *
   * It is a count, not a Set, because turns chain: a plain `delete` in the
   * first turn's `finally` would report the session idle while a second turn
   * was still queued behind it.
   */
  private readonly pending = new Map<string, number>();
  /** Per-session sidecar autosave, so web sessions show up in `/resume`. */
  private readonly autosavers = new Map<string, SessionAutosaver>();
  private readonly controls = new Map<string, WebSessionControl>();
  private cancelChoices?: (sessionId: string) => void;

  /** Web-server instance owns the broker; no process-wide singleton. */
  setChoiceCancellation(cancel: ((sessionId: string) => void) | undefined): void {
    this.cancelChoices = cancel;
  }

  private liveSink?: LiveSink; // Live-text tap (web-server/live-broker.ts); prewarm: session-owner.mcp-warm.ts
  setLiveSink(sink: LiveSink | undefined): void { this.liveSink = sink; }
  prewarm(): () => Promise<void> { return prewarmWebSessionMcp(this.baseCwd); }

  constructor(private readonly options: SessionOwnerOptions) {}

  get defaultModel(): string { return this.options.model; }

  /** Why a new chat on `model` would be refused, or undefined when it would start. */
  modelRefusal(model: string): string | undefined { return webModelRefusal(model, webSessionsAreRouted(), this.options.model); }

  private get baseCwd(): string {
    return this.options.cwd ?? process.cwd();
  }

  /**
   * Construct a session, wait for its id, and register it as drivable.
   *
   * @param resumeConfig - Optional partial AgentConfig injected for /resume and
   *   /fork paths. Only resume-specific fields (resumeMessages, resumeHistory,
   *   resume, sessionId) are safe to merge here; all other config comes from
   *   wiring + options. Lifecycle callers obtain this via resumeConfigFor().
   */
  async create(request: CreateSessionRequest = {}, resumeConfig: Partial<import('../agent/types.js').AgentConfig> = {}): Promise<OwnedSessionInfo> {
    const cwd = this.options.allowArbitraryCwd === true ? (request.cwd ?? this.baseCwd) : this.baseCwd;
    const model = request.model ?? this.options.model;
    // Invariant: decided once, BEFORE any credential is read or executor built.
    // Re-reading it later could put another provider's key on the direct path.
    const routed = webSessionsAreRouted();
    assertWebModel(model, routed, this.options.model);
    const endpoint = resolveSessionEndpoint(model);

    // `resolveBaseSystemPrompt()` calls `loadSystemPrompt()` which throws when
    // AFK_FRAMEWORK_PROMPT_FILE is set to a bad path. Catch here so a stale
    // value in afk.env cannot crash a mid-server session-create request while
    // other sessions stay alive. No bundled-prompt fallback is performed.
    let rawPrompt: string | undefined;
    let rawPromptSource: string | undefined;
    let operatorOverlay: string | undefined;
    try {
      ({ prompt: rawPrompt, source: rawPromptSource, overlay: operatorOverlay } = resolveBaseSystemPrompt(cwd));
    } catch (err) {
      throw new Error(
        `Session creation failed: AFK_FRAMEWORK_PROMPT_FILE error: ${errorMessage(err)}. ` +
          'Unset or fix AFK_FRAMEWORK_PROMPT_FILE to create new sessions.',
      );
    }

    // Full executor + trace + MCP wiring (mirrors REPL/Telegram Anthropic).
    const fastModeController = new FastModeController();
    const wiring = await wireWebSession({
      model, endpoint, cwd, rawPrompt, rawPromptSource, operatorOverlay, fastModeController,
    }) as WebSessionWiringInternal;

    // Hook registry with the shared memory store so session-end writes land in
    // the same instance the provider's memory tools read from.
    // No hooksAtSessionCwd / userHooks: loadHooksConfig is not called here.
    // The web surface runs inside a long-lived server process that may serve
    // sessions for many different cwds; loading project-scoped hook files at
    // session-create time would run untrusted code from an arbitrary directory
    // chosen by the browser. User-scope hooks (~/.afk/hooks/) are similarly
    // omitted: the web server has no concept of "the current user's config dir"
    // relative to a browser-supplied session cwd. Both gaps are recorded in the
    // surface capability census (surface-capability-census.test.ts) under the
    // 'web' surface as intentional omissions.
    const getPermissionMode = () => session?.getSessionMetadata().permissionMode ?? (this.options.permissionMode ?? 'bypassPermissions');
    const { registry } = createDefaultHookRegistry(
      undefined, 'web', wiring.memoryStore, getPermissionMode, undefined,
      { cwd, traceWriter: wiring.traceWriter },
    );

    const config: AgentConfig = {
      model,
      surface: 'web',
      apiKey: endpoint.apiKey,
      ...(endpoint.baseUrl !== undefined ? { baseUrl: endpoint.baseUrl } : {}),
      cwd,
      hookRegistry: registry,
      permissionMode: this.options.permissionMode ?? 'bypassPermissions',
      // Exactly one of the two: a factory alone always means the router, a
      // provider alone always means the direct path (see session-owner.route.ts).
      ...(routed ? { providerFactory: wiring.providerFactory } : { provider: wiring.provider }),
      drainSubagents: wiring.drainSubagents,
      getPendingChildTerminalWrites: wiring.getPendingChildTerminalWrites,
      getPendingChildBillingStreams: wiring.getPendingChildBillingStreams,
      ...(wiring.systemPrompt !== undefined ? { systemPrompt: wiring.systemPrompt } : {}),
      ...(wiring.systemPromptSource !== undefined ? { systemPromptSource: wiring.systemPromptSource } : {}),
      ...(wiring.traceWriter !== undefined ? { traceWriter: wiring.traceWriter } : {}),
      // File checkpointing for /rewind (#4271): default on, opt-out via fileCheckpoints:false.
      enableFileCheckpointing: this.options.fileCheckpoints !== false,
      // Top-level session: default-on auto-compaction (env > config > 0.45).
      autoCompact: resolveTopLevelAutoCompact(),
      // Resume/fork fields — only safe resume-specific keys merged here.
      ...(resumeConfig.resume !== undefined ? { resume: resumeConfig.resume } : {}),
      ...(resumeConfig.sessionId !== undefined ? { sessionId: resumeConfig.sessionId } : {}),
      ...(resumeConfig.resumeMessages !== undefined ? { resumeMessages: resumeConfig.resumeMessages } : {}),
      ...(resumeConfig.resumeHistory !== undefined ? { resumeHistory: resumeConfig.resumeHistory } : {}),
    };

    const session = new AgentSession(config, wiring.traceWriter);
    // These stores were created for this web session, not by the provider.
    // Keep them alive through SessionEnd hooks and child draining, even when
    // close rejects; coalesce repeated/concurrent closes into one teardown.
    const close = session.close.bind(session);
    let ownedId: string | undefined;
    let closing: Promise<void> | undefined;
    session.close = () => closing ??= (async () => {
      try { await close(); } finally {
        if (ownedId !== undefined) this.cancelChoices?.(ownedId);
        try { wiring.memoryStore.close(); } finally { wiring.workspaceStore.close(); }
      }
    })();

    // Late-bind the deferred parent proxy so executors resolve session fields.
    wiring.__bindSession(session);
    guardModelSwitch(session, model, routed, this.options.model);
    seedPersistedGrants(wiring.provider);

    // Wire session-layer Stop dispatch (#2957) — every other surface (REPL,
    // chat, Telegram, daemon) does, and until a surface calls this the session
    // never fires Stop. Web sessions are persistent and take further prompts,
    // so injectContext rides the next user turn. Block/timeout outcomes are
    // already recorded in the trace; the browser has no notice channel for them.
    //
    // Limitation: `getHasNextTurn: () => true` queues hook context optimistically,
    // assuming the browser tab is still open. If the tab closes before the next
    // prompt arrives, the queued context prepends to a much-later turn instead of
    // being discarded. This is a known trade-off for web sessions; the daemon
    // surface avoids it by returning `() => false` (drop context).
    session.wireStopHook({
      getHasNextTurn: () => true,
      onStopInjectContext: (text) => { session.queueFrameworkContext(text); },
    });

    // Invariant: the id is provider-issued and undefined until initialization
    // resolves. Registering as owned before this point would make prompt and
    // approve 409 against an id the caller was just handed.
    const metadata = await session.waitForInitialization().catch(async (error: unknown) => {
      await session.close().catch(() => {});
      throw error;
    });
    const id = metadata.sessionId ?? session.sessionId;
    ownedId = id;
    if (id === undefined) {
      await session.close().catch(() => {});
      throw new Error('session initialized without an id');
    }

    const record: OwnedSessionInfo = {
      id,
      cwd,
      model,
      createdAt: new Date().toISOString(),
    };
    this.sessions.set(id, session);
    initSessionStats(id, model);
    this.info.set(id, record);
    this.owned.add(id);
    const stats = getStats(id)!;
    stats.cwd = cwd;
    const control = new WebSessionControl(id, session, stats, (meta) => {
      record.model = meta.model;
      if (meta.name) record.name = meta.name;
      else delete record.name;
    }, fastModeController, this, wiring.executors.setDefaultSubagentModel);
    this.controls.set(id, control);
    this.autosavers.set(id, control.autosaver((err) => {
      console.error(`[afk web] session ${id} autosave failed; it may not be resumable:`, err);
    }));
    if (wiring.mcpManager !== undefined) this.mcpManagers.set(id, wiring.mcpManager);
    return record;
  }

  /**
   * Queue a prompt for an owned session.
   *
   * Contract: returns once the turn has been ACCEPTED, not once it completes.
   * Awaiting completion would hold the HTTP response open for the entire turn —
   * minutes, for a long agent run — while the browser is already receiving that
   * turn's output over SSE. Turns are chained per session so two rapid posts
   * serialize instead of racing `assertCanSend`.
   */
  submitPrompt(sessionId: string, text: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`session ${sessionId} is not owned by this process`);

    // Marked busy synchronously inside enqueueTurn, so the caller's 409 gate
    // sees it the moment this returns — see the `pending` field comment.
    this.enqueueTurn(sessionId, session, text);
  }

  /**
   * Queue a skill-invocation message (ContentBlockParam[]) for an owned session.
   *
   * Identical turn-serialization and backpressure semantics as `submitPrompt`,
   * but accepts the pre-built multi-block payload that `buildSkillInvocationMessage`
   * produces. `sendMessageStream` accepts `string | ContentBlockParam[]`, so the
   * only difference is the input type.
   */
  submitSkillMessage(sessionId: string, message: ContentBlockParam[]): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`session ${sessionId} is not owned by this process`);

    this.enqueueTurn(sessionId, session, message);
  }

  /**
   * Shared turn serialization for `submitPrompt` / `submitSkillMessage`.
   *
   * Invariant: the pending count is incremented synchronously, before any
   * await, so a caller's 409 gate observes the session as busy the moment the
   * submit method returns. Turns chain per session so rapid submits serialize
   * instead of racing `assertCanSend`.
   */
  private enqueueTurn(
    sessionId: string,
    session: AgentSession,
    message: string | ContentBlockParam[],
  ): void {
    this.pending.set(sessionId, (this.pending.get(sessionId) ?? 0) + 1);

    const previous = this.turns.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        try {
          // The ledger is written as a side effect of the turn; the SSE route
          // tails it. Draining runs the turn to completion, then the completed
          // turn is saved to the session sidecar.
          await drainAndPersistTurn(session, message, this.autosavers.get(sessionId), this.controls.has(sessionId) ? undefined : sessionId, this.liveSink && { sink: this.liveSink, sessionId });
        } finally {
          const remaining = (this.pending.get(sessionId) ?? 1) - 1;
          if (remaining > 0) this.pending.set(sessionId, remaining);
          else this.pending.delete(sessionId);
        }
      });

    this.turns.set(sessionId, next);
    // Surface nothing to the caller beyond acceptance, but never leave an
    // unhandled rejection: a failed turn records an `error` in the ledger,
    // which is the browser's channel for it.
    next.catch(() => {});
  }

  /**
   * The session's working directory. Needed by slash dispatch to run preflights
   * that shell out (e.g. `gh pr view` for /review).
   */
  getSessionCwd(sessionId: string): string | undefined {
    return this.info.get(sessionId)?.cwd;
  }

  /**
   * The session id from the provider (may differ from the map key before
   * initialization). Needed by slash dispatch for preflight artifact dirs.
   */
  getProviderSessionId(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    return session?.sessionId;
  }

  /**
   * True from the moment a prompt is accepted until its turn finishes.
   * Read by `handlePrompt` to 409 a second prompt rather than chain it.
   */
  isBusy(sessionId: string): boolean {
    return (this.pending.get(sessionId) ?? 0) > 0;
  }

  /**
   * Reserve a pending-turn slot synchronously, before an async slash dispatch
   * begins. This closes the backpressure gap: without it, a second prompt could
   * arrive after the first passed the `isBusy` gate but before
   * `submitSkillMessage` incremented `pending`.
   *
   * Contract: every `reserveTurn` must be paired with exactly one
   * `releaseTurn`. For skill turns, `submitSkillMessage` increments `pending`
   * itself, so the caller releases the reservation after submitting — net
   * pending stays 1. For non-skill exits (passthrough / repl-only / unknown),
   * the caller releases immediately because no turn is queued.
   */
  reserveTurn(sessionId: string): void {
    this.pending.set(sessionId, (this.pending.get(sessionId) ?? 0) + 1);
  }

  /**
   * Release a previously reserved pending-turn slot. Safe to call even if
   * the slot was never reserved (count floors at 0 and is deleted).
   */
  releaseTurn(sessionId: string): void {
    const remaining = (this.pending.get(sessionId) ?? 1) - 1;
    if (remaining > 0) this.pending.set(sessionId, remaining);
    else this.pending.delete(sessionId);
  }

  /**
   * The id clients know a session by, given the id it uses itself. They differ
   * after /clear in a resumed session, which starts over under a new id.
   * An id this owner does not know is returned as it is.
   */
  chatIdOf(sessionId: string): string {
    if (this.sessions.has(sessionId)) return sessionId;
    for (const [id, session] of this.sessions) if (session.sessionId === sessionId) return id;
    return sessionId;
  }

  /**
   * Remove an ended session from all owner maps and close it.
   *
   * Called by `handleWebExit` after the sidecar is persisted and the turn
   * reservation is released, so the session is no longer drivable:
   * - `listWebSessions` stops classifying it as live (owned set is empty)
   * - prompt and command routes 409 with `session_not_owned`
   * - a subsequent autosave cannot undo the exit by writing without `endedAt`
   *
   * In-flight SSE tails are unaffected: they tail the ledger FILE, not the
   * in-memory session object, so they drain to completion regardless.
   *
   * Failures from `session.close()` are swallowed — the session is removed
   * from the maps regardless, matching the semantics of `closeAll`.
   */
  retire(id: string): void {
    this.cancelChoices?.(id);
    const session = this.sessions.get(id);
    this.owned.delete(id);
    this.sessions.delete(id);
    this.info.delete(id);
    const control = this.controls.get(id);
    this.controls.delete(id);
    this.pending.delete(id);
    this.turns.delete(id);
    this.autosavers.delete(id);
    const mcpManager = this.mcpManagers.get(id);
    this.mcpManagers.delete(id);
    // Close async but do not await — retire() is called from an async context
    // (handleWebExit is async) but callers do not await the cleanup.
    // Contract: session closes BEFORE control, mirroring closeAll() — a closing
    // session may raise a final tool call that needs the MCP/control transport alive.
    if (session) session.close().catch(() => {});
    if (control) control.close().catch(() => {});
    if (mcpManager) mcpManager.disconnectAll().catch(() => {});
  }

  /** Soft-interrupt an in-flight turn. The session stays usable afterwards. */
  async interrupt(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`session ${sessionId} is not owned by this process`);
    this.cancelChoices?.(sessionId);
    await session.interrupt();
  }

  list(): OwnedSessionInfo[] {
    return [...this.info.values()];
  }

  /**
   * Look up a single owned session by id.
   * Returns the AgentSession, or undefined if not found.
   */
  getSession(id: string): import('../agent/session/agent-session.js').AgentSession | undefined {
    return this.sessions.get(id);
  }

  /** Route has already acquired the single busy reservation. */
  executeSessionControl(id: string, cmd: SlashCommand, ctx: SlashContext, args: string): Promise<SessionControlResult> {
    const control = this.controls.get(id);
    if (!control) throw new Error(`session ${id} has no control adapter`);
    return control.execute(cmd, ctx, args);
  }


  /**
   * Close every owned session.
   *
   * Contract: failures are swallowed per session so one wedged close cannot
   * strand the others — this runs on the shutdown path, where partial teardown
   * is strictly worse than best-effort teardown.
   */
  async closeAll(): Promise<void> {
    for (const id of this.sessions.keys()) this.cancelChoices?.(id);
    const all = [...this.sessions.values()];
    const mcps = [...this.mcpManagers.values()];
    const controls = [...this.controls.values()];
    this.controls.clear();
    this.sessions.clear();
    this.info.clear();
    this.owned.clear();
    this.pending.clear();
    this.turns.clear();
    this.mcpManagers.clear();
    this.autosavers.clear();
    // Sessions close BEFORE controls, controls BEFORE MCP disconnect: a closing
    // session may raise a final tool call that needs the MCP transport alive.
    await Promise.all(all.map((s) => s.close().catch(() => {})));
    await Promise.all(controls.map((c) => c.close().catch(() => {})));
    await Promise.all(mcps.map((m) => m.disconnectAll().catch(() => {})));
  }
}
