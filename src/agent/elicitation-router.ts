/**
 * Module-scope router for MCP elicitation requests.
 *
 * The SDK's `Options.onElicitation` is a single callback per session. In
 * agent-afk, multiple surfaces might want to serve elicitations:
 *   - the interactive REPL (prompt the user on stdin);
 *   - the Telegram bridge (forward to a chat);
 *   - the iMessage bridge (likewise).
 *
 * Rather than thread a handler through every session-construction site,
 * we install one module-scope handler at surface startup. `buildQueryOptions`
 * threads a thin shim as `options.onElicitation`; the shim delegates to
 * whatever handler is currently installed. If no handler is installed,
 * the shim auto-declines (matching the SDK's documented default) so the
 * session keeps working even when nobody has opted into elicitation UX.
 *
 * Guarantees:
 *   - Handler rejection → `{ action: 'decline' }`. Never propagate errors
 *     into the SDK's request/response plumbing.
 *   - Abort → `{ action: 'decline' }`. `route()` races the handler against
 *     the turn's abort signal, so a pending question is always unblocked on
 *     teardown — even if the handler itself never observes its signal (e.g.
 *     the legacy readline fallback that blocks inside `rl.question`).
 *   - Pre-aborted signal → `{ action: 'decline' }`. If the session is
 *     already being torn down we don't prompt.
 *
 * Non-guarantee, by design: there is NO time-based deadline. A question to an
 * AFK operator may legitimately wait minutes or hours for an answer; the
 * router never auto-declines on a timer. The wait ends only when the handler
 * resolves/rejects or the turn is aborted. (A 5-minute timeout lived here
 * until it was removed — it auto-declined real operators who simply stepped
 * away, which is exactly the AFK case this tool exists to serve.)
 */

import type { ElicitationRequest, ElicitationResult } from './types/sdk-types.js';
import { operatorNotify } from './operator-notify.js';
import { setPresenceBlocked } from './awareness/presence.js';
import { emitBlocked } from './attach/blocked-signal.js';

export type ElicitationHandler = (
  request: ElicitationRequest,
  options: { signal: AbortSignal; sessionId?: string },
) => Promise<ElicitationResult>;

/**
 * Returned by `routeWithMeta()` alongside the normal result.
 *
 * `waitedForHuman` is `true` only when the router dispatched to a handler
 * that is expected to block until a human replies (the interactive REPL,
 * Telegram bridge, etc.). It is `false` when:
 *   - no handler was installed (auto-decline / park-and-notify path),
 *   - the signal was already aborted before or during queue wait,
 *   - the installed handler was registered with `asyncHandoff: true`
 *     (e.g. the daemon scheduler's cron elicitation handler, which writes
 *     a handoff record and returns `decline` without waiting for a reply).
 *
 * Callers should skip `turnTrace.addAwaitingUser()` when this is `false`.
 */
export interface ElicitationMeta {
  result: ElicitationResult;
  waitedForHuman: boolean;
}

const DECLINE: ElicitationResult = { action: 'decline' };

/**
 * Cap on the model-authored `message` echoed to Telegram. The prompt itself is
 * the minimal disclosure the operator needs to act, but a model could embed
 * sensitive text in it; truncating bounds inadvertent exposure. The richer
 * `request.context` field is deliberately never sent.
 */
const MAX_NOTIFY_MESSAGE_CHARS = 300;

function truncateForNotify(text: string): string {
  return text.length <= MAX_NOTIFY_MESSAGE_CHARS
    ? text
    : `${text.slice(0, MAX_NOTIFY_MESSAGE_CHARS)}…(truncated)`;
}

/**
 * Park-and-notify: when no elicitation handler is installed (daemon, scheduler,
 * subagent, one-shot — nobody is watching), a prompt would otherwise DECLINE
 * silently, the worst autonomy outcome: the run fails at an auth wall / captcha
 * / permission gate with zero signal to the operator. Instead we fire a
 * best-effort Telegram notification so the human can act asynchronously, then
 * the caller still DECLINEs so the run continues rather than blocking.
 *
 * Fully fire-and-forget and exception-proof: `pushIfConfigured` no-ops when
 * Telegram is unconfigured and swallows transport errors; this wrapper never
 * throws into the router's must-always-resolve path.
 */
function notifyUnattendedElicitation(request: ElicitationRequest): void {
  try {
    const label = request.title ?? request.serverName;
    const parts = [`🔔 AFK needs you — stuck on: ${label}`, truncateForNotify(request.message)];
    if (request.url !== undefined && request.url !== '') parts.push(request.url);
    void operatorNotify(parts.join('\n')).catch(() => undefined);
  } catch {
    // Never let a notification failure affect the DECLINE path.
  }
}

/**
 * Set/clear the presence-file blocked marker for the session that owns this
 * prompt, so an out-of-process observer can see "this agent is waiting on you".
 *
 * Fire-and-forget by construction: presence is best-effort telemetry and an
 * elicitation must never be delayed — let alone failed — by a file write.
 * `setPresenceBlocked` already swallows its own errors; the extra `.catch` and
 * try/catch here guarantee that even a synchronous throw cannot escape into the
 * router's must-always-resolve path.
 *
 * No-op without a session id. The id is optional because `route()` is
 * module-scope with several callers, and a process can host multiple concurrent
 * top-level sessions (the Telegram bot keeps one session per chat and runs turns
 * detached) — so there is no safe process-global "current session" to fall back
 * on. A caller that cannot supply an id simply gets no marker, never a marker
 * written onto some other session's file.
 */
function markBlocked(sessionId: string | undefined, blocked: boolean): void {
  if (sessionId === undefined || sessionId === '') return;
  try {
    emitBlocked(sessionId, blocked);
    void setPresenceBlocked(sessionId, blocked).catch(() => undefined);
  } catch {
    // Never let presence telemetry affect the elicitation path.
  }
}

class ElicitationRouter {
  private handler: ElicitationHandler | null = null;
  /**
   * Whether the globally-installed handler is an async handoff (does not wait
   * for a human reply). Set by `install({ asyncHandoff: true })`.
   */
  private handlerIsAsync = false;
  /**
   * Per-session handlers keyed by an opaque string supplied by the caller
   * (e.g. a per-attempt UUID). Looked up by `options.sessionKey` in `route()`
   * before falling back to the global `handler`. This eliminates the
   * single-slot race where two concurrent daemon tasks overwrite each other's
   * handler: each task installs into its own slot and uninstalls only that
   * slot, leaving sibling sessions unaffected (#3619).
   */
  private readonly sessionHandlers = new Map<string, ElicitationHandler>();
  /**
   * Per-session keys whose handler is an async handoff. Maintained in sync
   * with `sessionHandlers` via `installForSession` / `uninstallForSession`.
   */
  private readonly asyncSessionKeys = new Set<string>();
  /**
   * Tails of the serial queues. One shared queue by default, because a terminal
   * can show one prompt at a time. A surface installed with
   * `perSessionQueue: true` gets one queue per session id instead.
   *
   * Invariant: entries are dropped when their queue drains, so the map never
   * outgrows the sessions that are waiting right now.
   */
  private readonly queues = new Map<string, Promise<void>>();
  private perSessionQueue = false;
  private queueDepth = 0;

  /**
   * `perSessionQueue: true` is for a surface that can show prompts from several
   * sessions side by side (the web dashboard). Without it, one unanswered
   * question holds back every other session in the process. Prompts within one
   * session still run one at a time, and prompts without a session id share a
   * queue of their own.
   */
  install(handler: ElicitationHandler, opts?: { asyncHandoff?: boolean; perSessionQueue?: boolean }): void {
    this.handler = handler;
    this.handlerIsAsync = opts?.asyncHandoff ?? false;
    this.perSessionQueue = opts?.perSessionQueue ?? false;
  }

  uninstall(): void {
    this.handler = null;
    this.handlerIsAsync = false;
    this.perSessionQueue = false;
  }

  /**
   * Install a handler scoped to a single session attempt. The `key` must be
   * unique per concurrent task (e.g. a per-attempt UUID). A second
   * `installForSession` call with a different key does NOT overwrite the first,
   * so two concurrent daemon tasks each get their own handler slot.
   *
   * Pair every `installForSession` with exactly one `uninstallForSession` in a
   * `finally` block to avoid accumulating stale entries in the map.
   *
   * Pass `asyncHandoff: true` for handlers that do not wait for a human reply
   * (e.g. the daemon scheduler's cron elicitation handler). This causes
   * `routeWithMeta()` to return `waitedForHuman: false` so callers can skip
   * `turnTrace.addAwaitingUser()` for async handoff handlers.
   */
  installForSession(key: string, handler: ElicitationHandler, opts?: { asyncHandoff?: boolean }): void {
    this.sessionHandlers.set(key, handler);
    if (opts?.asyncHandoff) {
      this.asyncSessionKeys.add(key);
    }
  }

  /**
   * Remove the per-session handler registered under `key`. No-op when the key
   * is absent (idempotent, safe to call in a `finally` block even if install
   * was never reached).
   */
  uninstallForSession(key: string): void {
    this.sessionHandlers.delete(key);
    this.asyncSessionKeys.delete(key);
  }

  /**
   * Whether an elicitation handler is currently installed. Deterministic
   * probe used by the ask-question PreToolUse gate (`ask-question-gate.ts`):
   * handler presence is the ground truth for "an interactive operator surface
   * (REPL/Telegram) is attached to this process". Read at call time — a
   * handler installed later is observed by subsequent probes.
   *
   * When `sessionKey` is provided, returns true only when a handler is
   * installed for THAT specific session (or the global handler is present).
   * Without a `sessionKey`, any per-session handler causes this to return
   * true — which can produce a false positive when a concurrent session's
   * handler is installed but the calling session has none. Pass the session's
   * own key from the ask-question gate so the probe is accurate per-session.
   */
  hasHandler(sessionKey?: string): boolean {
    if (this.handler !== null) return true;
    if (sessionKey !== undefined) return this.sessionHandlers.has(sessionKey);
    return this.sessionHandlers.size > 0;
  }

  /** Number of requests currently waiting in (or executing from) the queues. */
  pendingCount(): number {
    return this.queueDepth;
  }

  /**
   * Route an elicitation request and return a metadata envelope indicating
   * whether a human was actually waited on.
   *
   * `waitedForHuman` is `false` when:
   *   - the signal was already aborted (fast-path decline),
   *   - no handler was installed (park-and-notify auto-decline),
   *   - the signal was aborted while waiting in the queue,
   *   - the selected handler was registered with `asyncHandoff: true`
   *     (e.g. the daemon cron handler that writes a handoff record and
   *     returns `decline` without blocking on a human reply).
   *
   * Callers that update `turnTrace.addAwaitingUser()` should use this method
   * and skip the update when `waitedForHuman` is `false`.
   */
  routeWithMeta(
    request: ElicitationRequest,
    options: { signal: AbortSignal; onActive?: () => void; sessionId?: string; sessionKey?: string },
  ): Promise<ElicitationMeta> {
    // Fast-path: already aborted before entering the queue
    if (options.signal.aborted) return Promise.resolve({ result: DECLINE, waitedForHuman: false });

    this.queueDepth += 1;
    let resolveMeta!: (meta: ElicitationMeta) => void;
    const metaPromise = new Promise<ElicitationMeta>((resolve) => {
      resolveMeta = resolve;
    });

    // Capture handler and async flag at enqueue time so a later install()
    // doesn't affect requests already in the queue. Per-session handler (keyed
    // by sessionKey) takes priority over the global handler so concurrent
    // daemon tasks each get their own handler rather than sharing the
    // last-installed global one.
    const sessionHandler =
      options.sessionKey !== undefined ? this.sessionHandlers.get(options.sessionKey) : undefined;
    const capturedHandler = sessionHandler ?? this.handler;
    // Async flag mirrors whichever slot the handler came from.
    const capturedIsAsync =
      sessionHandler !== undefined
        ? this.asyncSessionKeys.has(options.sessionKey!)
        : this.handlerIsAsync;

    // Chain onto the serial queue; each call waits for all prior calls on it.
    const lane = this.perSessionQueue ? options.sessionId ?? '' : '';
    const tail = (this.queues.get(lane) ?? Promise.resolve()).then(async () => {
      try {
        // Re-check abort after waiting in queue
        if (options.signal.aborted) {
          resolveMeta({ result: DECLINE, waitedForHuman: false });
          return;
        }

        if (!capturedHandler) {
          // No handler = unattended surface. Surface the prompt out-of-band
          // (Telegram) instead of declining silently, then DECLINE to continue.
          notifyUnattendedElicitation(request);
          resolveMeta({ result: DECLINE, waitedForHuman: false });
          return;
        }

        // Invariant: a pending elicitation is unblocked by EITHER the handler
        // settling OR the turn's abort signal — and by nothing else. There is
        // deliberately no time-based deadline (an AFK operator may take
        // minutes/hours to answer). Racing the handler against an abort-driven
        // decline keeps the SDK's elicitation request unblockable on teardown
        // even for a handler that never observes its own signal (e.g. the
        // legacy readline fallback blocked inside `rl.question`). The listener
        // is removed on every exit path so a long-lived per-turn signal never
        // accumulates listeners across successive questions.
        let onAbort!: () => void;
        const abortPromise = new Promise<ElicitationResult>((resolve) => {
          onAbort = () => resolve(DECLINE);
          options.signal.addEventListener('abort', onAbort, { once: true });
        });

        try {
          // Contract: onActive fires exactly once, immediately before the handler
          // is called — only on the path where the operator is actually about to
          // be prompted (NOT on pre-aborted, aborted-in-queue, or no-handler
          // DECLINE paths). It is observational only: a throwing callback must
          // never break the queue or the "must always resolve" invariant.
          try { options.onActive?.(); } catch { /* observational only */ }
          // Same edge as onActive, and deliberately inside the same try/finally:
          // the on-disk blocked marker is SET only where a human is really about
          // to be prompted (not for async-handoff handlers), and the paired
          // CLEAR below runs on every settle path (answer, skip, decline,
          // handler throw, turn abort). An unpaired set would strand a stale
          // "waiting on you" marker for the rest of the session's life, so the
          // two must never be separated.
          if (!capturedIsAsync) markBlocked(options.sessionId, true);
          const result = await Promise.race([
            capturedHandler(request, options).catch(() => DECLINE),
            abortPromise,
          ]);
          resolveMeta({ result, waitedForHuman: !capturedIsAsync });
        } finally {
          if (!capturedIsAsync) markBlocked(options.sessionId, false);
          options.signal.removeEventListener('abort', onAbort);
        }
      } finally {
        this.queueDepth -= 1;
        // Safety net: metaPromise must always resolve so the SDK's
        // elicitation request never hangs. The inner `.catch(() => DECLINE)`
        // covers handler rejections, but a non-async handler that
        // *synchronously* throws would bubble past the inner try and be
        // swallowed by `.catch(() => {})` on the queue chain, leaving
        // `metaPromise` pending forever. Idempotent: Promise resolve ignores
        // later calls, so on the happy path this is a no-op.
        resolveMeta({ result: DECLINE, waitedForHuman: false });
      }
    }).catch(() => {});
    this.queues.set(lane, tail);
    // Beside the chain, not in it: cleanup must not delay the next prompt.
    void tail.then(() => {
      if (this.queues.get(lane) === tail) this.queues.delete(lane);
    });

    return metaPromise;
  }

  /**
   * Route an elicitation request and return only the result.
   *
   * This is the legacy surface used by the SDK shim
   * (`buildQueryOptions → options.onElicitation`) where `waitedForHuman`
   * metadata is not needed. Delegates to `routeWithMeta` and unwraps.
   *
   * Callers that maintain `turnTrace.addAwaitingUser()` should switch to
   * `routeWithMeta()` so they can skip the accounting for async handoff
   * handlers.
   */
  route(
    request: ElicitationRequest,
    options: { signal: AbortSignal; onActive?: () => void; sessionId?: string; sessionKey?: string },
  ): Promise<ElicitationResult> {
    return this.routeWithMeta(request, options).then((m) => m.result);
  }
}

export const elicitationRouter = new ElicitationRouter();

