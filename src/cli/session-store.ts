/**
 * Session save/load — JSON sidecar files at ~/.afk/state/sessions/<id>.json.
 *
 * Each sidecar stores a session's `sessionId`, optional human `name`, model,
 * start time, turn history, and totals. Files are ALWAYS keyed by the SDK
 * `sessionId` (falling back to a timestamp id when none is known yet); the
 * `name` is metadata INSIDE the file, never the filename, so renaming a
 * session never forks a duplicate sidecar.
 *
 * Resume is client-side replay, not server-side restoration — there is no SDK
 * or server session store. The message journal
 * (`sessions/<id>/journal.jsonl`, see docs/message-journal.md) is the resume
 * source: when it exists, resume-session.ts → resumeConfigFor hands the
 * provider its full-fidelity messages as `resumeMessages` (tool_use /
 * tool_result content included). Sidecar `turns[]` are text + metadata for
 * /history, listings, and the text-replay fallback. Old sidecars written
 * before the journal may still carry `userContentBlocks` /
 * `assistantContentBlocks`; those replay via `resumeHistory` only when no
 * journal exists for the session.
 */

import { existsSync, readdirSync, statSync, realpathSync } from 'fs';
import { writeJsonFile, readJsonFile } from '../utils/json-file.js';
import { join, basename, resolve, sep, isAbsolute } from 'path';
import { randomUUID } from 'node:crypto';
import { ensureSessionsMigrated, getSessionsDir } from '../paths.js';
import type { SessionStats, TurnRecord } from './slash/types.js';
import type { AgentModelInput } from '../agent/types.js';
import type { TraceActor } from '../agent/session/session-identity.js';
import { errorMessage } from '../utils/errors.js';
import {
  asHandleId,
  type SessionBinding,
  type SessionHandle,
  type SessionSurface,
} from '../agent/session/session-registry.js';

export interface StoredSession {
  sessionId?: string;
  /** Human-readable session name (kebab-case). Optional — absent on legacy
   * sidecars saved before naming existed; those resolve by id/sessionId. */
  name?: string;
  /** True when `name` came from `/name` (shown verbatim), absent when auto-derived. */
  nameExplicit?: boolean;
  /** Verbatim `/name` text for display; `name` remains the slug resume key. */
  displayName?: string;
  /** Origin surface ('cli' | 'telegram' | 'daemon' | 'web'). Absent on legacy sidecars → 'cli'. */
  source?: 'cli' | 'telegram' | 'daemon' | 'web';
  /** Telegram chat id when source === 'telegram' (reverse lookup). */
  telegramChatId?: number;
  model: AgentModelInput;
  startedAt: number;
  savedAt: number;
  /** Wall-clock time the session ended (Ctrl+C, SIGTERM, /exit, or natural
   *  turn-limit). Written on every close-time save — absent on legacy sidecars
   *  saved before this field was introduced. Consumers that need a session
   *  duration can fall back to `savedAt - startedAt`. */
  endedAt?: number;
  /** Why the session ended. Written alongside `endedAt` on every close-time
   *  save. Absent on legacy sidecars. Values:
   *  - 'sigint'         — user pressed Ctrl+C twice at the idle prompt
   *  - 'sigterm'        — process received SIGTERM (e.g. kill, OS shutdown)
   *  - 'sighup'         — controlling terminal closed (e.g. SSH disconnect)
   *  - 'exit-command'   — user typed /exit or /quit
   *  - 'eof'            — stdin received EOF (pipe closed, non-interactive end)
   *  - 'task-complete'  — daemon scheduled task finished its single turn
   */
  exitReason?: 'sigint' | 'sigterm' | 'sighup' | 'exit-command' | 'eof' | 'task-complete';
  totalTurns: number;
  totalCostUsd: number;
  /** Count of turns where cost data was unavailable. Optional for backward compat with legacy sidecars. */
  unpricedTurns?: number;
  totalTokens: number;
  totalDurationMs: number;
  turns: TurnRecord[];
  /** Provenance: the sessionId this session was forked from (set by /fork). */
  forkedFrom?: string;
  /** Wall-clock time the fork was created (set by /fork). */
  forkedAt?: number;
  /** Execution role ('main' | 'subagent'). Sidecars are top-level-only, so
   *  'main' when set; absent on legacy/un-threaded saves. */
  actor?: TraceActor;
  /** Effective working directory when the session was started. Used by /resume
   * to filter the list to sessions from the current directory. Absent on
   * legacy sidecars — those surface only in the global fallback view. */
  cwd?: string;
  /** Shared git repo root (dirname of git-common-dir). Same for main checkout
   * and all linked worktrees; lets /resume include worktree sessions. */
  repoRoot?: string;
  /** Session-registry handle id. Absent on pre-registry sidecars → the
   *  sidecar's on-disk id is used as the stable handle id (see storedToHandle). */
  handleId?: string;
  /** Session-registry bindings (surface → opaque routing key). Absent on
   *  pre-registry sidecars; a legacy `telegramChatId` migrates to one telegram
   *  binding so existing Telegram conversations resolve unchanged. */
  bindings?: SessionBinding[];
  /** Whether the model sees subscription usage info. Absent on legacy sidecars
   *  → runtime default (true). Persisted so the resume path can hydrate the
   *  toggle without relying solely on the config bootstrap. */
  usageAwareness?: boolean;
}

export interface SessionListEntry {
  path: string;
  id: string;   // derived from the filename
  sessionId?: string;
  name?: string;
  source?: 'cli' | 'telegram' | 'daemon' | 'web';
  actor?: TraceActor;
  /** Telegram chat id for telegram-sourced sidecars — lets a surface filter a chat's sessions (the /sessions switcher). */
  telegramChatId?: number;
  model: AgentModelInput;
  startedAt: number;
  savedAt: number;
  totalTurns: number;
  totalCostUsd: number;
  cwd?: string;
  repoRoot?: string;
}

export interface FoundSession {
  path: string;
  id: string;
  data: StoredSession;
}

function sessionsDir(): string {
  ensureSessionsMigrated();
  return getSessionsDir();
}

/** Extension used for all session sidecar files. Exported so callers can
 * strip it without hard-coding the literal string. */
export const SESSION_SIDECAR_EXT = '.json';

function pathForId(id: string): string {
  return join(sessionsDir(), `${id}${SESSION_SIDECAR_EXT}`);
}

/**
 * Resolves a caller-supplied id-or-path and asserts it is contained within
 * sessionsDir(). Returns the resolved absolute path, or throws if the path
 * escapes the sessions directory. Guards against traversal attacks such as
 * --resume ../../../etc/passwd or --resume /etc/passwd.
 *
 * Invariant: When `raw` already exists, both `raw` and `sessionsDir()` are
 * resolved through `realpathSync` so a symlink inside the sessions dir
 * pointing to e.g. /etc/sensitive is rejected. Both sides must live in the
 * same canonical-path space — on macOS `/tmp` is itself a symlink to
 * `/private/tmp`, so mixing lexical and canonical paths false-positives.
 *
 * For non-existing destinations (write paths, missing reads) both sides
 * use lexical resolve. Lexical resolve still blocks `..` traversal and
 * absolute-path escapes; it cannot resolve symlinks that don't exist yet,
 * which is acceptable — an attacker can't pre-plant a link at a
 * not-yet-created path the writer will create.
 */
function safeResolvePath(
  idOrPath: string,
  { write = false }: { write?: boolean } = {},
): string {
  // On Windows paths use backslashes, not forward-slashes, so checking only
  // for '/' misses absolute Windows paths (e.g. 'C:\Users\...\session.json')
  // and causes pathForId() to wrap them — appending '.json' a second time and
  // producing a path that never exists. isAbsolute() handles both POSIX and
  // Windows path forms correctly.
  const raw = (idOrPath.includes('/') || idOrPath.includes('\\') || isAbsolute(idOrPath))
    ? idOrPath
    : pathForId(idOrPath);
  let resolved: string;
  let dir: string;
  if (!write && existsSync(raw)) {
    resolved = realpathSync(raw);
    dir = realpathSync(sessionsDir());
  } else {
    resolved = resolve(raw);
    dir = resolve(sessionsDir());
  }
  if (!resolved.startsWith(dir + sep) && resolved !== dir) {
    throw new Error(`Session path escapes sessions directory: ${idOrPath}`);
  }
  return resolved;
}

/**
 * Write the current session stats to disk. Uses the SDK sessionId when
 * present; otherwise falls back to a timestamped ID. Returns the path written.
 *
 * @param opts.closeTime - When true, writes `endedAt` = Date.now() so the
 *   sidecar records when the session ended (Ctrl+C, SIGTERM, /exit, or natural
 *   turn-limit). Omit for mid-session autosaves (/name, per-turn) where the
 *   session has not yet closed.
 * @param opts.exitReason - The reason the session ended. Written only when
 *   `closeTime` is true. See {@link StoredSession.exitReason} for values.
 */
export function saveSession(
  stats: SessionStats,
  overrideId?: string,
  opts?: { closeTime?: boolean; exitReason?: StoredSession['exitReason'] },
): string {
  // writeJsonFile (used below) creates parent dirs via atomicWriteFile mkdirp.
  const now = Date.now();
  const id = overrideId ?? stats.sessionId ?? `session-${now}`;
  const payload: StoredSession = {
    sessionId: stats.sessionId,
    // Invariant: written directly after `sessionId`, ahead of every
    // variable-length field (name, cwd, repoRoot, …). The REPL startup recall
    // decides sealed-ness from the first 1024 bytes of the sidecar
    // (interactive/startup-recall.ts). Placing `endedAt` here guarantees it
    // is always inside that head window regardless of path lengths.
    ...(opts?.closeTime ? { endedAt: now } : {}),
    ...(opts?.closeTime && opts.exitReason ? { exitReason: opts.exitReason } : {}),
    ...(stats.name ? { name: stats.name } : {}),
    // Invariant: written right after `name` (before `turns`) so the web
    // session list's head-only sidecar read sees it (session-name-head.ts).
    ...(stats.name && stats.nameExplicit ? { nameExplicit: true } : {}),
    // Same head-read invariant as nameExplicit: before `turns`.
    ...(stats.name && stats.nameExplicit && stats.displayName ? { displayName: stats.displayName } : {}),
    ...(stats.source ? { source: stats.source } : {}),
    ...(stats.actor ? { actor: stats.actor } : {}),
    ...(stats.telegramChatId !== undefined ? { telegramChatId: stats.telegramChatId } : {}),
    ...(stats.cwd ? { cwd: stats.cwd } : {}),
    ...(stats.repoRoot ? { repoRoot: stats.repoRoot } : {}),
    model: stats.model,
    startedAt: stats.sessionStartTime,
    savedAt: now,
    totalTurns: stats.totalTurns,
    totalCostUsd: stats.totalCostUsd,
    unpricedTurns: stats.unpricedTurns,
    totalTokens: stats.totalTokens,
    totalDurationMs: stats.totalDurationMs,
    turns: stats.turns,
    ...(stats.usageAwareness !== undefined ? { usageAwareness: stats.usageAwareness } : {}),
  };
  // Validate write destination — pathForId(id) calls path.join() which does
  // NOT block traversal; `id = '../../evil'` would otherwise escape the
  // sessions dir. safeResolvePath rejects on prefix mismatch.
  const path = safeResolvePath(id, { write: true });
  // Atomic write: writeJsonFile uses tmp+rename (mkdirp by default).
  writeJsonFile(path, payload);
  return path;
}

/** Fork the current in-memory session into a new, independent sidecar (for /fork). */
export function forkStoredSession(
  stats: SessionStats,
  opts: { newId?: string } = {},
): { id: string; path: string } {
  // writeJsonFile (used below) creates parent dirs via atomicWriteFile mkdirp.
  const newId = opts.newId ?? randomUUID();

  // Invariant: the fork MUST receive a fresh sessionId — never the parent's.
  // On graceful exit the REPL persists the live session via saveSession(stats),
  // keyed by stats.sessionId (interactive.ts cleanup). If the fork reused the
  // parent's sessionId, the still-running parent and the forked child would
  // both flush to the same <sessionId>.json on exit — a last-writer-wins race
  // that silently destroys one of the two conversations. A fresh UUID used as
  // BOTH the filename id and the stored sessionId mirrors how every normal
  // sidecar looks (filename == sessionId) and guarantees the two sessions can
  // never collide on disk. Fidelity note: the fork carries exactly what
  // `--resume` carries — resumeHistoryToMessages replays user/assistant text
  // turns only. In-flight execution context (live subagents, background shell
  // jobs, tool-call structure) belongs to no sidecar and is therefore not
  // forked; this is the same contract every `--resume` already honours.
  const payload: StoredSession = {
    sessionId: newId,
    model: stats.model,
    startedAt: stats.sessionStartTime,
    savedAt: Date.now(),
    totalTurns: stats.totalTurns,
    totalCostUsd: stats.totalCostUsd,
    totalTokens: stats.totalTokens,
    totalDurationMs: stats.totalDurationMs,
    turns: [...stats.turns],
    // Preserve the session's cwd and repoRoot so a forked sidecar records
    // where it was running (e.g. an `afk --worktree` session). Mirrors saveSession.
    ...(stats.cwd ? { cwd: stats.cwd } : {}),
    ...(stats.repoRoot ? { repoRoot: stats.repoRoot } : {}),
    ...(stats.sessionId ? { forkedFrom: stats.sessionId } : {}),
    forkedAt: Date.now(),
  };
  const path = safeResolvePath(newId, { write: true });
  // Atomic write: writeJsonFile uses tmp+rename (mkdirp by default).
  writeJsonFile(path, payload);
  return { id: newId, path };
}

/** Load a single saved session by id or absolute path. */
export function loadSession(idOrPath: string): StoredSession | undefined {
  let path: string;
  try {
    path = safeResolvePath(idOrPath);
  } catch (err) {
    // Path escaped the session store (traversal probe) — leave an audit trail
    // instead of silently returning undefined.
    console.warn(`loadSession: rejected unsafe session id ${JSON.stringify(idOrPath)}: ${errorMessage(err)}`);
    return undefined;
  }
  // readJsonFile (strict): ENOENT returns undefined via onMissing; parse errors
  // re-throw so we can warn the caller about corruption rather than silently
  // returning undefined. This preserves the original warn-on-parse-error
  // behavior — treating ENOENT and SyntaxError as equivalent would lose the
  // diagnostic signal that a sidecar is corrupt rather than merely absent.
  try {
    return readJsonFile<StoredSession>(path, { onMissing: undefined });
  } catch (err) {
    console.warn(`loadSession: failed to read/parse ${path}: ${errorMessage(err)}`);
    return undefined;
  }
}

/** Find a saved session by sidecar id, absolute path, SDK session id, or human name. */
export function findSession(idOrName: string): FoundSession | undefined {
  let directPath: string;
  try {
    directPath = safeResolvePath(idOrName);
  } catch {
    return undefined;
  }
  const direct = loadSession(directPath);
  if (direct) {
    return {
      path: directPath,
      id: basename(directPath, '.json'),
      data: direct,
    };
  }

  const entries = listSessions();
  // Exact match on sidecar id, SDK session id, or human name (newest first,
  // since listSessions is sorted by savedAt descending).
  for (const entry of entries) {
    if (entry.id !== idOrName && entry.sessionId !== idOrName && entry.name !== idOrName) continue;
    const data = loadSession(entry.path);
    if (!data) continue;
    return {
      path: entry.path,
      id: entry.id,
      data,
    };
  }

  // Convenience fallback: a unique NAME prefix (so `--resume fix-tele`
  // resolves `fix-telegram-resume`). Two guards prevent silently resuming the
  // wrong session: (1) the input must be at least MIN_PREFIX_MATCH_LEN chars,
  // so a 1–2 char input like `--resume a` can never prefix-match an arbitrary
  // session; (2) the prefix must be unambiguous (match exactly one name).
  const MIN_PREFIX_MATCH_LEN = 3;
  if (idOrName.length >= MIN_PREFIX_MATCH_LEN) {
    const prefixMatches = entries.filter(
      (e) => e.name !== undefined && e.name.startsWith(idOrName),
    );
    if (prefixMatches.length === 1) {
      const only = prefixMatches[0];
      if (only) {
        const data = loadSession(only.path);
        if (data) return { path: only.path, id: only.id, data };
      }
    }
  }
  return undefined;
}

/** List saved sessions, newest first. */
export function listSessions(): SessionListEntry[] {
  const dir = sessionsDir();
  if (!existsSync(dir)) return [];
  const entries: SessionListEntry[] = [];
  for (const fname of readdirSync(dir)) {
    if (!fname.endsWith('.json')) continue;
    const full = join(dir, fname);
    try {
      const stat = statSync(full);
      if (!stat.isFile()) continue;
      const loaded = loadSession(full);
      if (!loaded) continue;
      // Skip files that aren't AFK session saves — /resume expects these
      // fields to exist on every persisted session entry.
      if (typeof loaded.savedAt !== 'number' || typeof loaded.model !== 'string') continue;
      entries.push({
        path: full,
        id: basename(fname, '.json'),
        sessionId: loaded.sessionId,
        name: loaded.name,
        source: loaded.source,
        actor: loaded.actor,
        telegramChatId: loaded.telegramChatId,
        model: loaded.model,
        startedAt: loaded.startedAt,
        savedAt: loaded.savedAt,
        totalTurns: loaded.totalTurns,
        totalCostUsd: loaded.totalCostUsd,
        cwd: loaded.cwd,
        repoRoot: loaded.repoRoot,
      });
    } catch {
      // skip corrupted files
    }
  }
  entries.sort((a, b) => b.savedAt - a.savedAt);
  return entries;
}

/** Find the SDK sessionId for a given short id or human name. Used by the --resume flag. */
export function sdkSessionIdFor(idOrName: string): string | undefined {
  const byId = loadSession(idOrName);
  if (byId?.sessionId) return byId.sessionId;
  // Scan all saved sessions for a matching SDK sessionId, sidecar id, or name.
  for (const entry of listSessions()) {
    if (entry.sessionId === idOrName) return entry.sessionId;
    if (entry.id === idOrName) return entry.sessionId;
    if (entry.name === idOrName) return entry.sessionId;
  }
  return undefined;
}

// ---- session-registry bridge -------------------------------------------------
// Pure mappings between the persisted StoredSession sidecar and a registry
// SessionHandle. These are the seam the session-registry loads/persists through;
// no I/O and no production call site yet (wired when a surface routes through
// the registry). See .afk/plans/session-registry-architecture.md step 2.

/**
 * The registry bindings for a stored session, applying the legacy migration.
 *
 * Precedence: an explicit `bindings[]` wins; else a legacy `telegramChatId`
 * becomes a single telegram binding keyed by the chat id (so existing Telegram
 * conversations resolve unchanged); else no routing binding (the session is
 * still reachable by id / sdkSessionId until something re-binds it on resume).
 */
export function bindingsForStored(stored: StoredSession): SessionBinding[] {
  if (stored.bindings && stored.bindings.length > 0) {
    return stored.bindings.map((b) => ({ ...b }));
  }
  if (stored.telegramChatId !== undefined) {
    return [
      {
        surface: 'telegram',
        key: String(stored.telegramChatId),
        boundAt: stored.startedAt,
        lastActiveAt: stored.savedAt,
      },
    ];
  }
  return [];
}

/**
 * Map a persisted StoredSession to a registry SessionHandle.
 *
 * `sidecarId` is the sidecar's stable on-disk id (filename minus `.json`); it
 * becomes the handle id when the sidecar predates the registry (no `handleId`),
 * keeping the handle id stable across reloads. `source` defaults to `'cli'` for
 * legacy sidecars (matching StoredSession's documented default).
 */
export function storedToHandle(stored: StoredSession, sidecarId: string): SessionHandle {
  const surface: SessionSurface = stored.source ?? 'cli';
  const handle: SessionHandle = {
    id: asHandleId(stored.handleId ?? sidecarId),
    surface,
    model: stored.model,
    createdAt: stored.startedAt,
    lastActiveAt: stored.savedAt,
    status: 'active',
    bindings: bindingsForStored(stored),
  };
  if (stored.sessionId !== undefined) handle.sdkSessionId = stored.sessionId;
  if (stored.name !== undefined) handle.name = stored.name;
  if (stored.cwd !== undefined) handle.cwd = stored.cwd;
  return handle;
}

/**
 * The registry-owned fields to merge onto a StoredSession when persisting a
 * handle. (The SDK session id continues to persist as `StoredSession.sessionId`
 * via saveSession — it is not duplicated here.)
 */
export function storedFieldsFromHandle(
  handle: SessionHandle,
): Pick<StoredSession, 'handleId' | 'bindings'> {
  return { handleId: handle.id, bindings: handle.bindings.map((b) => ({ ...b })) };
}
