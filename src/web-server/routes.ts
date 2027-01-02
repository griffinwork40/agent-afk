/**
 * Request routing for the `afk web` surface.
 *
 * Contract: every handler here receives an already-authenticated request —
 * `server.ts` enforces the bearer token and Origin check before dispatching.
 * Handlers must still enforce the OWNERSHIP boundary themselves, because that
 * is a per-session property rather than a per-request one.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { isSafeLedgerSessionId } from '../paths.js';
import { jsonDateReplacer } from '../cli/json-date-replacer.js';
import { HttpError } from './http-error.js';
import { listWebSessions } from './session-source.js';
import type { CommandEntry } from '../cli/input/slash-match.js';
import { SECURITY_HEADERS } from './static-assets.js';
import type { WebElicitationBridge } from './elicitation-web.js';
import type { CreateSessionRequest, OwnedSessionInfo } from './session-owner.js';
import { errorMessage } from '../utils/errors.js';
import { isRecord } from '../utils/type-guards.js';

export { SECURITY_HEADERS };

export interface RouteContext {
  /** Session ids created inside THIS process — the only ones we can drive. */
  owned: Set<string>;
  bridge: WebElicitationBridge;
  /** Per-server ephemeral interactive choice broker. */
  choiceBroker?: import('./choice-broker.js').ChoiceBroker;
  /** Submit a prompt to an owned session. */
  submitPrompt: (sessionId: string, text: string) => void;
  /** Submit a pre-built skill-invocation message (ContentBlockParam[]). */
  submitSkillMessage?: (sessionId: string, message: ContentBlockParam[]) => void;
  /** Session cwd for preflight context. */
  getSessionCwd?: (sessionId: string) => string | undefined;
  /** Provider-issued session id for preflight artifact dirs. */
  getProviderSessionId?: (sessionId: string) => string | undefined;
  /**
   * Whether an owned session already has a turn in flight — the backpressure
   * predicate `handlePrompt` gates on. Always present: `server.ts` defaults it
   * to "never busy" when neither an explicit option nor an owner supplies one,
   * so attach-only mode (no owner at all) is unaffected.
   */
  isBusy: (sessionId: string) => boolean;
  /** Whether an owned session's newest turn ended in an error (session list). */
  lastTurnFailed?: (sessionId: string) => boolean;
  /**
   * Reserve a pending-turn slot before an async slash dispatch begins, so a
   * concurrent prompt cannot pass the `isBusy` gate while the dispatch is in
   * flight. `releaseTurn` must be called when no real turn is ultimately
   * queued (passthrough / repl-only / unknown). When a skill turn IS queued,
   * `submitSkillMessage` increments the count itself; the caller releases the
   * reservation so the net count stays 1.
   *
   * Both are optional — absent in attach-only mode where ownership already
   * 409s every prompt before `isBusy` is consulted.
   */
  reserveTurn?: (sessionId: string) => void;
  releaseTurn?: (sessionId: string) => void;
  /**
   * Look up a live AgentSession by id. Absent in attach-only mode.
   * Used by the command route to build a SessionRef without unsafe casts.
   */
  getSession?: (id: string) => import('../agent/session/agent-session.js').AgentSession | undefined;
  /** Owner accounting/fast-mode adapter; route owns reservation exactly once. */
  executeSessionControl?: (
    id: string,
    command: import('../cli/slash/types.js').SlashCommand,
    context: import('../cli/slash/types.js').SlashContext,
    args: string,
  ) => Promise<import('./session-owner.control.js').SessionControlResult>;

  /**
   * Start a new session in this process. Absent when the server was started
   * without an owner, in which case the surface is attach-only.
   */
  createSession?: (request: CreateSessionRequest) => Promise<OwnedSessionInfo>;
  /** Resume a stored session as a new owned session; null when none matches. */
  resumeSession?: (pastSessionId: string) => Promise<import('./session-owner.lifecycle.js').ResumeByIdResult>;
  /** Soft-interrupt an in-flight turn on an owned session. */
  interrupt?: (sessionId: string) => Promise<void>;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, jsonDateReplacer);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    // This API is token-authenticated and loopback-bound; never let a browser
    // or intermediary cache a transcript to disk.
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/**
 * Invariant: an id that fails `isSafeLedgerSessionId` must be REJECTED, not
 * passed through. Every ledger reader treats an unsafe id as "no such session"
 * and silently yields nothing, so a traversal-shaped or malformed id opened a
 * 200 event-stream that never emitted a frame — indistinguishable, from the
 * browser's side, from a live session that happens to be quiet.
 */
export function requireValidSessionId(res: ServerResponse, id: string): boolean {
  if (isSafeLedgerSessionId(id)) return true;
  sendJson(res, 400, {
    error: 'bad_session_id',
    message: 'session id must be 1-128 chars of [A-Za-z0-9_-]',
  });
  return false;
}

/**
 * Invariant: a session this process does not own cannot be driven from here.
 * Its elicitation handler lives in another OS process (the elicitation router
 * is a single-slot, process-wide singleton), so a prompt or approval addressed
 * to it would silently never resolve. Reject loudly with 409 instead.
 */
function requireOwned(ctx: RouteContext, res: ServerResponse, id: string): boolean {
  if (ctx.owned.has(id)) return true;
  sendJson(res, 409, {
    error: 'session_not_owned',
    message:
      `session ${id} is attached read-only (it runs in another process). ` +
      `Prompts and approvals can only be sent to sessions started by this server.`,
  });
  return false;
}

/**
 * Contract: owned sessions are enriched from the owner's authoritative record.
 * `model` always; `cwd` only when the ledger has not supplied one yet (a fresh
 * session writes no ledger meta until its first turn, so the welcome screen
 * would otherwise have no folder to show).
 */
export async function handleListSessions(
  ctx: RouteContext,
  res: ServerResponse,
  ownedModels: ReadonlyMap<string, string> = new Map(),
  ownedCwds: ReadonlyMap<string, string> = new Map(),
  attachEnabled = true,
): Promise<void> {
  const sessions = (await listWebSessions(ctx.owned)).map((session) => ({
    ...session,
    // No attach manager on this server: a running REPL is view-only here.
    ...(!attachEnabled && session.mode === 'attached' ? { mode: 'readonly' as const } : {}),
    ...(ownedModels.has(session.id) ? { model: ownedModels.get(session.id) } : {}),
    ...(session.cwd === undefined && ownedCwds.has(session.id) ? { cwd: ownedCwds.get(session.id) } : {}),
    ...(ctx.owned.has(session.id) ? { busy: ctx.isBusy(session.id), lastTurnFailed: ctx.lastTurnFailed?.(session.id) ?? false } : {}),
  }));
  sendJson(res, 200, { sessions });
}

/**
 * Memoized command universe. `null` until the first `/api/commands` request
 * populates it; an empty array is a legitimate memoized value (see below), so
 * absence is tracked with `null` rather than `length === 0`.
 */
let commandUniverse: CommandEntry[] | null = null;
let commandUniverseInitialization: Promise<CommandEntry[]> | null = null;

type CommandUniverseLoader = () => Promise<CommandEntry[]>;

const defaultCommandUniverseLoader: CommandUniverseLoader = async () => {
  const [{ ensureSlashRegistry }, { buildSlashUniverse }] = await Promise.all([
    import('./slash-registry.js'),
    import('../cli/input/trigger.js'),
  ]);
  // Use shared memo — avoids double-calling registerAll() which resets the registry.
  await ensureSlashRegistry();
  return buildSlashUniverse();
};

let commandUniverseLoader: CommandUniverseLoader = defaultCommandUniverseLoader;

/** Test seam: drop the memo so a case can re-observe registration. */
export function resetCommandUniverseCache(): void {
  commandUniverse = null;
  commandUniverseInitialization = null;
  commandUniverseLoader = defaultCommandUniverseLoader;
}

/** Test seam for deterministic initialization failure/concurrency coverage. */
export function setCommandUniverseLoaderForTests(loader: CommandUniverseLoader): void {
  commandUniverseLoader = loader;
  commandUniverse = null;
  commandUniverseInitialization = null;
}

/**
 * Serve the slash-command universe the browser's autocomplete ranks against.
 *
 * Invariant: `registerAll()` mutates a PROCESS-GLOBAL registry — two module
 * scope Maps in cli/slash/registry.ts — and calls `resetRegistry()` first,
 * wiping whatever is already there. Calling it here is safe only because the
 * `afk web` process never populates that registry itself: the sole other call
 * site is the REPL bootstrap, which runs in its own process. Should the web
 * server ever be launched INSIDE a REPL process, this call would wipe the
 * REPL's live registry mid-session, and this must become a per-surface
 * registry instance instead.
 *
 * Invariant: registration is lazy (first request, not bootstrap) and memoized
 * because it walks the user- and project-scope skill directories off disk.
 * Keeping it off the startup path means a slow or unreadable skills dir cannot
 * delay or abort `startWebServer`. Initialization failure returns a diagnostic
 * 503 without crashing the server, and the next request retries rather than
 * memoizing a transient failure as an empty universe.
 *
 * The payload is deliberately descriptive only: name, summary, hint. Skill
 * commands (those with `acceptsAttachments`) are now dispatched via
 * `classifySlashInput` in `slash-dispatch.ts` — see `handlePrompt`. Native
 * REPL-only commands still cannot execute on this surface.
 *
 * Invariant: the slash layer is reached through a DYNAMIC import, and that is
 * structural rather than stylistic. `cli/slash/index.js` transitively pulls in
 * every registered command — and through them the memory store and the
 * provider runtime, which touch disk when constructed. A static import here
 * puts all of that in the import graph of anything that loads `routes.ts`,
 * which includes `cli/index.ts` via the `web` command: `afk --version` would
 * build a MemoryStore. Loading it inside the handler keeps that cost on the
 * one request that needs it.
 */
export async function handleCommands(res: ServerResponse): Promise<void> {
  if (commandUniverse === null) {
    // Share one registration pass across concurrent first requests. The promise
    // is cleared after failure so the next request retries instead of caching a
    // transient disk/import error as an empty command universe forever.
    commandUniverseInitialization ??= commandUniverseLoader()
      .then((commands) => {
        commandUniverse = commands;
        return commands;
      })
      .finally(() => {
        commandUniverseInitialization = null;
      });

    try {
      await commandUniverseInitialization;
    } catch (error) {
      const message = errorMessage(error);
      console.error(`[web] failed to initialize slash-command universe: ${message}`);
      sendJson(res, 503, {
        error: 'command_universe_unavailable',
        message: 'Slash-command autocomplete is temporarily unavailable. Retry the request.',
      });
      return;
    }
  }
  // Enrich each command with kind/web/gateReason for the dashboard (A4).
  // Re-lookup via registry to get the full SlashCommand (which carries
  // acceptsAttachments) — CommandEntry is a lighter projection that omits it.
  const [{ isGated, gateReason }, { lookup }] = await Promise.all([
    import('./command-gate.js'),
    import('../cli/slash/registry.js'),
  ]);
  const enriched = (commandUniverse ?? []).map((cmd) => {
    const full = lookup(cmd.name); // SlashCommand | undefined (registry is initialized by now)
    const gated = isGated(cmd.name);
    return {
      ...cmd,
      kind: full?.acceptsAttachments ? 'skill' : 'native',
      web: gated ? 'gated' : 'ok',
      ...(gated ? { gateReason: gateReason(cmd.name) } : {}),
    };
  });
  sendJson(res, 200, { commands: enriched });
}

/**
 * Invariant: backpressure is checked AFTER ownership, never before. An
 * unowned session always 409s as `session_not_owned` regardless of busy
 * state — that error names the actual reason (no driver reaches it at all),
 * where a busy check first would misreport a foreign session as "busy".
 */
export async function handlePrompt(
  ctx: RouteContext,
  res: ServerResponse,
  sessionId: string,
  body: unknown,
): Promise<void> {
  if (!requireValidSessionId(res, sessionId)) return;
  if (!requireOwned(ctx, res, sessionId)) return;
  if (ctx.isBusy(sessionId)) {
    sendJson(res, 409, {
      error: 'session_busy',
      message: `session ${sessionId} already has a turn in flight. Wait for it to finish, or interrupt it, before sending another prompt.`,
    });
    return;
  }
  const text = readStringField(body, 'text');
  if (text === undefined) {
    sendJson(res, 400, { error: 'bad_request', message: 'body must be { text: string }' });
    return;
  }

  // Slash-command dispatch: intercept skill invocations before they reach
  // the model as raw text. Native REPL-only commands are rejected; skill
  // commands are built into the structured multi-block payload the model
  // recognises as a skill dispatch.
  //
  // Fix 2: Always run classify for any `/`-prefixed text regardless of
  // whether ctx.submitSkillMessage is defined. This ensures REPL-only and
  // unknown commands get proper 422 responses even in attach-only mode
  // (where submitSkillMessage is absent). Only 'passthrough' falls through.
  //
  // Fix 4: Reserve a pending-turn slot BEFORE the async dispatch so a
  // concurrent prompt cannot pass the isBusy gate during preflight. The
  // reservation is released inside dispatchSlashForWeb for non-skill paths.
  if (text.trimStart().startsWith('/')) {
    ctx.reserveTurn?.(sessionId);
    let slashHandled: boolean;
    try {
      slashHandled = await dispatchSlashForWeb(ctx, res, sessionId, text);
    } catch (err) {
      // Release the reservation on any unexpected throw so the session's
      // pending counter doesn't get permanently stuck at > 0.
      ctx.releaseTurn?.(sessionId);
      throw err;
    }
    if (slashHandled) return; // handled — response already sent
  }

  ctx.submitPrompt(sessionId, text);
  sendJson(res, 202, { ok: true });
}

export function handleApprove(
  ctx: RouteContext,
  res: ServerResponse,
  sessionId: string,
  body: unknown,
): void {
  if (!requireValidSessionId(res, sessionId)) return;
  if (!requireOwned(ctx, res, sessionId)) return;
  approveByRequestId(ctx, res, body);
}

/**
 * `POST /api/approve` — answer a pending elicitation by request id alone.
 *
 * Contract: session-agnostic in the REQUEST (no sessionId required in the body),
 * but ownership-checked when the elicitation record carries one. The router
 * supplies sessionId as an optional extra; when present, the handler verifies
 * the owning session is in `ctx.owned` before resolving — so a bearer-authed
 * local process cannot resolve elicitations by guessing request ids. When the
 * record has no sessionId (legacy or edge case), the bearer + Origin check in
 * `dispatch` is the sole gate.
 *
 * History: originally fully session-agnostic with no ownership check. The
 * per-session route resolved by requestId regardless — the session id in the
 * URL constrained nothing, and requiring it broke the real case (a user
 * viewing a read-only session could never answer a prompt). The ownership
 * guard was added in PR #4334 review (S-1) without re-introducing a
 * session id requirement in the request body.
 */
export function handleApproveByRequestId(
  ctx: RouteContext,
  res: ServerResponse,
  body: unknown,
): void {
  approveByRequestId(ctx, res, body);
}

function approveByRequestId(ctx: RouteContext, res: ServerResponse, body: unknown): void {
  const requestId = readStringField(body, 'requestId');
  if (requestId === undefined) {
    sendJson(res, 400, { error: 'bad_request', message: 'body must include requestId' });
    return;
  }
  // Invariant: the requestId must resolve to a session this process owns.
  // Without this check any bearer-authed local process could resolve
  // elicitations by guessing request ids.
  const ownerSession = ctx.bridge.sessionFor(requestId);
  if (ownerSession !== undefined && !ctx.owned.has(ownerSession)) {
    sendJson(res, 409, {
      error: 'session_not_owned',
      message:
        `elicitation ${requestId} belongs to session ${ownerSession} which is not owned by this server.`,
    });
    return;
  }
  const response = isRecord(body) ? body['response'] : undefined;
  const resolved = ctx.bridge.resolve(requestId, response);
  if (!resolved) {
    sendJson(res, 404, {
      error: 'unknown_request',
      message: `no pending elicitation with id ${requestId}`,
    });
    return;
  }
  sendJson(res, 200, { ok: true });
}

/**
 * Attempt slash-command dispatch for the web surface. Returns `true` when the
 * input was handled (response already sent); `false` when it should fall
 * through to the plain-text `submitPrompt` path.
 *
 * Fix 4: The caller reserves a pending-turn slot before invoking this
 * function. For every non-skill exit (passthrough, repl-only, unknown),
 * we release that reservation because no real turn will be queued. For the
 * skill exit, submitSkillMessage increments pending itself, so we also
 * release the reservation — net count stays 1.
 *
 * Fix 2: For the skill case when submitSkillMessage is absent (attach-only
 * mode), we return 501 skill_dispatch_unavailable. REPL-only and unknown
 * always return 422 regardless of submitSkillMessage presence.
 */
async function dispatchSlashForWeb(
  ctx: RouteContext,
  res: ServerResponse,
  sessionId: string,
  text: string,
): Promise<boolean> {
  // Dynamic import -- same lazy-load rationale as handleCommands.
  const { classifySlashInput } = await import('./slash-dispatch.js');

  const cwd = ctx.getSessionCwd?.(sessionId) ?? process.cwd();
  const providerSessionId = ctx.getProviderSessionId?.(sessionId);
  const result = await classifySlashInput(text, cwd, providerSessionId);

  switch (result.kind) {
    case 'passthrough':
      // No turn queued — release the reservation and fall through.
      ctx.releaseTurn?.(sessionId);
      return false;

    case 'skill':
      if (!ctx.submitSkillMessage) {
        // Attach-only mode: skill dispatch requires an owned session.
        ctx.releaseTurn?.(sessionId);
        sendJson(res, 501, {
          error: 'skill_dispatch_unavailable',
          message: 'Skill dispatch requires an owned session. Start a session first.',
        });
        return true;
      }
      ctx.submitSkillMessage(sessionId, result.message);
      // submitSkillMessage already incremented pending; release the
      // reservation so the net count stays 1.
      ctx.releaseTurn?.(sessionId);
      sendJson(res, 202, { ok: true });
      return true;

    case 'repl-only':
      // No turn queued — release the reservation.
      ctx.releaseTurn?.(sessionId);
      sendJson(res, 422, {
        error: 'repl_only_command',
        message: `${result.command} is a terminal-only command and cannot run in the web UI.`,
      });
      return true;

    case 'unknown':
      // No turn queued — release the reservation.
      ctx.releaseTurn?.(sessionId);
      sendJson(res, 422, {
        error: 'unknown_command',
        message: result.suggestion
          ? `Unknown command: ${result.command} (did you mean ${result.suggestion}?)`
          : `Unknown command: ${result.command}`,
      });
      return true;

    case 'native':
      // Native command — must be routed to /api/sessions/:id/commands, not
      // forwarded to the model as raw text. Release the reservation and
      // return a 422 that tells the client which endpoint to use instead.
      ctx.releaseTurn?.(sessionId);
      sendJson(res, 422, {
        error: 'native_command',
        message: `"${text.slice(0, 64)}" is a native command — use POST /api/sessions/${sessionId}/commands instead`,
      });
      return true;
  }
}

export function header(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function readStringField(body: unknown, field: string): string | undefined {
  if (!isRecord(body)) return undefined;
  const value = body[field];
  return typeof value === 'string' ? value : undefined;
}

/**
 * `POST /api/sessions` — start a session this process can drive.
 *
 * Contract: 501 when the server was started without an owner. That is the
 * attach-only configuration, and it is a capability gap rather than a client
 * error — reporting 400 or 404 would suggest the request was malformed.
 */
export async function handleCreateSession(
  ctx: RouteContext,
  res: ServerResponse,
  body: unknown,
  userId?: string,
): Promise<void> {
  if (!ctx.createSession) {
    sendJson(res, 501, {
      error: 'sessions_not_supported',
      message:
        'this server is attach-only and cannot start sessions. ' +
        'Run `afk web` (which wires a session owner) rather than embedding startWebServer without one.',
    });
    return;
  }

  const request: CreateSessionRequest = {};
  const cwd = readStringField(body, 'cwd');
  const model = readStringField(body, 'model');
  if (cwd !== undefined) request.cwd = cwd;
  if (model !== undefined) request.model = model;
  if (userId !== undefined) request.userId = userId;

  try {
    const info = await ctx.createSession(request);
    sendJson(res, 201, { session: info });
  } catch (error) {
    if (error instanceof HttpError) { sendJson(res, error.status, error.envelope); return; }
    // Log the full error server-side; never reflect internal details to the client.
    console.error('[web] session start failed:', error);
    sendJson(res, 500, {
      error: 'session_start_failed',
      message: 'Failed to start session. Check the server log for details.',
    });
  }
}

/**
 * `POST /api/sessions/:id/interrupt` — soft-stop an in-flight turn.
 *
 * Contract: interrupt is idempotent from the browser's point of view. Stopping
 * an idle session is a no-op that still reports 200, because the alternative is
 * a race — a turn can finish between the browser rendering Stop and the click
 * arriving, and surfacing that as an error would be noise, not information.
 */
export async function handleInterrupt(
  ctx: RouteContext,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  if (!requireValidSessionId(res, sessionId)) return;
  if (!requireOwned(ctx, res, sessionId)) return;
  if (!ctx.interrupt) {
    sendJson(res, 501, { error: 'interrupt_not_supported', message: 'no interrupt handler wired' });
    return;
  }
  try {
    ctx.choiceBroker?.cancelSession(sessionId);
    await ctx.interrupt(sessionId);
    sendJson(res, 200, { ok: true });
  } catch (error) {
    console.error('[web] interrupt failed:', error);
    sendJson(res, 500, {
      error: 'interrupt_failed',
      message: 'Failed to interrupt session. Check the server log for details.',
    });
  }
}
