/**
 * Shared shape passed from the Telegram session factory into its two
 * provider-specific branch builders.
 *
 * Contract: everything here is resolved ONCE by `create-session.ts` before the
 * provider branch is chosen — model routing, prompt layering, cwd, the trace
 * writer, and the MCP manager. The branch builders consume it and must not
 * re-resolve any of it, so the two providers cannot drift apart on inputs the
 * way the pre-split inlined branches did.
 */

import type { AgentSession } from '../agent/session.js';
import type { AgentConfig } from '../agent/types.js';
import type { MemoryStore } from '../agent/memory/index.js';
import type { StateStore } from '../agent/state/state-store.js';
import type { WorkspaceStore } from '../agent/workspace/workspace-store.js';
import type { loadConfig } from '../cli/config.js';
import type { createTelegramTraceWriter } from './construct-session.js';
import type { loadTelegramMcpManager } from './mcp-session.js';

/** Bot-level resolved CLI config (the `loadConfig()` result). */
export type TelegramBotConfig = ReturnType<typeof loadConfig>;

/** Structurally exact writer/manager types, without importing their internals. */
export type TelegramTraceWriter = ReturnType<typeof createTelegramTraceWriter>;
export type TelegramMcpManager = Awaited<ReturnType<typeof loadTelegramMcpManager>>;

export interface TelegramSessionBuildContext {
  /** Per-chat session config handed in by `SessionManager`. */
  sessionConfig: AgentConfig;
  /** Bot-level config resolved once at startup. */
  config: TelegramBotConfig;
  /** Framework base + operator overlay, already layered (never substituted). */
  layeredBasePrompt: string | undefined;
  /** Bare operator overlay (no framework); reaches unnamed `agent` children (#3324). */
  operatorOverlay?: string;
  /** `sessionConfig.cwd ?? AFK_TELEGRAM_CWD`. */
  sessionCwd: string | undefined;
  /** Anthropic-only; undefined for OpenAI-routed sessions. */
  maxOutputTokens: number | undefined;
  /** Applies to BOTH providers via `resolveMaxToolIterations()`. */
  maxToolUseIterations: number | undefined;
  /** Session-wide USD budget ceiling from `AFK_MAX_BUDGET_USD`. `undefined` = uncapped. */
  maxBudgetUsd: number | undefined;
  traceWriter: TelegramTraceWriter;
  mcpManager: TelegramMcpManager;
  /** Bot-global store shared across every chat's hook bundle. */
  memoryStore: MemoryStore;
  /** Caller-owned bot-global durable state; never closed per chat. */
  stateStore?: StateStore;
  /** Factory-owned per-chat workspace. Undefined when AFK_WORKSPACE_DISABLED=1. */
  workspaceStore?: WorkspaceStore;
  /**
   * Stable credential/auth source id resolved at session-factory time
   * (before provider detection). Absent for pre-change sessions.
   * Anthropic: 'ANTHROPIC_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN' | 'claude-code-keychain' | 'claude-code-session-refresh'
   * OpenAI: 'chatgpt-oauth' | 'config' | 'env' | etc.
   */
  credentialSource?: string;
  /**
   * Telegram chat id for the originating session. Threaded from
   * `sessionConfig.telegramChatId` so the `TelegramBgResultNotifier` can
   * push background job notifications to the right chat in multi-chat setups.
   * Undefined when not set (falls back to bot-global notify targets).
   */
  chatId?: number;
  /**
   * Telegram topic thread id for the originating session. Threaded from
   * `sessionConfig.telegramThreadId` so the `TelegramBgResultNotifier` passes
   * `messageThreadId` to `pushIfConfigured` — ensuring background job
   * notifications land in the correct topic thread rather than General.
   * Undefined for General / topics-off sessions.
   */
  threadId?: number;
  /**
   * Per-session idle-wake callback. When defined, it is forwarded to
   * `wireTelegramExecutors` as `onInjectable` so a settled background subagent
   * automatically wakes this session instead of waiting for the next user
   * message. Already bound to the session's route by the factory.
   * Undefined when no wake hook is registered (e.g. in unit tests).
   */
  onInjectable?: () => void;
  /**
   * Per-turn file checkpoints for /rewind (#4271).
   * Defaults to `true` on the Telegram surface; set to `false` via
   * `fileCheckpoints: false` in `afk.config.json` to opt out.
   * Exposed here so `finalizeTelegramSession` can forward it into
   * `constructTelegramSession` without each branch builder duplicating the field.
   */
  enableFileCheckpointing: boolean;
  /**
   * Report the session the moment it is constructed.
   *
   * Invariant: the factory's catch block closes an already-constructed session
   * rather than merely disconnecting MCP. A branch builder can still throw
   * AFTER construction (grant seeding, path-approval wiring), so it must report
   * the session as soon as it exists — not on return — or that failure path
   * leaks a live session.
   */
  reportSession: (session: AgentSession) => void;
}
