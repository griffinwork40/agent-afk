/**
 * Telegram chat session management
 * @module telegram/session-manager
 */

import type { IAgentSession, AgentConfig, AgentModelInput, ThinkingConfig, EffortLevel, PermissionMode, ResponseMetadata } from '../agent/types.js';
import { setElicitationRoute } from './elicitation-route-registry.js';
// Shared session-persistence utilities. These live under src/cli/ but are
// surface-agnostic (pure functions over SessionStats / sidecar files); the
// Telegram bot reuses them so a chat session lands in the SAME
// ~/.afk/state/sessions/<sessionId>.json store the CLI's /resume reads. A
// future cleanup could relocate them to a neutral module — for now this is the
// only telegram→cli edge and there is no import cycle (they never import telegram).
import { createSessionStats, recordTurn } from '../cli/slash/session-stats.js';
import { saveSession } from '../cli/session-store.js';
import type { SessionStats } from '../cli/slash/types.js';
import { type TelegramRoute, routeKey } from './route.js';
import { DEFAULT_MODEL_FALLBACK } from '../agent/session/default-model.js';
import { sessionRegistry, type SessionRegistry } from '../agent/session/session-registry.js';
import { ensureRegistryHandle, archiveRegistryHandle } from './session-manager.registry.js';
import { hydrateStatsFromStore, getRouteSessionId, getRouteSessionName, persistSessionName } from './session-manager.hydrate-stats.js';
import { evictIdleSessions, evictStaleSessionData, clearElicitationRouteForKey } from './session-manager.evict-idle.js';
import { demandLoadSidecar } from './session-manager.demand-load.js';
import { loadSessionsFromDisk, saveSessionsToDisk } from './session-manager.disk-io.js';
import { listChatSessionsImpl, switchToSessionImpl } from './session-manager.switcher.js';
import { buildAndRegisterSession } from './session-manager.session-builder.js';
import { MemoryStore } from '../agent/memory/index.js';
import { beginConversationResetImpl, finishConversationResetImpl, resetSessionImpl } from './session-manager.reset.js';
import { palette } from '../cli/palette.js';

/**
 * Public methods that used to take a bare `chatId: number` now take a route
 * target. A bare `number` is accepted as shorthand for that chat's General
 * topic — `{ chatId: n }` — so every pre-topics caller (and the entire existing
 * telegram test suite) is byte-identical: `routeKey({ chatId: n })` === the
 * legacy `String(n)` key. A real topic passes a full `TelegramRoute` with a
 * `threadId`, which keys as `${chatId}:${threadId}` and isolates that topic's
 * session/queue/elicitation from every other topic in the same chat.
 */
export type RouteTarget = TelegramRoute | number;

/** Normalize a RouteTarget to a full route. A bare number is the General topic. */
function toRoute(target: RouteTarget): TelegramRoute {
  return typeof target === 'number' ? { chatId: target } : target;
}

/**
 * Session data for persistence
 */
export interface SessionData {
  /**
   * Telegram chat id — retained for provenance and outbound sends
   * (`stats.telegramChatId`, `bot.telegram.sendMessage(chatId, …)`). The
   * in-memory maps and the on-disk sidecar are keyed by the ROUTE (see
   * `routeKey`), not this field: General topics key as `String(chatId)`
   * (unchanged on disk for existing users), a real topic as `${chatId}:${threadId}`.
   */
  chatId: number;
  /**
   * Topic thread id when this session belongs to a non-General topic; absent
   * for General / topics-off. Persisted so a per-topic sidecar round-trips its
   * route on reload (the routeKey is otherwise recoverable only from the filename).
   */
  threadId?: number;
  model: AgentModelInput;
  createdAt: string;
  lastActivity: string;
  /**
   * SDK session id of the live AgentSession, captured once the session
   * initializes and a turn is recorded. Persisted so it survives bot restart
   * and so the chat's conversation can be located in the shared session store.
   */
  sessionId?: string;
  /**
   * Per-chat working directory override. When set, the AgentSession (and
   * its forked subagents) operate in this directory rather than the
   * bot-global `botCwd`. Set via the `/cd` slash command.
   *
   * Persisted to disk so the cwd survives bot restart.
   */
  cwd?: string;
}

/**
 * One resumable conversation for a chat, surfaced by the `/sessions` switcher.
 * Derived from the shared sidecar store (telegram sidecars for this chatId).
 */
export interface ChatSessionInfo {
  /** SDK session id — the resume target passed to `/switch`. */
  sessionId: string;
  /** Human-readable name (auto or via `/name`), when set. */
  name?: string;
  model: AgentModelInput;
  /** Recorded turns in the conversation. */
  turns: number;
  /** Sidecar `savedAt` (ms) — most-recent activity; list is sorted by this desc. */
  lastActive: number;
  /** True when this is the chat's currently-active conversation. */
  active: boolean;
}

/**
 * Session manager options
 */
export interface SessionManagerOptions {
  /** Directory to store session data */
  dataDir?: string;

  /**
   * Default model for new sessions. Accepts any harness model input —
   * Claude short aliases, raw `claude-*` ids, OpenAI model ids.
   */
  defaultModel?: AgentModelInput;

  /** API key for the active provider (Anthropic or OpenAI-compatible). May be empty when using OAuth state. */
  apiKey: string;

  /** SDK settingSources (e.g. ['user','project']) so sessions load native slash commands/skills */
  settingSources?: ('user' | 'project')[];

  /** Default thinking config threaded into every spawned session. */
  thinking?: ThinkingConfig;

  /** Default effort level threaded into every spawned session. */
  effort?: EffortLevel;

  /**
   * Bot-level permissionMode from afk.config.json. Forwarded into every new
   * session's AgentConfig so the plan-mode guard in finalizeTelegramSession
   * (session-lifecycle.ts) is reachable. Without this wire the guard is inert
   * against `afk config set permissionMode plan` (#3927).
   */
  permissionMode?: PermissionMode;

  /**
   * Bot-global working directory fallback. Used as the cwd for any chat
   * that has not set a per-session override via `/cd`. Typically sourced
   * from the `AFK_TELEGRAM_CWD` env var in the bot bootstrap.
   *
   * Per-session `data.cwd` (set via `/cd`) takes precedence over this.
   */
  botCwd?: string;

  /** Factory function to create agent sessions */
  createSession: (config: AgentConfig) => Promise<IAgentSession>;
  /**
   * Per-route idle-wake callback factory. When provided, it is forwarded to
   * `createTelegramSessionFactory` (via `TelegramSessionFactoryOptions`) so
   * that each session's `TelegramBgResultNotifier.onInjectable` is wired to
   * automatically synthesise a new Telegram turn when a background subagent
   * result lands on an idle session.
   *
   * The factory is called once per session at creation time. It receives the
   * session's chatId and threadId and must return the () => void hook bound to
   * that route. The implementation in bot.ts closes over `messageHandler`.
   *
   * When undefined, the idle-wake path is skipped and results are delivered
   * only on the next user-initiated message (the pre-fix behaviour).
   */
  onInjectableForRoute?: (chatId: number, threadId: number | undefined) => () => void;
  /**
   * Milliseconds of inactivity after which an idle AgentSession is closed and
   * its memory freed (P2-1, #1687). sessionData (model/cwd) is kept and
   * reloaded on demand. Default: 4h. Sourced from AFK_TELEGRAM_SESSION_IDLE_MS.
   */
  idleSessionMs?: number;

  /**
   * Optional session registry override for test isolation. Defaults to the
   * process-wide `sessionRegistry` singleton when not provided.
   */
  registry?: SessionRegistry;

  /**
   * Shared MemoryStore passed to injectProjectRecall / injectEpisodeRecall so
   * the Telegram surface does not open a second SQLite handle per session.
   * When omitted, SessionManager creates one lazily at construction time.
   */
  memoryStore?: MemoryStore;

  /**
   * Called fire-and-forget when a new session is created and a wave-manifest
   * resumption offer is available. The caller (TelegramBot) is responsible for
   * forwarding the offer text to the chat. Never invoked when no offers exist.
   *
   * May return a Promise<boolean> where `true` means the message was delivered
   * and `false` means delivery failed (e.g. 429, network error, blocked bot).
   * A void/undefined return is treated as "assumed delivered" for backward
   * compatibility. When delivery fails (false), `offeredAt` is NOT stamped so
   * the offer is re-surfaced in the next session.
   */
  onResumptionOffer?: (route: TelegramRoute, text: string) => void | Promise<boolean>;
}

/**
 * Manages Telegram chat sessions.
 *
 * Invariant: every live-session map is keyed by `routeKey(route)`, NOT a bare
 * chatId. General / topics-off routes normalize to `String(chatId)` (so an
 * existing single-session user is byte-identical to the pre-topics bot), while a
 * real Telegram topic keys as `${chatId}:${threadId}` — giving one fully-isolated
 * AgentSession per topic inside a single chat. Public methods accept a
 * `RouteTarget` (a full `TelegramRoute`, or a bare `number` treated as that chat's
 * General topic) and compute the routeKey internally.
 */
/**
 * Resolved options shape stored by {@link SessionManager}. Optional fields that
 * are passed through unchanged stay as `Pick` (no `Required` wrapper) so callers
 * that leave them undefined do not have to supply a placeholder. `idleSessionMs`
 * lives in the `Required` half because the constructor always fills it in.
 */
type ResolvedSessionManagerOptions = Required<
  Omit<SessionManagerOptions, 'createSession' | 'settingSources' | 'thinking' | 'effort' | 'botCwd' | 'permissionMode' | 'registry' | 'onResumptionOffer' | 'onInjectableForRoute' | 'memoryStore'>
> & Pick<SessionManagerOptions, 'createSession' | 'settingSources' | 'thinking' | 'effort' | 'botCwd' | 'permissionMode' | 'registry' | 'onResumptionOffer' | 'onInjectableForRoute' | 'memoryStore'>;

export class SessionManager {
  private sessions = new Map<string, IAgentSession>();
  /** In-flight creation promises — prevent duplicate session spawns on concurrent messages (per route). */
  private pendingSessions = new Map<string, Promise<IAgentSession>>();
  private sessionData = new Map<string, SessionData>();
  /**
   * Per-route accumulating session stats (turns, totals, name, sessionId).
   * Recorded on each completed turn and written to the shared session store
   * so the CLI can `--resume <name>` a Telegram conversation. Reset whenever
   * the underlying AgentSession is torn down (/clear, model switch, /cd) so a
   * fresh sessionId and name are captured for the rebuilt session.
   */
  private sessionStats = new Map<string, SessionStats>();
  /**
   * Routes that have already logged an autosave failure this conversation.
   * Per-turn autosave is best-effort, but a persistent failure (EACCES,
   * ENOSPC) would otherwise be silently swallowed every turn while the user
   * assumes the chat is resumable from the CLI. Log the FIRST failure per route
   * and stay quiet afterwards; the entry is cleared on _resetStats so a fresh
   * conversation gets a fresh warning.
   */
  private autosaveFailureLogged = new Set<string>();
  /**
   * Routes with a staged `/switch` resume target (SDK session id). Consumed once
   * by the next getSession() to build the rebuilt session with `config.resume`
   * so it continues the chosen prior conversation. Cleared on any teardown
   * (/clear, model switch, /cd) via _resetStats so those start fresh, never
   * resuming a stale target.
   */
  private pendingResume = new Map<string, string>();
  private options: ResolvedSessionManagerOptions; // idleSessionMs is in the Required half
  /** Timer handle for periodic sessionData eviction. Unref'd so it never prevents process exit. */
  private _evictionTimer: ReturnType<typeof setInterval> | undefined;
  /** True when this manager created its own MemoryStore; false when one was injected by the caller. */
  private _ownsMemoryStore = false;

  constructor(options: SessionManagerOptions) {
    // Track whether this manager created its own store so closeAll() only closes
    // stores it owns — not stores injected by the caller (e.g. entry.ts's
    // sharedMemoryStore which has its own teardown path). (#5819)
    this._ownsMemoryStore = options.memoryStore === undefined;
    this.options = {
      dataDir: options.dataDir || './data/telegram-sessions',
      // Same tier default as CLI getModel(), so a rebound tier changes both.
      defaultModel: options.defaultModel || DEFAULT_MODEL_FALLBACK,
      apiKey: options.apiKey,
      settingSources: options.settingSources,
      thinking: options.thinking,
      effort: options.effort,
      botCwd: options.botCwd,
      permissionMode: options.permissionMode,
      createSession: options.createSession,
      registry: options.registry,
      onResumptionOffer: options.onResumptionOffer,
      onInjectableForRoute: options.onInjectableForRoute,
      idleSessionMs: options.idleSessionMs ?? 4 * 60 * 60 * 1000,
      memoryStore: options.memoryStore ?? new MemoryStore(),
    };
    // Periodic eviction keeps the sessionData AND idle-session maps bounded
    // during long uptime (#1657, #1662). Fire-and-forget: the async return is
    // intentionally not awaited — the timer is best-effort housekeeping.
    this._evictionTimer = setInterval(() => { this._evictStaleSessionData().catch(err => console.error(palette.error(`[session-manager] eviction cycle error: ${err instanceof Error ? err.message : String(err)}`))); }, 60 * 60 * 1000); this._evictionTimer.unref();
  }

  /**
   * Get existing session for a route without creating one.
   * Used e.g. to read SDK-native slash commands for /help.
   */
  getSessionIfExists(target: RouteTarget): IAgentSession | undefined {
    return this.sessions.get(routeKey(toRoute(target)));
  }

  /**
   * Get or create a session for a route (chat + optional topic thread).
   * Concurrent calls share a single in-flight creation promise — two Telegram
   * messages arriving within milliseconds must not spawn duplicate sessions.
   */
  async getSession(target: RouteTarget): Promise<IAgentSession> {
    const route = toRoute(target);
    const key = routeKey(route);

    const existing = this.sessions.get(key);
    if (existing) {
      this._touchActivity(key);
      return existing;
    }

    // If there is already an in-flight creation for this route, wait for it.
    // Use try/finally so _touchActivity runs on both success and rejection —
    // invariant: callers must not observe a stale lastActivity on retry after a failure.
    const inflight = this.pendingSessions.get(key);
    if (inflight) {
      try {
        const session = await inflight;
        return session;
      } finally {
        this._touchActivity(key);
      }
    }

    // No session and no pending creation — start one. New SessionData carries
    // the chatId (provenance/sends) and the topic threadId (route round-trip).
    const data = this.sessionData.get(key) ?? this._newData(route);

    // Delegates session-creation to buildAndRegisterSession
    // (session-manager.session-builder.ts): builds AgentConfig, applies resume,
    // injects memory/companion, registers with registry + elicitation router.
    const creationPromise = buildAndRegisterSession(route, key, data, this.options, {
      sessions: this.sessions,
      sessionData: this.sessionData,
      pendingResume: this.pendingResume,
      ensureRegistryHandle: (r, d) => this._ensureRegistryHandle(r, d),
    });

    this.pendingSessions.set(key, creationPromise);
    try {
      const session = await creationPromise;
      this._touchActivity(key);
      return session;
    } finally {
      // Always clean up the in-flight entry regardless of success or failure.
      this.pendingSessions.delete(key);
    }
  }

  /** Build a fresh SessionData for a route, carrying chatId + topic threadId. */
  private _newData(route: TelegramRoute): SessionData {
    const ts = new Date().toISOString();
    const data: SessionData = { chatId: route.chatId, model: this.options.defaultModel, createdAt: ts, lastActivity: ts };
    if (route.threadId !== undefined) data.threadId = route.threadId;
    return data;
  }

  private _touchActivity(key: string): void {
    const data = this.sessionData.get(key);
    if (data) data.lastActivity = new Date().toISOString();
  }

  /** Delegate to the extracted registry-wiring module. Resolves the registry ref once. */
  private _ensureRegistryHandle(route: TelegramRoute, data: SessionData): void {
    ensureRegistryHandle(this.options.registry ?? sessionRegistry, route, data, this.options.defaultModel);
  }

  /** Record a completed turn. Reuses CLI's recordTurn + saveSession. Best-effort. */
  recordTelegramTurn(
    target: RouteTarget,
    userText: string,
    assistantText: string,
    metadata?: ResponseMetadata,
  ): void {
    const route = toRoute(target);
    const key = routeKey(route);
    const stats = this._getOrCreateStats(route);

    // Capture the SDK sessionId from the live session if the turn metadata
    // didn't carry one (recordTurn also sets it from metadata when present).
    const live = this.sessions.get(key);
    if (!stats.sessionId && live?.sessionId) stats.sessionId = live.sessionId;

    recordTurn(stats, userText, assistantText, metadata);

    if (!stats.sessionId && live?.sessionId) stats.sessionId = live.sessionId;

    // Mirror the captured sessionId into SessionData so it survives bot restart.
    const data = this.sessionData.get(key);
    if (data && stats.sessionId) data.sessionId = stats.sessionId;

    // Register the sessionId → route mapping so the elicitation handler can
    // route ask_question prompts to the correct topic thread. Idempotent — safe
    // to call on every turn even when the mapping already exists.
    if (stats.sessionId) setElicitationRoute(stats.sessionId, route);

    // Persist to the shared store. Requires a sessionId to key the file;
    // without one (rare provider that emits none) the turn stays in memory and
    // is flushed once a sessionId appears on a later turn.
    if (stats.sessionId) {
      try {
        saveSession(stats);
      } catch (err) {
        // Best-effort — never break the chat on a persistence failure. Surface
        // the FIRST failure per route (autosaveFailureLogged) so a persistent
        // EACCES/ENOSPC isn't silently swallowed every turn while the user
        // assumes the conversation is resumable from `afk i --resume`.
        if (!this.autosaveFailureLogged.has(key)) {
          this.autosaveFailureLogged.add(key);
          console.error(palette.error(`[session-manager] autosave failed for chat ${route.chatId} — conversation may not be resumable: ${err instanceof Error ? err.message : String(err)}`),
          );
        }
      }
    }
  }

  /**
   * Hydrate in-memory stats from the persisted sidecar for a chat whose
   * sessionId survived a bot restart in sessionData but whose sessionStats
   * entry was lost (sessionStats is in-memory-only and starts empty on restart).
   * Delegates to the extracted `hydrateStatsFromStore` helper
   * (session-manager.hydrate-stats.ts).
   */
  private _hydrateStatsFromStore(route: TelegramRoute): void {
    hydrateStatsFromStore(this.sessionStats, this.sessionData, route);
  }

  /**
   * Get the current human-readable name for a chat's session, if one exists.
   *
   * Reads from the accumulating per-chat stats — returns the name set via
   * `/name` or auto-derived from the first user message by `recordTurn`, or
   * undefined when no name has been established yet (e.g. before the first
   * turn and before any explicit `/name`).
   *
   * After a bot restart, hydrates stats from the persisted sidecar (via
   * _hydrateStatsFromStore) so an already-named conversation reports its name
   * correctly instead of returning undefined. Does NOT route through
   * _getOrCreateStats — that would fabricate an empty stats entry for a
   * genuinely new chat that has never had a session.
   */
  getSessionName(target: RouteTarget): string | undefined {
    const route = toRoute(target);
    this._hydrateStatsFromStore(route);
    return getRouteSessionName(this.sessionStats, route);
  }

  /**
   * Return the SDK session id for the chat's current session, or undefined
   * when no model turn has completed yet. Used by Telegram feedback commands
   * (/good, /bad) to key the outcome record.
   */
  getSessionId(target: RouteTarget): string | undefined {
    const route = toRoute(target);
    this._hydrateStatsFromStore(route);
    return getRouteSessionId(this.sessionStats, this.sessions, route);
  }

  /**
   * Set the human-readable name for a chat's session. Persists to the shared
   * store immediately when a sessionId exists, otherwise deferred to next turn.
   * @returns `{ persisted }` — true when written to disk now, false when deferred.
   */
  setSessionName(target: RouteTarget, slug: string): { persisted: boolean } {
    const route = toRoute(target);
    // Ensure stats exist before delegating (stats must exist for persistSessionName
    // to find them, but _getOrCreateStats also captures cwd/model/source which
    // the sibling helper does not re-derive).
    this._getOrCreateStats(route);
    return persistSessionName(this.sessionStats, this.sessionData, this.sessions, route, slug);
  }

  /**
   * Get (or lazily create) the accumulating stats for a chat. New stats are
   * tagged with the chat's current model, cwd, and Telegram origin so the
   * stored sidecar is identifiable as a chat session.
   *
   * After a bot restart, hydrates stats from the persisted sidecar first
   * (via _hydrateStatsFromStore) so setSessionName and recordTelegramTurn
   * see the full prior-conversation state instead of fresh empty stats.
   */
  private _getOrCreateStats(route: TelegramRoute): SessionStats {
    const key = routeKey(route);
    // Repair post-restart: if sessionData has a sessionId but sessionStats is
    // empty, hydrate from the persisted sidecar before the get-or-create.
    this._hydrateStatsFromStore(route);

    let stats = this.sessionStats.get(key);
    if (!stats) {
      stats = createSessionStats(this.getModel(route));
      stats.source = 'telegram';
      // Provenance stays the chatId (topics in one chat share it); the route's
      // isolation lives in the routeKey the maps + sidecar filename key on.
      stats.telegramChatId = route.chatId;
      const cwd = this.getCwd(route);
      if (cwd) stats.cwd = cwd;
      this.sessionStats.set(key, stats);
    }
    return stats;
  }

  /**
   * Drop the accumulating stats and stale sessionId for a route. Called when
   * the underlying AgentSession is torn down (/clear, model switch, /cd) so
   * the rebuilt session captures a fresh sessionId and auto-name rather than
   * appending to the previous conversation's sidecar.
   */
  private _resetStats(key: string): void {
    // Clear elicitation route before deleting stats (sessionId must still be accessible).
    clearElicitationRouteForKey(key, this.sessionStats, this.sessionData);
    this.sessionStats.delete(key);
    // Fresh conversation → allow the autosave-failure notice to fire again.
    this.autosaveFailureLogged.delete(key);
    // Drop any staged /switch resume so a teardown always starts fresh.
    this.pendingResume.delete(key);
    const data = this.sessionData.get(key); if (data) delete data.sessionId;
  }

  /** Live accumulating stats for a route (shared slash-command context). */
  getStats(target: RouteTarget): SessionStats { return this._getOrCreateStats(toRoute(target)); }

  /** Record a live model change so restarts/rebuilds keep it (no session teardown). */
  noteModel(target: RouteTarget, model: AgentModelInput): void {
    const data = this.sessionData.get(routeKey(toRoute(target)));
    if (data) data.model = model;
  }

  /**
   * Contract: chat-level lifecycle around the shared reset-in-place /clear
   * (session-control clearConversation). Call before the reset (it reads the
   * old sessionId) and {@link finishConversationReset} after it. The
   * bookkeeping lives in session-manager.reset.ts.
   */
  beginConversationReset(target: RouteTarget): void {
    beginConversationResetImpl(routeKey(toRoute(target)), {
      sessionStats: this.sessionStats,
      sessionData: this.sessionData,
      pendingResume: this.pendingResume,
      autosaveFailureLogged: this.autosaveFailureLogged,
      registry: this.options.registry ?? sessionRegistry,
    });
  }

  /** Re-point persisted identity at the reset session's (possibly not yet minted) id. */
  finishConversationReset(target: RouteTarget): void {
    finishConversationResetImpl(toRoute(target), {
      sessionData: this.sessionData,
      sessions: this.sessions,
      ensureRegistryHandle: (r, d) => this._ensureRegistryHandle(r, d),
    });
  }

  /**
   * Reset a route's session (clear history).
   *
   * @param target - Route (chat + optional topic) or a bare chatId (General topic)
   */
  async resetSession(target: RouteTarget): Promise<void> {
    await resetSessionImpl(routeKey(toRoute(target)), {
      registry: this.options.registry ?? sessionRegistry,
      sessions: this.sessions,
      sessionData: this.sessionData,
      resetStats: (key) => this._resetStats(key),
    });
  }

  /**
   * Switch model for a route's session.
   *
   * @param target - Route (chat + optional topic) or a bare chatId (General topic)
   * @param model - New model to use
   */
  async switchModel(target: RouteTarget, model: AgentModelInput): Promise<void> {
    const route = toRoute(target);
    const key = routeKey(route);
    // Archive the stale registry handle before teardown (same rationale as resetSession).
    try { archiveRegistryHandle(this.options.registry ?? sessionRegistry, key); } catch { /* best-effort */ }
    // Close old session
    const oldSession = this.sessions.get(key);
    if (oldSession) {
      await oldSession.close();
      this.sessions.delete(key);
    }
    // Model switch rebuilds the session with a new sessionId → fresh sidecar.
    this._resetStats(key);

    // Update session data
    let data = this.sessionData.get(key);
    if (!data) {
      data = this._newData(route);
      data.model = model;
      this.sessionData.set(key, data);
    } else {
      data.model = model;
      data.lastActivity = new Date().toISOString();
    }

    // Pre-register with the updated model (best-effort, non-fatal).
    try { this._ensureRegistryHandle(route, data); } catch { /* non-fatal */ }
    // New session will be created on next message
  }

  /**
   * Get current model for a route.
   *
   * @param target - Route (chat + optional topic) or a bare chatId (General topic)
   * @returns Current model
   */
  getModel(target: RouteTarget): AgentModelInput {
    const route = toRoute(target);
    const data = this.sessionData.get(routeKey(route)) ?? demandLoadSidecar(this.options.dataDir, this.sessionData, route);
    return data?.model || this.options.defaultModel;
  }

  /**
   * Set the working directory for a chat session.
   *
   * Closes any existing session for this chat so the next message creates
   * a fresh session in the new cwd. The persisted `data.cwd` survives
   * bot restart. Mirrors the `switchModel` close-and-recreate pattern.
   *
   * Callers are responsible for validating that `cwd` exists and is a
   * directory before calling — this method does not stat the filesystem.
   *
   * @param target - Route (chat + optional topic) or a bare chatId (General topic)
   * @param cwd - Absolute path to the new working directory
   */
  async setCwd(target: RouteTarget, cwd: string): Promise<void> {
    const route = toRoute(target);
    const key = routeKey(route);
    // Close old session — next getSession() call rebuilds it with the
    // new cwd threaded through to the AgentSession + SubagentManager.
    const oldSession = this.sessions.get(key);
    if (oldSession) {
      await oldSession.close();
      this.sessions.delete(key);
    }
    // cwd change rebuilds the session with a new sessionId → fresh sidecar.
    this._resetStats(key);

    let data = this.sessionData.get(key);
    if (!data) {
      data = this._newData(route);
      data.cwd = cwd;
      this.sessionData.set(key, data);
    } else {
      data.cwd = cwd;
      data.lastActivity = new Date().toISOString();
    }
  }

  /**
   * Get the effective working directory for a route: per-session override
   * (set via `/cd`) if present, otherwise the bot-global fallback.
   *
   * Returns undefined when neither is set — callers that need a real
   * path should fall back to `process.cwd()`.
   *
   * @param target - Route (chat + optional topic) or a bare chatId (General topic)
   * @returns Effective cwd, or undefined when no override is configured
   */
  getCwd(target: RouteTarget): string | undefined {
    const route = toRoute(target);
    const data = this.sessionData.get(routeKey(route)) ?? demandLoadSidecar(this.options.dataDir, this.sessionData, route);
    return data?.cwd ?? this.options.botCwd;
  }

  /**
   * List this chat's resumable conversations for the `/sessions` switcher,
   * newest-active first. Delegates to listChatSessionsImpl
   * (session-manager.switcher.ts) to stay within the 350-line file ceiling
   * while keeping the public surface unchanged.
   */
  listChatSessions(target: RouteTarget): ChatSessionInfo[] {
    return listChatSessionsImpl(target, this.sessionData);
  }

  /**
   * Switch the chat's active conversation to a previously-persisted session
   * (the `/switch` command). Delegates to switchToSessionImpl
   * (session-manager.switcher.ts) to stay within the 350-line file ceiling
   * while keeping the public surface unchanged.
   */
  async switchToSession(
    target: RouteTarget,
    targetSessionId: string,
  ): Promise<{ ok: true; name?: string } | { ok: false; reason: 'not-found' | 'already-active' }> {
    return switchToSessionImpl(target, targetSessionId, {
      sessions: this.sessions,
      pendingSessions: this.pendingSessions,
      sessionData: this.sessionData,
      sessionStats: this.sessionStats,
      autosaveFailureLogged: this.autosaveFailureLogged,
      pendingResume: this.pendingResume,
      newData: (route) => this._newData(route),
    });
  }

  /**
   * Start a fresh conversation for the chat (the `/new` command), preserving the
   * previous one as a resumable session. Delegates to resetSession.
   */
  async newSession(target: RouteTarget): Promise<void> {
    // resetSession -> _resetStats already clears pendingResume; explicit here too
    // so intent is local and obvious.
    this.pendingResume.delete(routeKey(toRoute(target)));
    await this.resetSession(target);
  }

  /**
   * Load session data from disk. Delegates to loadSessionsFromDisk
   * (session-manager.disk-io.ts) to stay within the 350-line file ceiling
   * while keeping the public surface unchanged.
   */
  async loadSessions(): Promise<void> {
    await loadSessionsFromDisk(this.options.dataDir, this.sessionData, (route, data) => {
      this._ensureRegistryHandle(route, data);
    });
  }

  /**
   * Save session data to disk, one file per route (General -> `<chatId>.json`).
   * Delegates to saveSessionsToDisk (session-manager.disk-io.ts).
   */
  async saveSessions(): Promise<void> {
    await saveSessionsToDisk(this.options.dataDir, this.sessionData);
  }

  /**
   * Two-phase eviction that bounds both the live-session map and the
   * sessionData map during long bot uptime (#1687).
   *
   * Phase 1 (idle-session eviction): closes IAgentSession objects after
   * `idleSessionMs` (default 4h) of no activity, freeing per-session memory.
   * sessionData is NOT evicted here — it stays so model/cwd survive the close
   * and are reloaded on demand from disk (P2-2) rather than reverting to defaults.
   * Sessions in any non-idle state are never evicted.
   *
   * Phase 2 (sessionData eviction): removes sessionData entries that have been
   * idle longer than `maxAgeMs` (default 24h) and have no live session object.
   * Clears elicitation-route registry mappings for each evicted key.
   *
   * Called hourly from the periodic timer (fire-and-forget) and synchronously
   * from `closeAll` at shutdown.
   *
   * Invariant: Phase 1 uses `min(maxAgeMs, idleSessionMs)` as its threshold so
   * that a test-only call like `_evictStaleSessionData(0)` triggers both phases
   * immediately without requiring a custom `idleSessionMs` at construction time.
   * In production `maxAgeMs` defaults to 24h and `idleSessionMs` defaults to 4h,
   * so Phase 1 always uses the shorter 4h window.
   */
  private async _evictStaleSessionData(maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
    // Phase 1 (P2-1, #1687): close idle sessions. Use the smaller of maxAgeMs
    // and idleSessionMs so a single-argument call with 0 triggers immediate
    // eviction in both phases (test-only path); production callers see the
    // natural min(24h, 4h) = 4h idle threshold.
    const p1Threshold = Math.min(maxAgeMs, this.options.idleSessionMs);
    await evictIdleSessions(this.sessions, this.sessionData, p1Threshold);
    // Phase 2: evict sessionData entries that are no longer live.
    evictStaleSessionData(this.sessions, this.sessionData, this.sessionStats, maxAgeMs);
  }

  /**
   * Close all sessions and clean up
   */
  async closeAll(): Promise<void> {
    if (this._evictionTimer !== undefined) clearInterval(this._evictionTimer); await this._evictStaleSessionData();
    await this.saveSessions();
    // Clear elicitation route entries for ALL known routes — both live sessions
    // and routes that had turns recorded (sessionStats) but no live session
    // object (e.g. sessions that ran to natural completion without a /clear).
    // The union of sessions + sessionStats + sessionData covers every path by
    // which a sessionId could have been registered (#1662).
    const allKeys = new Set([
      ...this.sessions.keys(),
      ...this.sessionStats.keys(),
      ...this.sessionData.keys(),
    ]);
    for (const key of allKeys) clearElicitationRouteForKey(key, this.sessionStats, this.sessionData);
    await Promise.all([...this.sessions.values()].map(s => s.close().catch(e => console.error(palette.error(`Error closing session: ${e instanceof Error ? e.message : String(e)}`)))));
    // Only close the store this manager created; caller-owned stores have their
    // own teardown path (e.g. entry.ts closes sharedMemoryStore itself). (#5819)
    if (this._ownsMemoryStore) this.options.memoryStore?.close();
    this.sessions.clear();
  }

  /** Get total number of active sessions */
  getSessionCount(): number { return this.sessions.size; }

  /** Get total number of tracked chats */
  getChatCount(): number { return this.sessionData.size; }

  /**
   * Return the most recently active topic thread id for a given chat, or
   * `undefined` when the chat has no topic sessions (non-topic chat, or all
   * sessions belong to General).
   *
   * The lookup scans `sessionData` (in-memory, populated from disk on start)
   * for all entries that share `chatId` and carry a `threadId`, then picks
   * the entry with the most-recent `lastActivity` timestamp.
   *
   * Backward-compatible: returns `undefined` for any chat that has never used
   * Telegram topics, leaving the downstream `sendOptions` call equivalent to
   * the pre-fix General-only behaviour.
   *
   * @param chatId - Telegram chat id to look up
   * @returns The most recently active topic thread id for this chat, or `undefined`
   */
  getActiveThreadId(chatId: number): number | undefined {
    let best: SessionData | undefined;
    for (const data of this.sessionData.values()) {
      if (data.chatId !== chatId || data.threadId === undefined) continue;
      if (best === undefined || data.lastActivity > best.lastActivity) {
        best = data;
      }
    }
    return best?.threadId;
  }

  /**
   * Count sessions that are mid-turn (not idle and not closed).
   *
   * Used by the version-drift watchdog to defer the upgrade-exit while a
   * conversation is in flight. A session in 'processing' / 'streaming' /
   * 'compacting' is actively producing output (or rewriting history); exiting
   * the process under it kills the turn, its queued messages, and any
   * sub-agent dispatch — none of which the relaunched binary can resume.
   *
   * Fail-safe: any non-idle, non-closed state counts as busy, so a future
   * SessionState variant defaults to "defer the exit" rather than "kill it".
   */
  getBusySessionCount(): number {
    let busy = 0;
    for (const session of this.sessions.values()) {
      if (session.state !== 'idle' && session.state !== 'closed') busy++;
    }
    return busy;
  }

}
