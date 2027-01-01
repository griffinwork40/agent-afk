/**
 * WebSocket transport for ACP v1 JSON-RPC.
 *
 * Adapts a `ws` WebSocket connection into the Readable/Writable pair that
 * `runAcpServer()` expects, letting the same ACP handlers serve both stdio
 * and WebSocket clients without modification.
 *
 * Contract: one ACP server instance per WebSocket connection. Each connection
 * gets its own isolated session context (the ACP `ServerContext.sessions` map
 * is per-connection, not shared). This matches the stdio model where each
 * process has exactly one ACP peer.
 *
 * @module web-server/ws-transport
 */

import { Readable, Writable } from 'node:stream';
import type { Server, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { runAcpServer } from '../cli/commands/acp.server.js';
import { bearerFromHeader, tokensMatch } from './auth.js';
import { verifyAccessToken, isJwtShaped } from './auth-jwt.js';
import { retryAfterSeconds, type FailedAuthLimiter } from './rate-limit.js';

/** How often to send WebSocket ping frames (ms). */
const PING_INTERVAL_MS = 30_000;

export interface WsTransportOptions {
  /** The HTTP server to attach the WebSocket upgrade handler to. */
  server: Server;
  /** Bearer token for connection authentication. */
  token: string;
  /** Default model for new ACP sessions created over this transport. */
  model: string;
  /** Default max turns per session (0 = unlimited). */
  maxTurns?: number;
  /** Diagnostic logger; defaults to stderr. */
  log?: (line: string) => void;
  /**
   * JWT signing secret for hosted mode. When set, WebSocket upgrade accepts a
   * valid JWT in addition to the static bearer token.
   */
  jwtSecret?: string;
  /**
   * R1.2: restrict ACP session/new cwd to this prefix.
   * Defaults to process.cwd() so WS sessions cannot escape the operator workspace.
   */
  allowedCwd?: string;
  /**
   * Shared per-IP limiter for failed bearer/JWT attempts. When supplied, a 429
   * is returned (instead of 401) once the threshold is exceeded. The same
   * instance is checked on the HTTP /api/* path so split-transport brute-force
   * is counted against a single budget.
   */
  failedAuthLimiter?: FailedAuthLimiter;
}

function writeTooManyRequests(socket: Duplex, retryAfterMs: number): void {
  socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retryAfterSeconds(retryAfterMs)}\r\n\r\n`);
  socket.destroy();
}

/** Record a failed upgrade auth and reply 401, or 429 once the budget is spent. */
function rejectUpgradeAuth(socket: Duplex, ip: string, limiter: FailedAuthLimiter | undefined): void {
  if (limiter && !limiter.recordFailure(ip)) {
    writeTooManyRequests(socket, limiter.retryAfterMs(ip));
    return;
  }
  socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
  socket.destroy();
}

/**
 * Wire a WebSocket upgrade handler onto an existing HTTP server at `/ws`.
 *
 * Returns a teardown function that terminates all active connections and
 * closes the WebSocket server. Call it from the HTTP server's `stop()` path.
 */
export function wireWsTransport(options: WsTransportOptions): () => Promise<void> {
  const { server, token, model, maxTurns = 0, jwtSecret, failedAuthLimiter } = options;
  const allowedCwd = options.allowedCwd ?? process.cwd();
  const log = options.log ?? ((line: string) => {
    process.stderr.write(line.endsWith('\n') ? line : `${line}\n`);
  });

  const wss = new WebSocketServer({ noServer: true });
  const connections = new Set<WebSocket>();
  // R1.6: map WebSocket instance → userId resolved at upgrade time.
  // Avoids changing the wss.emit('connection') call signature (which tests assert).
  const upgradeUserIds = new WeakMap<WebSocket, string>();

  // Contract: authenticate on the HTTP upgrade request, not after the
  // WebSocket handshake completes. A rejected upgrade never reaches the
  // `connection` event, so an unauthenticated client cannot send frames.
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = extractPathname(req.url);
    if (pathname !== '/ws') return;

    // Budget is checked BEFORE the credential is evaluated: a locked-out IP gets
    // 429 even with a correct token, so the response is not a guessing oracle.
    // Real connections always have a remoteAddress; 'unknown' is a fallback for
    // synthetic/test requests. All address-less requests share one bucket and can
    // lock each other out, but that is acceptable: real clients are unaffected.
    const ip = req.socket?.remoteAddress ?? 'unknown';
    if (failedAuthLimiter?.isBlocked(ip)) {
      log('[ws] upgrade rejected: failed-auth budget exhausted');
      writeTooManyRequests(socket, failedAuthLimiter.retryAfterMs(ip));
      return;
    }

    const provided = bearerFromHeader(req.headers.authorization);

    // JWT path: if a secret is configured, try JWT verification first.
    let jwtAccepted = false;
    let upgradeUserId: string | undefined;
    if (jwtSecret && provided) {
      const payload = verifyAccessToken(provided, jwtSecret);
      if (payload !== null) {
        jwtAccepted = true;
        upgradeUserId = payload.sub;
      }
    }

    // JWT format guard: a token that is structurally JWT-shaped but failed
    // verification must not fall through to bearer comparison — same guard
    // as authenticateRequest (R1.9), now applied on the WS upgrade path too.
    if (!jwtAccepted && jwtSecret && provided && isJwtShaped(provided)) {
      log('[ws] upgrade rejected: JWT-shaped token failed verification');
      rejectUpgradeAuth(socket, ip, failedAuthLimiter);
      return;
    }

    if (!jwtAccepted && !tokensMatch(token, provided)) {
      log('[ws] upgrade rejected: invalid or missing bearer token');
      rejectUpgradeAuth(socket, ip, failedAuthLimiter);
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (upgradeUserId !== undefined) upgradeUserIds.set(ws, upgradeUserId);
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    const connUserId = upgradeUserIds.get(ws);
    connections.add(ws);
    log('[ws] client connected');

    const { input, output } = createStreamPair(ws, log);
    const pingTimer = startPingTimer(ws);

    const cleanup = (): void => {
      clearInterval(pingTimer);
      connections.delete(ws);
    };

    ws.on('close', () => {
      log('[ws] client disconnected');
      input.push(null);
      cleanup();
    });

    ws.on('error', (err: Error) => {
      log(`[ws] socket error: ${err.message}`);
      input.destroy(err);
      cleanup();
    });

    void runAcpServer({ model, maxTurns, input, output, log: wsLog(log), allowedCwd,
      ...(connUserId !== undefined ? { userId: connUserId } : {}) })
      .catch((err: unknown) => {
        log(`[ws:acp] server error: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'session ended');
        }
        cleanup();
      });
  });

  return async () => {
    for (const ws of connections) ws.terminate();
    connections.clear();
    wss.close();
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a Readable/Writable pair bridging a WebSocket to the NDJSON streams
 * that `runAcpServer` expects.
 *
 * Contract: ACP over stdio uses newline-delimited JSON (`acp.lines.ts`
 * splits on `\n`). Each WebSocket text frame is a complete JSON-RPC message,
 * so the Readable appends `\n` when absent and the Writable sends each
 * written chunk as a text frame.
 */
function createStreamPair(
  ws: WebSocket,
  log: (line: string) => void,
): { input: Readable; output: Writable } {
  const input = new Readable({ read() { /* data pushed externally via ws.on('message') */ } });

  const output = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      if (ws.readyState !== WebSocket.OPEN) {
        callback();
        return;
      }
      ws.send(chunk.toString('utf8'), (err) => callback(err ?? null));
    },
  });

  ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
    try {
      let text: string;
      if (Array.isArray(data)) {
        // Buffer[] — concat before decoding (fix #8).
        text = Buffer.concat(data as Buffer[]).toString('utf8');
      } else if (Buffer.isBuffer(data)) {
        text = data.toString('utf8');
      } else {
        text = Buffer.from(data as ArrayBuffer).toString('utf8');
      }
      input.push(text.endsWith('\n') ? text : `${text}\n`);
    } catch (err) {
      log(`[ws] failed to decode message: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  return { input, output };
}

function startPingTimer(ws: WebSocket): ReturnType<typeof setInterval> {
  return setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, PING_INTERVAL_MS);
}

function extractPathname(url: string | undefined): string {
  if (!url) return '/';
  const qIndex = url.indexOf('?');
  return qIndex === -1 ? url : url.slice(0, qIndex);
}

function wsLog(parentLog: (line: string) => void): (line: string) => void {
  return (line: string) => parentLog(`[ws:acp] ${line}`);
}
