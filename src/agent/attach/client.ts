/**
 * One connection to a REPL attach socket (see ./protocol.ts).
 *
 * Contract: `connect()` resolves with the server's `welcome` (after sending
 * `hello` with the server's token from presence; a wrong token makes the
 * server close the connection, so `connect()` rejects) and rejects if the socket closes or errors first. After that every
 * server message is routed to the handlers, and `onClose` fires exactly once
 * when the connection ends for any reason. Reconnection is the caller's job:
 * a closed client is never reused.
 *
 * @module agent/attach/client
 */
import * as net from 'node:net';
import {
  ATTACH_PROTOCOL_VERSION,
  AttachLineDecoder,
  encodeAttachMessage,
  fromWireEvent,
  type AttachClientMessage,
  type AttachPrompt,
  type AttachPromptEndReason,
  type AttachServerMessage,
  type AttachState,
  type AttachTurnEndReason,
} from './protocol.js';
import type { OutputEvent } from '../types/session-types.js';
import type { ElicitationResult } from '../types/sdk-types.js';

export type AttachWelcome = Extract<AttachServerMessage, { t: 'welcome' }>;

export interface AttachClientHandlers {
  onTurnBegin?(seq: number, text: string | undefined): void;
  onEvent?(seq: number, event: OutputEvent): void;
  onTurnEnd?(seq: number, reason: AttachTurnEndReason): void;
  onState?(state: AttachState): void;
  onPrompt?(prompt: AttachPrompt): void;
  onPromptEnd?(id: string, by: AttachPromptEndReason): void;
  onBye?(reason: string): void;
  onClose?(): void;
}

export interface AttachClientOptions {
  socketPath: string;
  /** The server's `attachToken` (from its presence record). */
  token: string;
  clientName?: string;
  handlers?: AttachClientHandlers;
  /** How long `connect()` waits for `welcome`. Default 5000 ms. */
  connectTimeoutMs?: number;
  /** How long `send` / `interrupt` wait for their `ack`. Default 10000 ms. */
  ackTimeoutMs?: number;
}

export interface AttachSendResult {
  queued: boolean;
}

interface PendingAck {
  resolve: (msg: Extract<AttachServerMessage, { t: 'ack' }>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** The REPL was reached and answered `ack ok:false` (e.g. a picker is open). */
export class AttachRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachRejectedError';
  }
}

let idCounter = 0;

export class AttachClient {
  private socket: net.Socket | undefined;
  private readonly decoder = new AttachLineDecoder();
  private readonly pending = new Map<string, PendingAck>();
  private closed = false;
  private welcomed = false;
  private latestState: AttachState | undefined;

  constructor(private readonly opts: AttachClientOptions) {}

  get state(): AttachState | undefined {
    return this.latestState;
  }

  get isOpen(): boolean {
    return this.welcomed && !this.closed;
  }

  connect(): Promise<AttachWelcome> {
    if (this.socket) return Promise.reject(new Error('attach: client already used'));
    return new Promise<AttachWelcome>((resolve, reject) => {
      const socket = net.connect(this.opts.socketPath);
      this.socket = socket;
      socket.setEncoding('utf8');
      const timer = setTimeout(() => {
        reject(new Error('attach: timed out waiting for welcome'));
        this.close();
      }, this.opts.connectTimeoutMs ?? 5000);
      timer.unref?.();
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      socket.on('connect', () => {
        this.write({ t: 'hello', v: ATTACH_PROTOCOL_VERSION, client: this.opts.clientName ?? 'afk-web', token: this.opts.token });
      });
      socket.on('data', (chunk: string) => {
        let messages: unknown[];
        try {
          messages = this.decoder.push(chunk);
        } catch {
          this.close();
          return;
        }
        for (const raw of messages) {
          const msg = raw as AttachServerMessage;
          if (msg.t === 'welcome' && !this.welcomed) {
            this.welcomed = true;
            this.latestState = msg.state;
            settle(() => resolve(msg));
            continue;
          }
          this.dispatch(msg);
        }
      });
      socket.on('error', (err) => settle(() => reject(err)));
      socket.on('close', () => {
        settle(() => reject(new Error('attach: connection closed before welcome')));
        this.finish();
      });
    });
  }

  /** Submit text exactly as if typed at the REPL prompt. */
  async send(text: string): Promise<AttachSendResult> {
    const id = `w${++idCounter}`;
    const ack = await this.request({ t: 'send', id, text }, id);
    if (!ack.ok) throw new AttachRejectedError(ack.error ?? 'send rejected');
    return { queued: ack.queued === true };
  }

  /** Soft-stop the in-flight turn (Esc). */
  async interrupt(): Promise<void> {
    const id = `w${++idCounter}`;
    const ack = await this.request({ t: 'interrupt', id }, id);
    if (!ack.ok) throw new AttachRejectedError(ack.error ?? 'interrupt rejected');
  }

  /** Answer the terminal's pending prompt. Rejects with AttachRejectedError when stale / unknown. */
  async answer(promptId: string, response: ElicitationResult): Promise<void> {
    const id = `w${++idCounter}`;
    const ack = await this.request({ t: 'answer', id, promptId, response }, id);
    if (!ack.ok) throw new AttachRejectedError(ack.error ?? 'answer rejected');
  }

  close(): void {
    if (this.closed) return;
    this.socket?.end();
    this.socket?.destroy();
    this.finish();
  }

  private request(message: AttachClientMessage, id: string): Promise<Extract<AttachServerMessage, { t: 'ack' }>> {
    if (!this.isOpen) return Promise.reject(new Error('attach: not connected'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('attach: timed out waiting for ack'));
      }, this.opts.ackTimeoutMs ?? 10_000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write(message);
    });
  }

  private dispatch(msg: AttachServerMessage): void {
    const h = this.opts.handlers ?? {};
    switch (msg.t) {
      case 'turn_begin': h.onTurnBegin?.(msg.seq, msg.text); break;
      case 'event': h.onEvent?.(msg.seq, fromWireEvent(msg.event)); break;
      case 'turn_end': h.onTurnEnd?.(msg.seq, msg.reason); break;
      case 'state':
        this.latestState = msg.state;
        h.onState?.(msg.state);
        break;
      case 'prompt': h.onPrompt?.(msg.prompt); break;
      case 'prompt_end': h.onPromptEnd?.(msg.id, msg.by); break;
      case 'ack': {
        const p = this.pending.get(msg.id);
        if (!p) break;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg);
        break;
      }
      case 'bye':
        h.onBye?.(msg.reason);
        this.close();
        break;
      default:
        break;
    }
  }

  private write(message: AttachClientMessage): void {
    if (this.socket && !this.socket.destroyed) this.socket.write(encodeAttachMessage(message));
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('attach: connection closed'));
    }
    this.pending.clear();
    this.opts.handlers?.onClose?.();
  }
}
