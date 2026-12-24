/**
 * REPL attach protocol: lets `afk web` (another process, same OS user) watch a
 * live interactive REPL session as it streams and drive it like the terminal
 * does (send / queue / interrupt).
 *
 * Contract: the REPL stays the ONLY owner of its AgentSession. It listens on a
 * per-session local socket (unix domain socket on POSIX, named pipe on
 * Windows) advertised as `attachSocket` in its presence file. Clients speak
 * newline-delimited JSON, one {@link AttachClientMessage} or
 * {@link AttachServerMessage} per line, max {@link ATTACH_MAX_LINE_BYTES}.
 *
 * Authority: the socket lives in an owner-only (0o700) directory, so only the
 * same OS user can connect. Input arriving here is treated exactly like text
 * typed at the REPL prompt. This is NOT peer messaging, which carries no user
 * authority; it is a second keyboard for the same user.
 *
 * Authentication (defense in depth; load-bearing on Windows, where a named
 * pipe created by Node grants read access to Everyone): every server instance
 * mints a random secret, advertised as `attachToken` in the owner-only (0o600)
 * presence file next to `attachSocket`. A connection receives NOTHING and may
 * send nothing but `hello` until a `hello` carrying the matching token
 * arrives; a wrong token, any other first message, or no hello within
 * {@link ATTACH_HELLO_TIMEOUT_MS} destroys the connection.
 *
 * Streaming: the server tees every OutputEvent of the current turn. A client
 * that connects mid-turn receives the turn's events so far in `welcome.turn`,
 * so a client-side SegmentTracker numbers segments exactly as the REPL's
 * ledger writer does (see agent/session-ledger-segments.ts).
 *
 * @module agent/attach/protocol
 */

import type { OutputEvent } from '../types/session-types.js';
import type { ElicitationRequest, ElicitationResult } from '../types/sdk-types.js';

/**
 * v2: `hello` carries the per-server `token` (v1 had no authentication).
 * Prompt relay (`prompt` / `prompt_end` / `answer`, `welcome.prompt`) is
 * additive within v2: an older peer ignores message types it does not know.
 */
export const ATTACH_PROTOCOL_VERSION = 2;

/** How long a fresh connection may take to send an authenticated `hello`. */
export const ATTACH_HELLO_TIMEOUT_MS = 5000;

/** Bytes an unauthenticated connection may send before it is dropped. */
export const ATTACH_PREAUTH_MAX_BYTES = 64 * 1024;

/**
 * Hard cap on one NDJSON line, in bytes. Longer lines close the connection.
 *
 * Note: this limit applies to ALL connections, pre- and post-login. The
 * pre-login cap ({@link ATTACH_PREAUTH_MAX_BYTES}, 64 KiB) is enforced by
 * the server as a cumulative byte count on the socket before authentication,
 * independently of this per-line limit. After login the per-line limit (8 MiB)
 * takes over as the sole size gate — a single oversized line from an
 * authenticated client will close the connection. If the post-login budget
 * needs tightening, lower this constant; the per-line check lives in
 * {@link AttachLineDecoder.push} and applies to both server (`server.ts`
 * `onData`) and client (`client.ts`) sides.
 */
export const ATTACH_MAX_LINE_BYTES = 8 * 1024 * 1024;

export type AttachTurnState = 'idle' | 'busy' | 'blocked';
export type AttachTurnEndReason = 'done' | 'error' | 'aborted';

/**
 * An OutputEvent made JSON-safe. Identical to OutputEvent except `error`
 * events carry a plain `{ name, message }` instead of an Error instance.
 */
export type WireOutputEvent =
  | Exclude<OutputEvent, { type: 'error' }>
  | { type: 'error'; error: { name: string; message: string } };

/** Snapshot of the REPL's input-side state. */
export interface AttachState {
  turnState: AttachTurnState;
  /** Messages queued behind the in-flight turn, oldest first (as the REPL shows them). */
  queued: string[];
}

/**
 * A human-facing prompt (elicitation) the terminal is waiting on, mirrored so
 * the browser can answer it as a second keyboard. `id` is minted per prompt
 * and never reused; an answer for any other id is refused.
 */
export interface AttachPrompt {
  id: string;
  request: ElicitationRequest;
  createdAt: string;
}

/** Who settled a prompt: the terminal, an attach client, or teardown (abort/swap/exit). */
export type AttachPromptEndReason = 'terminal' | 'remote' | 'abort';

export type AttachClientMessage =
  /** Must be the first message. `token` is the server's `attachToken` from presence. */
  | { t: 'hello'; v: number; client: string; token: string }
  /** Submit text exactly as if typed and Enter pressed. Queues when busy. Slash commands allowed. */
  | { t: 'send'; id: string; text: string }
  /** Soft-stop the in-flight turn (same as Esc in the REPL). No-op when idle. */
  | { t: 'interrupt'; id: string }
  /** Answer the pending prompt `promptId`. First answer wins; acks ok:false when stale/unknown. */
  | { t: 'answer'; id: string; promptId: string; response: ElicitationResult };

export type AttachServerMessage =
  | {
      t: 'welcome';
      v: number;
      sessionId: string;
      state: AttachState;
      /** Present when a turn is in flight: its sequence number and every event so far. */
      turn?: { seq: number; events: WireOutputEvent[]; truncated?: boolean };
      /** Present when the terminal is waiting on a prompt right now. */
      prompt?: AttachPrompt;
    }
  /** The terminal started waiting on a prompt. */
  | { t: 'prompt'; prompt: AttachPrompt }
  /** The prompt `id` is settled; clients must drop it. */
  | { t: 'prompt_end'; id: string; by: AttachPromptEndReason }
  | { t: 'turn_begin'; seq: number; text?: string }
  | { t: 'event'; seq: number; event: WireOutputEvent }
  | { t: 'turn_end'; seq: number; reason: AttachTurnEndReason }
  | { t: 'state'; state: AttachState }
  /** Reply to `send` / `interrupt`. `queued` is true when a send waited behind a busy turn. */
  | { t: 'ack'; id: string; ok: boolean; queued?: boolean; error?: string }
  /** The REPL is shutting down or the session was replaced; clients should disconnect. */
  | { t: 'bye'; reason: string };

/** Make an OutputEvent JSON-safe. */
export function toWireEvent(event: OutputEvent): WireOutputEvent {
  if (event.type === 'error') {
    const err = event.error;
    return { type: 'error', error: { name: err?.name ?? 'Error', message: err?.message ?? String(err) } };
  }
  return event;
}

/** Inverse of {@link toWireEvent}: rebuild an Error for `error` events. */
export function fromWireEvent(event: WireOutputEvent): OutputEvent {
  if (event.type === 'error') {
    const err = new Error(event.error.message);
    err.name = event.error.name;
    return { type: 'error', error: err };
  }
  return event as OutputEvent;
}

/** Serialize one message as an NDJSON line (trailing newline included). */
export function encodeAttachMessage(message: AttachClientMessage | AttachServerMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Incremental NDJSON splitter. Feed raw chunks; get complete parsed objects.
 * Throws when a single line exceeds {@link ATTACH_MAX_LINE_BYTES}; callers
 * must destroy the connection on throw. Unparseable lines are skipped.
 */
export class AttachLineDecoder {
  private buf = '';

  push(chunk: string): unknown[] {
    this.buf += chunk;
    const out: unknown[] = [];
    let nl = this.buf.indexOf('\n');
    while (nl !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line.length > 0) {
        try {
          out.push(JSON.parse(line));
        } catch {
          // Malformed line: skip it, keep the connection.
        }
      }
      nl = this.buf.indexOf('\n');
    }
    if (Buffer.byteLength(this.buf) > ATTACH_MAX_LINE_BYTES) {
      this.buf = '';
      throw new Error('attach: line exceeds maximum size');
    }
    return out;
  }
}
