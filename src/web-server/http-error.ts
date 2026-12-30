/**
 * Typed HTTP error for the `afk web` server.
 *
 * Contract: any route helper may throw an `HttpError`; the top-level dispatch
 * catch (`server.dispatch-error.ts`) maps it directly to its status and envelope. Any OTHER
 * thrown value becomes a generic 500 — the internal message is logged but never
 * reflected to the browser.
 *
 * Envelope shape (all fields stable):
 *   { error: string, message: string, hint?: string, retryAfterMs?: number }
 * Routes may spread extra fields (`suggestion`, `reason`) on top.
 */

/** Fields carried by every error envelope sent to clients. */
export interface ErrorEnvelope {
  error: string;
  message: string;
  hint?: string;
  retryAfterMs?: number;
}

export class HttpError extends Error {
  readonly status: number;
  readonly envelope: ErrorEnvelope;

  constructor(status: number, envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = 'HttpError';
    this.status = status;
    this.envelope = envelope;
  }
}

/**
 * Thrown by `readBody` when the socket was destroyed mid-drain (body exceeded
 * MAX_DRAIN_BYTES). The dispatcher catches this silently: the socket is already
 * dead so no response can be written, and logging a stack trace for a
 * client-side abort is misleading noise.
 */
export class RequestAbortedError extends Error {
  constructor() {
    super('Request aborted: socket destroyed during oversized-body drain.');
    this.name = 'RequestAbortedError';
  }
}
