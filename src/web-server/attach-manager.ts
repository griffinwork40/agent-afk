/**
 * Attach manager: connects `afk web` to live REPL sessions running in other
 * processes (their presence advertises `attachSocket`) and feeds each REPL's
 * turn events into the server's LiveBroker, so the stream route serves live
 * drafts for them exactly as for web-owned sessions.
 *
 * Contract: the REPL owns the session. This manager is a second keyboard and
 * screen: `send` / `interrupt` are forwarded verbatim; the REPL's own ledger
 * writer produces every durable record (the stream route tails it).
 *
 * Invariant: broker turn numbers are this server's own monotonic counter,
 * never the REPL's `seq`. A reconnect that finds the SAME in-flight turn
 * (`welcome.turn.seq` equal to the turn we were streaming) resumes it under
 * the same broker turn number, so drafts keyed `turn:part:seg` are replaced
 * in place by the fresh snapshot instead of being duplicated.
 *
 * @module web-server/attach-manager
 */
import { AttachClient, type AttachWelcome } from '../agent/attach/client.js';
import type { AttachState } from '../agent/attach/protocol.js';
import { readLivePresenceFiles } from '../agent/awareness/presence.js';
import { fromWireEvent } from '../agent/attach/protocol.js';
import type { LiveBroker } from './live-broker.js';
import type { AttachStatePayload } from './shared/attach-wire.js';

export interface AttachTarget { sessionId: string; attachSocket?: string | undefined; attachToken?: string | undefined }

/** Where and how to reach one attachable REPL. */
interface Endpoint { socketPath: string; token: string }

export interface AttachManagerOptions {
  /** Live presence source. Default: `readLivePresenceFiles`. */
  listPresence?: () => Promise<AttachTarget[]>;
  /** Presence cache lifetime for route lookups. Default 1000 ms. */
  presenceTtlMs?: number;
  /** First reconnect delay (doubles, capped at 8x). Default 500 ms. */
  reconnectMs?: number;
}

type StateListener = (payload: AttachStatePayload) => void;

interface Conn {
  sessionId: string;
  socketPath: string;
  token: string;
  client: AttachClient | undefined;
  connecting: Promise<AttachClient | undefined> | undefined;
  /** REPL seq of the turn the broker is currently streaming. */
  inflight: number | undefined;
  state: AttachState;
  attempts: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  gone: boolean;
  /** REPL seq whose live events are ignored (welcome replay was truncated). */
  skip: number | undefined;
}

const IDLE: AttachState = { turnState: 'idle', queued: [] };

export class AttachManager {
  private readonly conns = new Map<string, Conn>();
  private readonly listeners = new Map<string, Set<StateListener>>();
  private cache: { at: number; targets: Map<string, Endpoint> } | undefined;
  private stopped = false;

  constructor(private readonly broker: LiveBroker, private readonly opts: AttachManagerOptions = {}) {}

  /** Socket path when `sessionId` is a live attachable REPL (and not `owned`). */
  async resolve(sessionId: string, fresh = false): Promise<string | undefined> {
    return (await this.endpoint(sessionId, fresh))?.socketPath;
  }

  /** Socket + token for a live attachable REPL. Records without a token are not attachable. */
  private async endpoint(sessionId: string, fresh = false): Promise<Endpoint | undefined> {
    const now = Date.now();
    if (fresh || !this.cache || now - this.cache.at > (this.opts.presenceTtlMs ?? 1000)) {
      const list = this.opts.listPresence ?? (() => readLivePresenceFiles());
      const targets = new Map<string, Endpoint>();
      try {
        for (const r of await list()) {
          if (r.attachSocket && r.attachToken) targets.set(r.sessionId, { socketPath: r.attachSocket, token: r.attachToken });
        }
      } catch {
        // Unreadable presence: nothing is attachable right now.
      }
      this.cache = { at: now, targets };
    }
    return this.cache.targets.get(sessionId);
  }

  /** Connect (once) to an attachable session; undefined when not attachable. */
  async ensure(sessionId: string): Promise<AttachClient | undefined> {
    if (this.stopped) return undefined;
    const existing = this.conns.get(sessionId);
    if (existing?.client?.isOpen) return existing.client;
    if (existing?.connecting) return existing.connecting;
    const ep = await this.endpoint(sessionId);
    if (!ep) return undefined;
    const conn = existing ?? this.create(sessionId, ep);
    conn.socketPath = ep.socketPath;
    conn.token = ep.token;
    conn.gone = false;
    return this.open(conn);
  }

  async send(sessionId: string, text: string): Promise<{ queued: boolean }> {
    const client = await this.ensure(sessionId);
    if (!client) throw new Error(`session ${sessionId} is not reachable from this server`);
    return client.send(text);
  }

  async interrupt(sessionId: string): Promise<void> {
    const client = await this.ensure(sessionId);
    if (!client) throw new Error(`session ${sessionId} is not reachable from this server`);
    await client.interrupt();
  }

  /** Current state as the browser sees it. */
  statePayload(sessionId: string): AttachStatePayload {
    const conn = this.conns.get(sessionId);
    const state = conn?.state ?? IDLE;
    return { type: 'attach_state', connected: conn?.client?.isOpen === true, turnState: state.turnState, queued: [...state.queued] };
  }

  subscribeState(sessionId: string, listener: StateListener): () => void {
    const set = this.listeners.get(sessionId) ?? new Set<StateListener>();
    set.add(listener);
    this.listeners.set(sessionId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(sessionId);
    };
  }

  /** Close every connection; no reconnects afterwards. */
  stop(): void {
    this.stopped = true;
    for (const conn of this.conns.values()) {
      clearTimeout(conn.timer);
      conn.gone = true;
      conn.client?.close();
    }
    this.conns.clear();
    this.listeners.clear();
  }

  private create(sessionId: string, ep: Endpoint): Conn {
    const conn: Conn = { sessionId, socketPath: ep.socketPath, token: ep.token, client: undefined, connecting: undefined, inflight: undefined, state: IDLE, attempts: 0, timer: undefined, gone: false, skip: undefined };
    this.conns.set(sessionId, conn);
    return conn;
  }

  private open(conn: Conn): Promise<AttachClient | undefined> {
    const client = new AttachClient({ socketPath: conn.socketPath, token: conn.token, handlers: this.handlersFor(conn) });
    conn.client = client;
    conn.connecting = client.connect().then(
      (welcome) => {
        conn.connecting = undefined;
        conn.attempts = 0;
        this.onWelcome(conn, welcome);
        return client;
      },
      () => {
        conn.connecting = undefined;
        return undefined; // onClose schedules the retry
      },
    );
    return conn.connecting;
  }

  private onWelcome(conn: Conn, welcome: AttachWelcome): void {
    const id = conn.sessionId;
    const turn = welcome.turn;
    if (conn.inflight !== undefined && conn.inflight !== turn?.seq) this.endInflight(conn, 'done');
    if (turn?.truncated) {
      // Cannot number segments without the turn's start: no drafts for this
      // turn (its durable records still arrive via the ledger tail).
      conn.skip = turn.seq;
    } else if (turn) {
      this.broker.replayTurn(id, turn.events.map(fromWireEvent), { resume: conn.inflight === turn.seq });
      conn.inflight = turn.seq;
    }
    this.setState(conn, welcome.state);
  }

  private handlersFor(conn: Conn): ConstructorParameters<typeof AttachClient>[0]['handlers'] {
    const id = conn.sessionId;
    return {
      onTurnBegin: (seq) => {
        if (conn.inflight !== undefined) this.endInflight(conn, 'done');
        this.broker.beginTurn(id);
        conn.inflight = seq;
      },
      onEvent: (seq, event) => {
        if (seq === conn.skip) return;
        if (conn.inflight !== seq) {
          if (conn.inflight !== undefined) this.endInflight(conn, 'done');
          this.broker.beginTurn(id);
          conn.inflight = seq;
        }
        this.broker.observe(id, event);
      },
      onTurnEnd: (seq, reason) => {
        if (conn.inflight === seq) this.endInflight(conn, reason);
      },
      onState: (state) => this.setState(conn, state),
      onBye: () => { conn.gone = true; },
      onClose: () => this.onClose(conn),
    };
  }

  private endInflight(conn: Conn, reason: 'done' | 'error' | 'aborted'): void {
    conn.inflight = undefined;
    this.broker.endTurn(conn.sessionId, reason);
  }

  private setState(conn: Conn, state: AttachState): void {
    conn.state = state;
    this.emit(conn.sessionId);
  }

  private emit(sessionId: string): void {
    const payload = this.statePayload(sessionId);
    for (const listener of this.listeners.get(sessionId) ?? []) {
      try { listener(payload); } catch { /* transport cleanup belongs to its owner */ }
    }
  }

  private onClose(conn: Conn): void {
    if (this.stopped || this.conns.get(conn.sessionId) !== conn) return;
    this.emit(conn.sessionId); // connected: false
    if (conn.gone) {
      this.drop(conn);
      return;
    }
    const base = this.opts.reconnectMs ?? 500;
    const delay = Math.min(base * 2 ** conn.attempts, base * 8);
    conn.attempts += 1;
    conn.timer = setTimeout(() => void this.retry(conn), delay);
    conn.timer.unref?.();
  }

  private async retry(conn: Conn): Promise<void> {
    if (this.stopped || conn.gone) return;
    const ep = await this.endpoint(conn.sessionId, true);
    if (!ep) {
      this.drop(conn);
      return;
    }
    conn.socketPath = ep.socketPath;
    conn.token = ep.token;
    await this.open(conn);
  }

  /** Presence is gone (or the REPL said bye): end any draft turn as interrupted. */
  private drop(conn: Conn): void {
    if (conn.inflight !== undefined) this.endInflight(conn, 'aborted');
    conn.state = IDLE;
    this.conns.delete(conn.sessionId);
    this.emit(conn.sessionId);
  }
}
