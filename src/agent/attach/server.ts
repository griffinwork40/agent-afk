/**
 * REPL attach server: one per interactive REPL session, speaking the NDJSON
 * protocol in `./protocol.ts` over a local socket.
 *
 * Contract: the server never touches the REPL directly. Everything REPL-side
 * (submitting text, soft-stop, reading queue/turn state) goes through the
 * {@link AttachServerHost} it is given, and the REPL drives turn boundaries
 * via {@link AttachServer.beginTurn} / {@link AttachServer.pushEvent} /
 * {@link AttachServer.endTurn}. One server instance serves exactly one
 * session id for its whole life; a session swap stops it (clients get `bye`)
 * and the owner starts a fresh instance under the new id.
 *
 * Invariant (authentication): a connection is invisible to the session until
 * it sends `hello` with this instance's {@link AttachServer.token} (fresh
 * random secret per instance, advertised only via the owner-only presence
 * file). Before that it receives zero bytes: no welcome, no broadcasts, no
 * `bye`. Anything other than a matching hello as the first message, or no
 * hello within the deadline, destroys it.
 *
 * Invariant (non-blocking): writes to a client never await. A client whose
 * unflushed backlog exceeds `maxClientBacklogBytes` is destroyed, so a slow or
 * dead browser can never stall the REPL or grow memory without bound.
 *
 * @module agent/attach/server
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as net from 'node:net';
import { debugLog } from '../../utils/debug.js';
import type { OutputEvent } from '../types/session-types.js';
import {
  ATTACH_HELLO_TIMEOUT_MS, ATTACH_PREAUTH_MAX_BYTES, ATTACH_PROTOCOL_VERSION, AttachLineDecoder, encodeAttachMessage, toWireEvent,
  type AttachPrompt, type AttachPromptEndReason, type AttachServerMessage, type AttachState, type AttachTurnEndReason, type WireOutputEvent,
} from './protocol.js';
import type { ElicitationResult } from '../types/sdk-types.js';
import { clearStaleSocket, ensurePrivateSocketDir, unlinkSocket } from './server.socket.js';

/** REPL-side callbacks. All must be synchronous and must not throw (errors are caught). */
export interface AttachServerHost {
  getState(): AttachState;
  /** Submit as if typed + Enter. `queued` = waits behind a busy turn. */
  send(text: string): { queued: boolean } | { error: string };
  /** Soft-stop the in-flight turn (Esc). No-op when idle. */
  interrupt(): void;
  /** The prompt the terminal is waiting on (prompt relay), if any. */
  getPrompt?(): AttachPrompt | undefined;
  /** Answer prompt `promptId`; refuses stale / unknown ids. */
  answer?(promptId: string, response: ElicitationResult): { ok: true } | { error: string };
}

export interface AttachServerOptions {
  socketPath: string;
  sessionId: string;
  host: AttachServerHost;
  /** Cap on buffered current-turn events replayed to late joiners. Default 5000. */
  maxTurnEvents?: number;
  /** Per-client unflushed write cap in bytes. Default 4 MiB. */
  maxClientBacklogBytes?: number;
  /** Deadline for an authenticated `hello`. Default {@link ATTACH_HELLO_TIMEOUT_MS}. */
  helloTimeoutMs?: number;
}

interface Client {
  sock: net.Socket;
  decoder: AttachLineDecoder;
  /** True once a `hello` with the matching token arrived. Gates every write. */
  authed: boolean;
  preauthBytes: number;
  helloTimer: ReturnType<typeof setTimeout> | undefined;
}

function promptField(host: AttachServerHost): { prompt?: AttachPrompt } {
  try {
    const prompt = host.getPrompt?.();
    return prompt ? { prompt } : {};
  } catch { return {}; }
}

/** Validate and apply a client's `answer`. Never throws. */
function answerPrompt(host: AttachServerHost, promptId: unknown, response: unknown): { ok: true } | { error: string } {
  if (typeof promptId !== 'string' || typeof response !== 'object' || response === null) return { error: 'bad answer' };
  const action = (response as { action?: unknown }).action;
  if (action !== 'accept' && action !== 'decline' && action !== 'cancel' && action !== 'skip') return { error: 'bad answer' };
  const content = (response as { content?: unknown }).content;
  const result: ElicitationResult = typeof content === 'object' && content !== null && !Array.isArray(content)
    ? { action, content: content as Record<string, unknown> } : { action };
  if (!host.answer) return { error: 'unknown_prompt' };
  try { return host.answer(promptId, result); } catch (err) { return { error: String(err) }; }
}

/** Constant-time token comparison (hashing first equalizes lengths). */
function tokensMatch(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export class AttachServer {
  readonly socketPath: string;
  readonly sessionId: string;
  /** Per-instance secret a client must present in `hello` (64 hex chars). */
  readonly token: string = randomBytes(32).toString('hex');
  private readonly host: AttachServerHost;
  private readonly maxTurnEvents: number;
  private readonly maxBacklog: number;
  private readonly helloTimeoutMs: number;
  private server: net.Server | null = null;
  private readonly clients = new Set<Client>();
  private seq = 0;
  private turn: { seq: number; events: WireOutputEvent[]; truncated: boolean } | null = null;
  private lastStateJson = '';
  private stopped = false;

  constructor(opts: AttachServerOptions) {
    this.socketPath = opts.socketPath;
    this.sessionId = opts.sessionId;
    this.host = opts.host;
    this.maxTurnEvents = opts.maxTurnEvents ?? 5000;
    this.maxBacklog = opts.maxClientBacklogBytes ?? 4 * 1024 * 1024;
    this.helloTimeoutMs = opts.helloTimeoutMs ?? ATTACH_HELLO_TIMEOUT_MS;
  }

  /** Start listening. Resolves false (never throws) when the socket cannot be bound. */
  async start(): Promise<boolean> {
    try {
      if (!ensurePrivateSocketDir(this.socketPath)) return false;
      if (!(await clearStaleSocket(this.socketPath))) return false;
      if (this.stopped) return false;
      const server = net.createServer((sock) => this.accept(sock));
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.socketPath, () => { server.off('error', reject); resolve(); });
      });
      server.on('error', (err) => debugLog(`[attach] server error: ${String(err)}`));
      server.unref();
      this.server = server;
      if (this.stopped) { await this.closeServer(); return false; }
      this.lastStateJson = JSON.stringify(this.safeState());
      return true;
    } catch (err) {
      debugLog(`[attach] listen failed on ${this.socketPath}: ${String(err)}`);
      return false;
    }
  }

  get clientCount(): number { return this.clients.size; }
  get currentTurnSeq(): number | undefined { return this.turn?.seq; }

  /** A turn started. Returns its sequence number (1-based, per server instance). */
  beginTurn(text?: string): number {
    if (this.turn) this.endTurn('aborted');
    this.seq += 1;
    this.turn = { seq: this.seq, events: [], truncated: false };
    this.broadcast({ t: 'turn_begin', seq: this.seq, ...(text !== undefined ? { text } : {}) });
    this.broadcastState();
    return this.seq;
  }

  /** Tee one OutputEvent of the current turn. Ignored between turns. */
  pushEvent(event: OutputEvent): void {
    const turn = this.turn;
    if (!turn) return;
    const wire = toWireEvent(event);
    if (turn.events.length < this.maxTurnEvents) turn.events.push(wire);
    else turn.truncated = true;
    this.broadcast({ t: 'event', seq: turn.seq, event: wire });
  }

  /** The current turn ended. No-op when no turn is open. */
  endTurn(reason: AttachTurnEndReason): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.broadcast({ t: 'turn_end', seq: turn.seq, reason });
    this.broadcastState();
  }

  /** Broadcast `state` iff it differs from the last one sent. */
  broadcastState(): void {
    const state = this.safeState();
    const json = JSON.stringify(state);
    if (json === this.lastStateJson) return;
    this.lastStateJson = json;
    this.broadcast({ t: 'state', state });
  }

  /** The terminal started waiting on a prompt. */
  broadcastPrompt(prompt: AttachPrompt): void {
    this.broadcast({ t: 'prompt', prompt });
  }

  /** The prompt `id` settled (by the terminal, a client, or teardown). */
  broadcastPromptEnd(id: string, by: AttachPromptEndReason): void {
    this.broadcast({ t: 'prompt_end', id, by });
  }

  /** Send `bye` to every authenticated client, close the listener, unlink the socket. Idempotent. */
  async stop(reason: string): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const c of this.clients) {
      clearTimeout(c.helloTimer);
      if (!c.authed) { c.sock.destroy(); continue; }
      this.write(c, { t: 'bye', reason });
      c.sock.end();
      c.sock.unref();
    }
    this.clients.clear();
    await this.closeServer();
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    unlinkSocket(this.socketPath);
  }

  private safeState(): AttachState {
    try { return this.host.getState(); } catch { return { turnState: 'idle', queued: [] }; }
  }

  private accept(sock: net.Socket): void {
    if (this.stopped) { sock.destroy(); return; }
    const client: Client = { sock, decoder: new AttachLineDecoder(), authed: false, preauthBytes: 0, helloTimer: undefined };
    this.clients.add(client);
    client.helloTimer = setTimeout(() => { if (!client.authed) this.drop(client); }, this.helloTimeoutMs);
    client.helloTimer.unref?.();
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      if (!client.authed) {
        client.preauthBytes += Buffer.byteLength(chunk);
        if (client.preauthBytes > ATTACH_PREAUTH_MAX_BYTES) { this.drop(client); return; }
      }
      let msgs: unknown[];
      try { msgs = client.decoder.push(chunk); } catch { this.drop(client); return; }
      for (const m of msgs) {
        if (sock.destroyed) return;
        this.handle(client, m);
      }
    });
    sock.on('error', () => this.drop(client));
    sock.on('close', () => { clearTimeout(client.helloTimer); this.clients.delete(client); });
  }

  /** First message must be an authenticated hello; anything else drops the connection. */
  private authenticate(client: Client, msg: { t?: unknown; token?: unknown }): void {
    if (msg.t !== 'hello' || !tokensMatch(msg.token, this.token)) {
      debugLog('[attach] rejecting unauthenticated connection');
      this.drop(client);
      return;
    }
    client.authed = true;
    clearTimeout(client.helloTimer);
    client.helloTimer = undefined;
    this.welcome(client);
  }

  private handle(client: Client, raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) { if (!client.authed) this.drop(client); return; }
    const msg = raw as { t?: unknown; id?: unknown; text?: unknown; token?: unknown; promptId?: unknown; response?: unknown };
    if (!client.authed) { this.authenticate(client, msg); return; }
    if (msg.t === 'hello') return; // duplicate hello: already welcomed
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (msg.t === 'send') {
      if (typeof msg.text !== 'string' || msg.text.trim().length === 0) {
        this.write(client, { t: 'ack', id, ok: false, error: 'empty text' });
        return;
      }
      let res: { queued: boolean } | { error: string };
      try { res = this.host.send(msg.text); } catch (err) { res = { error: String(err) }; }
      if ('error' in res) this.write(client, { t: 'ack', id, ok: false, error: res.error });
      else this.write(client, { t: 'ack', id, ok: true, queued: res.queued });
      this.broadcastState();
    } else if (msg.t === 'interrupt') {
      try { this.host.interrupt(); } catch { /* best-effort */ }
      this.write(client, { t: 'ack', id, ok: true });
    } else if (msg.t === 'answer') {
      const res = answerPrompt(this.host, msg.promptId, msg.response);
      this.write(client, 'error' in res ? { t: 'ack', id, ok: false, error: res.error } : { t: 'ack', id, ok: true });
    }
  }

  private welcome(client: Client): void {
    const turn = this.turn;
    this.write(client, {
      t: 'welcome', v: ATTACH_PROTOCOL_VERSION, sessionId: this.sessionId, state: this.safeState(),
      ...(turn ? { turn: { seq: turn.seq, events: [...turn.events], ...(turn.truncated ? { truncated: true } : {}) } } : {}),
      ...promptField(this.host),
    });
  }

  private broadcast(msg: AttachServerMessage): void {
    if (this.clients.size === 0) return;
    const line = encodeAttachMessage(msg);
    for (const c of this.clients) if (c.authed) this.writeLine(c, line);
  }

  private write(client: Client, msg: AttachServerMessage): void {
    this.writeLine(client, encodeAttachMessage(msg));
  }

  private writeLine(client: Client, line: string): void {
    if (client.sock.destroyed || !client.authed) return;
    if (client.sock.writableLength + Buffer.byteLength(line) > this.maxBacklog) {
      debugLog('[attach] dropping slow client (backlog cap exceeded)');
      this.drop(client);
      return;
    }
    client.sock.write(line);
  }

  private drop(client: Client): void {
    clearTimeout(client.helloTimer);
    this.clients.delete(client);
    client.sock.destroy();
  }
}
