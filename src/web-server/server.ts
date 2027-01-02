/**
 * `afk web` — local-first HTTP + SSE server for browsing live agent sessions.
 *
 * Invariant: the security posture here is deliberately STRICTER than
 * `src/agent/daemon.ts`. The daemon serves an unauthenticated JSON control
 * plane and documents that as accepted risk. This surface can submit prompts
 * and approve tool use, so it authenticates every /api/* call with a bearer
 * token, validates Origin on mutating requests, and refuses to bind a
 * non-loopback interface without an explicitly supplied token.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { checkBind, mintToken, originAllowed } from './auth.js';
import { UserStore, defaultUserStorePath } from './user-store.js';
import { isJwtAuthEnabled } from './auth-jwt.js';
import { env } from '../config/env.js';
import { dispatchAuthRoutes } from './server.auth-routes.js';
import { serveStatic, type StaticAuth } from './static-assets.js';
import { HandoffNonces } from './handoff.js';
import { WebElicitationBridge } from './elicitation-web.js';
import type { CreateSessionRequest, SessionOwner } from './session-owner.js';
import {
  handleApprove,
  handleApproveByRequestId,
  handleCommands,
  handleCreateSession,
  handleInterrupt,
  handleListSessions,
  handlePrompt,
  header,
  sendJson,
} from './routes.js';
import { handleStream } from './stream-route.js';
import { handleGetToolResult } from './routes.tool-results.js';
import { dispatchScheduleRoute } from './server.schedules.js';
import { handleListModels } from './routes.models.js';
import { handleSearchMemory, handleGetHotMemory } from './routes.memory.js';
import { handleListBgJobs, handleGetBgJob } from './routes.bg-jobs.js';
import { handleGetConfig } from './routes.config.js';
import { handleListHandoffs, handleAnswerHandoff } from './routes.handoffs.js';
import { handleCommand } from './routes.commands.js';
import { ChoiceBroker } from './choice-broker.js';
import { attachRefusal, wireLive, type ServerContext } from './server.live.js';
import { dispatchAttachedRoute } from './routes.attached.js';
import { handleAttachedApprove } from './routes.attached.approve.js';
import { handleChoiceAnswer } from './routes.choices.js';
import { handleResumeSession } from './routes.resume.js';
import { handleRewind } from './routes.rewind.js';
import { resumeStoredSessionById } from './session-owner.lifecycle.js';
import { wireWsTransport } from './ws-transport.js';
import { RateLimiter, FailedAuthLimiter } from './rate-limit.js';
import { authenticateWithBudget, type FailedAuthOptions } from './server.auth-failure.js';

import { readBody } from './server.body.js';
import { sendDispatchError } from './server.dispatch-error.js';

export const DEFAULT_WEB_PORT = 4141;
export const DEFAULT_WEB_HOST = '127.0.0.1';

export interface WebServerOptions extends FailedAuthOptions {
  port?: number;
  host?: string;
  /** Explicit token (flag/env). When absent one is minted. */
  token?: string;
  /**
   * Whether `token` was EXPLICITLY supplied by the operator (`--token`/env)
   * rather than merely present. Load-bearing: `checkBind` refuses a
   * non-loopback bind without it. Absent means "infer from the token", which
   * preserves the behaviour of every caller that predates this field.
   */
  tokenExplicit?: boolean;
  /** Session ids this process owns. Shared by reference with the caller. */
  owned?: Set<string>;
  submitPrompt?: (sessionId: string, text: string) => void;
  /**
   * Backpressure predicate: true while a session already has a turn in
   * flight. `handlePrompt` 409s on it rather than chaining another turn.
   * Same precedence as `submitPrompt` — an explicit option wins over `owner`;
   * with neither, `handlePrompt` sees "never busy" so attach-only mode (no
   * owner at all) is unaffected.
   */
  isBusy?: (sessionId: string) => boolean;
  /**
   * Supplies the drivable-session capability. When present it provides `owned`,
   * `submitPrompt`, session creation, and interrupt in one object.
   *
   * Contract: the explicit `owned`/`submitPrompt` options still win when both
   * are given, so tests can inject fakes without constructing a real owner.
   * When NO owner is supplied the surface is attach-only — every session is
   * read-only and `POST /api/sessions` reports 501 rather than pretending.
   */
  owner?: SessionOwner;
  /**
   * Attach to the host user's running terminal REPLs (see server.live.ts).
   * Default false. Only `afk web` passes true; refused (startup error) on a
   * non-loopback bind or when JWT auth is on.
   */
  attach?: boolean;
}
// Failed-auth limiter tuning (test-only). Defined in server.auth-failure.ts.
export type { FailedAuthOptions };

export interface WebServerHandle {
  port: number;
  host: string;
  token: string;
  /** Human-readable URL carrying `?token=`. Safe to print; NEVER pass to exec. */
  url: string;
  /**
   * URL for the auto-open path, carrying a single-use `?k=` handoff nonce.
   *
   * Invariant: this is the only URL that may be handed to `open`/`xdg-open`.
   * Process arguments are world-readable, so opening `url` would publish the
   * bearer token to every local user for the life of the browser process.
   */
  openUrl: string;
  bridge: WebElicitationBridge;
  /** Server-scoped choice broker, exposed for in-process integrations and tests. */
  choiceBroker: ChoiceBroker;
  stop: () => Promise<void>;
}

export async function startWebServer(options: WebServerOptions = {}): Promise<WebServerHandle> {
  const host = options.host ?? DEFAULT_WEB_HOST;
  const hasToken = typeof options.token === 'string' && options.token.length > 0;
  // Invariant: `tokenExplicit: true` with no token is a contradiction, not a
  // combination to infer through. It would clear checkBind's non-loopback
  // guard while `token` below still auto-mints a credential nobody chose —
  // exactly the LAN-exposure-under-an-unseen-token footgun checkBind exists to
  // block (see its contract comment in auth.ts). Fail fast instead of letting
  // the two fields silently disagree.
  if (options.tokenExplicit === true && !hasToken) {
    throw new Error(
      'startWebServer: tokenExplicit is true but no token was supplied — ' +
        'an explicit token requires a non-empty options.token.',
    );
  }
  // Contract: `tokenExplicit` is the operator's real intent as computed by
  // `resolveWebToken`; the presence check is the legacy fallback for callers
  // that do not pass it. Inferring explicitness from a non-empty token is what
  // made the documented "explicit token" invariant true only by coincidence.
  const tokenExplicit = options.tokenExplicit ?? hasToken;
  const bind = checkBind(host, tokenExplicit);
  if (!bind.ok) throw new Error(bind.reason ?? 'refusing to bind');

  // Invariant: keyed on token PRESENCE, never on `tokenExplicit`. They are no
  // longer the same predicate — `tokenExplicit: true` with no token is now
  // expressible, and reading the token off that flag would yield `undefined`.
  const token = hasToken ? (options.token as string) : mintToken();
  const jwtSecret = isJwtAuthEnabled() ? env.AFK_JWT_SECRET : undefined;
  const attachRefused = attachRefusal(options.attach, host, jwtSecret !== undefined);
  if (attachRefused !== undefined) throw new Error(attachRefused);
  const userStore = jwtSecret !== undefined ? new UserStore(defaultUserStorePath()) : undefined;
  // Invariant: minted independently of `token` and never compared against it.
  // This is the ONLY value the reload cookie carries, so a sibling loopback
  // port that captures the cookie gains the static bundle and nothing more.
  const docKey = mintToken();
  const authLimiter = new RateLimiter();
  // Counts only FAILED bearer/JWT attempts across both /api/* (HTTP) and /ws
  // (WebSocket upgrade). Shared so an attacker cannot split across transports.
  const failedAuthLimiter = new FailedAuthLimiter(options.failedAuthWindow, options.failedAuthMax);
  const nonces = new HandoffNonces();
  const owned = options.owned ?? options.owner?.owned ?? new Set<string>();
  const bridge = new WebElicitationBridge((id) => options.owner?.chatIdOf?.(id) ?? id);
  bridge.install();
  const choiceBroker = new ChoiceBroker();
  options.owner?.setChoiceCancellation?.((id) => choiceBroker.cancelSession(id));
  const live = wireLive(options.owner, options.attach === true);

  /** Abort controllers for in-flight SSE streams, so shutdown can end them. */
  const streams = new Set<AbortController>();

  const ctx: ServerContext = {
    owned,
    bridge,
    choiceBroker,
    liveBroker: live.liveBroker,
    attach: live.attach,
    submitPrompt:
      options.submitPrompt ??
      (options.owner
        ? (id, text) => options.owner!.submitPrompt(id, text)
        : async () => {
            throw new Error('no prompt handler wired');
          }),
    // Contract: same "explicit option wins over owner" precedence as
    // submitPrompt above, but the no-owner fallback is "never busy" rather
    // than a throw — attach-only mode (no owner) 409s every prompt on
    // ownership already, so isBusy is never even consulted for it, and
    // defaulting to false keeps that path's existing behaviour unchanged.
    // `?? false` also covers a test-injected owner fake that omits `isBusy`
    // (the real SessionOwner always defines it) — treated as never-busy
    // rather than a thrown TypeError.
    isBusy:
      options.isBusy ??
      (options.owner ? (id: string) => options.owner!.isBusy?.(id) ?? false : () => false),
    lastTurnFailed: (id) => live.liveBroker.lastTurnFailed(id),
    ...(options.owner
      ? {
          createSession: (req: CreateSessionRequest) => options.owner!.create(req),
          resumeSession: (id: string) => resumeStoredSessionById(options.owner!, id),
          interrupt: (id: string) => options.owner!.interrupt(id),
          submitSkillMessage: (id: string, msg: ContentBlockParam[]) =>
            options.owner!.submitSkillMessage(id, msg),
          getSessionCwd: (id: string) => options.owner!.getSessionCwd(id),
          getProviderSessionId: (id: string) => options.owner!.getProviderSessionId(id),
          reserveTurn: (id: string) => options.owner!.reserveTurn(id),
          releaseTurn: (id: string) => options.owner!.releaseTurn(id),
          getSession: (id: string) => options.owner!.getSession(id),
          executeSessionControl: async (id, command, context, args) => {
            const done = await options.owner!.executeSessionControl(id, command, context, args);
            // /clear, and /rewind of the conversation (it prefills the prompt), remove the failed turn.
            const rewound = command.name === '/rewind' && typeof done.result === 'object' && 'kind' in done.result && done.result.kind === 'prefill';
            if (done.control?.kind === 'clear' || rewound) live.liveBroker.forgetFailure(id);
            return done;
          },
        }
      : {}),
  };

  const server = createServer((req, res) => {
    const auth: StaticAuth = { token, docKey, nonces };
    void dispatch(req, res, ctx, auth, host, actualPort(server), streams, options.owner, userStore, jwtSecret, authLimiter, failedAuthLimiter)
      .catch((err: unknown) => sendDispatchError(res, err));
  });

  // Contract: wire the WebSocket upgrade handler BEFORE listen() so it is
  // active from the first connection. The ACP handlers are transport-agnostic
  // (Readable/Writable); ws-transport adapts WebSocket frames to that contract.
  const stopWs = wireWsTransport({
    server,
    token,
    model: options.owner?.defaultModel ?? 'sonnet',
    jwtSecret,
    allowedCwd: process.cwd(),
    failedAuthLimiter,
  });

  const port = await listen(server, options.port ?? DEFAULT_WEB_PORT, host);
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  return {
    port,
    host,
    token,
    url: `http://${displayHost}:${port}/?token=${token}`,
    openUrl: `http://${displayHost}:${port}/?k=${nonces.mint()}`,
    bridge,
    choiceBroker,
    stop: async () => {
      authLimiter.stop();
      failedAuthLimiter.stop();
      bridge.uninstall();
      choiceBroker.cancelAll();
      options.owner?.setChoiceCancellation?.(undefined);
      const liveStopped = live.stop(); // MCP spare disconnect runs beside socket teardown
      // Invariant: abort live SSE streams BEFORE awaiting `server.close()`.
      // `close()` stops accepting new connections but waits for existing ones
      // to end, and an event-stream response never ends on its own — it tails
      // the ledger and heartbeats indefinitely. So with any browser attached,
      // the SIGINT/SIGTERM path's `stop().then(() => process.exit(0))` never
      // resolved, and the `stopping` guard swallowed every subsequent signal:
      // the process could only be killed with SIGKILL. Aborting each stream's
      // controller ends its response, which lets `close()` complete promptly.
      for (const controller of [...streams]) controller.abort();
      streams.clear();
      await stopWs();
      // Invariant: abort -> close() -> closeAllConnections(), in that order.
      // Aborting ends the event-stream RESPONSE, but this route sets
      // `connection: keep-alive`, so the SOCKET survives the response and
      // `server.close()` keeps waiting on it — shutdown still stalled for
      // seconds. `close()` must be called before reaping sockets so the server
      // stops accepting new ones first; `closeAllConnections()` then destroys
      // the lingering keep-alive sockets. Forcible destruction is correct here:
      // this runs only on an explicit stop/SIGINT.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await liveStopped;
    },
  };
}

/**
 * Bind, falling back to an ephemeral port when the requested one is taken.
 * A hard failure here would be a poor experience for a convenience surface —
 * but the fallback is reported through the returned port, never silently.
 */
function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      if (err.code === 'EADDRINUSE' && port !== 0) {
        server.removeListener('error', onError);
        server.listen(0, host, () => resolve(actualPort(server)));
        return;
      }
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve(actualPort(server));
    });
  });
}

function actualPort(server: Server): number {
  const addr = server.address();
  return typeof addr === 'object' && addr !== null ? addr.port : 0;
}

/**
 * GET /api/pending — list all elicitations awaiting a browser answer.
 *
 * Response mixes two id namespaces:
 *   - Web-owned elicitation ids  → `el_<N>`     (from ctx.bridge, WebElicitationBridge)
 *   - Terminal prompt relay ids  → `rp_<UUID>`  (from ctx.attach, AttachManager)
 *
 * POST /api/approve routes by id prefix: `rp_` ids go to handleAttachedApprove,
 * everything else to handleApproveByRequestId.  See routes.attached.approve.ts.
 */
function handlePending(ctx: ServerContext, res: ServerResponse): void {
  sendJson(res, 200, { pending: [...ctx.bridge.list(), ...(ctx.attach?.pendingPrompts() ?? [])] });
}

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
  auth: StaticAuth,
  host: string,
  port: number,
  streams: Set<AbortController>,
  owner?: SessionOwner,
  userStore?: UserStore,
  jwtSecret?: string,
  authLimiter?: RateLimiter,
  failedAuthLimiter?: FailedAuthLimiter,
): Promise<void> {
  const rawUrl = req.url ?? '/';
  const path = rawUrl.split('?')[0] ?? '/';
  const method = req.method ?? 'GET';

  // ---- unauthenticated health check (load balancer probes) -----------------
  // Intentionally public: load balancers and uptime probes need this without auth.
  // Returns only { status: 'ok' } — no server details leak (fix #14).
  if (path === '/health' && method === 'GET') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (!path.startsWith('/api/') && !path.startsWith('/auth/')) {
    await serveStatic(req, res, path, rawUrl, auth);
    return;
  }

  // ---- unauthenticated auth routes (must come before bearer check) --------
  // authLimiter is always supplied from startWebServer; the optional type is a
  // dispatch signature convenience — the limiter is non-null at every call site.
  if (authLimiter && await dispatchAuthRoutes(req, res, path, method, userStore, jwtSecret, auth, authLimiter)) return;

  // ---- auth: bearer or JWT required on every API route -------------------
  // Budget is checked before the credential is evaluated (no 429-vs-200 oracle).
  const authResult = authenticateWithBudget(req, res, auth.token, jwtSecret, failedAuthLimiter);
  if (!authResult) return;
  // Thread userId from JWT through to downstream handlers for audit (fix #6).
  // Stored on authResult.userId; available to route handlers that need it for
  // session metadata (e.g. handleCreateSession for new-session audit trail).
  const requestUserId = authResult.userId;

  // ---- CSRF: validate Origin on mutating requests ------------------------
  // A loopback bind does not prevent a page in the user's browser from POSTing
  // to localhost, so this check is load-bearing, not decorative.
  if (method !== 'GET' && !originAllowed(header(req, 'origin'), host, port)) {
    sendJson(res, 403, { error: 'bad_origin', message: 'Origin not allowed' });
    return;
  }

  if (path === '/api/sessions' && method === 'GET') {
    const ownedList = owner?.list?.() ?? [];
    await handleListSessions(ctx, res, new Map(ownedList.map((s) => [s.id, s.model])), new Map(ownedList.map((s) => [s.id, s.cwd])), ctx.attach !== undefined);
    return;
  }

  const streamMatch = /^\/api\/sessions\/([^/]+)\/stream$/.exec(path);
  if (streamMatch?.[1] && method === 'GET') {
    await handleStream(req, res, decodeURIComponent(streamMatch[1]), streams, ctx.choiceBroker, ctx.liveBroker, ctx.attach && { manager: ctx.attach, owned: ctx.owned });
    return;
  }

  const toolResultMatch = /^\/api\/sessions\/([^/]+)\/tool-results\/([^/]+)$/.exec(path);
  if (toolResultMatch?.[1] && toolResultMatch[2] && method === 'GET') {
    await handleGetToolResult(res, decodeURIComponent(toolResultMatch[1]), decodeURIComponent(toolResultMatch[2]));
    return;
  }

  // Attached REPL sessions (other processes; only when attach is on): forward send/interrupt/answers.
  if (await dispatchAttachedRoute(ctx.attach, ctx.owned, res, path, method, () => readBody(req))) return;

  const promptMatch = /^\/api\/sessions\/([^/]+)\/prompt$/.exec(path);
  if (promptMatch?.[1] && method === 'POST') {
    await handlePrompt(ctx, res, decodeURIComponent(promptMatch[1]), await readBody(req));
    return;
  }

  const resumeMatch = /^\/api\/sessions\/([^/]+)\/resume$/.exec(path);
  if (resumeMatch?.[1] && method === 'POST') {
    await handleResumeSession(ctx, res, decodeURIComponent(resumeMatch[1]));
    return;
  }

  const commandMatch = /^\/api\/sessions\/([^/]+)\/commands$/.exec(path);
  if (commandMatch?.[1] && method === 'POST') {
    await handleCommand(ctx, res, decodeURIComponent(commandMatch[1]), await readBody(req));
    return;
  }

  const choiceMatch = /^\/api\/sessions\/([^/]+)\/choices\/([^/]+)$/.exec(path);
  if (choiceMatch?.[1] && choiceMatch[2] && method === 'POST') {
    handleChoiceAnswer(ctx, res, decodeURIComponent(choiceMatch[1]), decodeURIComponent(choiceMatch[2]), await readBody(req));
    return;
  }

  if (path === '/api/sessions' && method === 'POST') {
    await handleCreateSession(ctx, res, await readBody(req), requestUserId);
    return;
  }

  const rewindMatch = /^\/api\/sessions\/([^/]+)\/rewind$/.exec(path);
  if (rewindMatch?.[1] && method === 'POST') { await handleRewind(ctx, res, decodeURIComponent(rewindMatch[1]), await readBody(req)); return; }

  const interruptMatch = /^\/api\/sessions\/([^/]+)\/interrupt$/.exec(path);
  if (interruptMatch?.[1] && method === 'POST') {
    await handleInterrupt(ctx, res, decodeURIComponent(interruptMatch[1]));
    return;
  }

  const approveMatch = /^\/api\/sessions\/([^/]+)\/approve$/.exec(path);
  if (approveMatch?.[1] && method === 'POST') {
    handleApprove(ctx, res, decodeURIComponent(approveMatch[1]), await readBody(req));
    return;
  }

  // Contract: session-agnostic approval. An elicitation record does not always
  // carry a sessionId, and the old route's ownership check constrained nothing
  // anyway — it resolved by requestId alone. The bridge only ever holds
  // elicitations raised by sessions THIS process owns, and the bearer + Origin
  // gates above already ran, so identity is established without the id.
  if (path === '/api/approve' && method === 'POST') {
    const body = await readBody(req);
    // Terminal prompt ids (`rp_…`) answer an attached REPL through its prompt relay.
    if (await handleAttachedApprove(ctx.attach, res, body)) return;
    handleApproveByRequestId(ctx, res, body);
    return;
  }

  if (path === '/api/pending' && method === 'GET') {
    handlePending(ctx, res);
    return;
  }

  if (path === '/api/commands' && method === 'GET') {
    await handleCommands(res);
    return;
  }

  // ---- schedule management + daemon status (server.schedules.ts) ------------
  if (await dispatchScheduleRoute(res, path, method, () => readBody(req))) return;

  if (path === '/api/models' && method === 'GET') {
    handleListModels(res, owner?.defaultModel, (id) => owner?.modelRefusal?.(id) === undefined);
    return;
  }

  // ---- background job routes ------------------------------------------------
  if (path === '/api/bg-jobs' && method === 'GET') {
    await handleListBgJobs(res);
    return;
  }
  const bgJobMatch = /^\/api\/bg-jobs\/([^/]+)$/.exec(path);
  if (bgJobMatch?.[1] && method === 'GET') {
    await handleGetBgJob(res, decodeURIComponent(bgJobMatch[1]));
    return;
  }

  // ---- memory routes -------------------------------------------------------
  if (path === '/api/memory/search' && method === 'GET') {
    const qs = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '';
    await handleSearchMemory(res, new URLSearchParams(qs));
    return;
  }
  if (path === '/api/memory/hot' && method === 'GET') {
    await handleGetHotMemory(res);
    return;
  }

  // ---- config route --------------------------------------------------------
  if (path === '/api/config' && method === 'GET') {
    // D3: pass the server's launch model so Settings shows what --model was
    // actually used, not the env/config default which may differ.
    handleGetConfig(res, port, host, owner?.defaultModel);
    return;
  }

  // ---- daemon handoff routes -----------------------------------------------
  if (path === '/api/handoffs' && method === 'GET') {
    await handleListHandoffs(res);
    return;
  }

  const handoffAnswerMatch = /^\/api\/handoffs\/([^/]+)\/answer$/.exec(path);
  if (handoffAnswerMatch?.[1] && method === 'POST') {
    await handleAnswerHandoff(
      req,
      res,
      decodeURIComponent(handoffAnswerMatch[1]),
      await readBody(req),
    );
    return;
  }

  sendJson(res, 404, { error: 'not_found', message: `no route for ${method} ${path}` });
}


