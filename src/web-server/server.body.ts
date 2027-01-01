/**
 * HTTP request body reader for `afk web` / `afk serve`.
 *
 * Extracted from `server.ts` to keep that file within the 350-code-line
 * ceiling. Single-concern: read a bounded request body and parse it as JSON.
 */

import type { IncomingMessage } from 'node:http';
import { HttpError, RequestAbortedError } from './http-error.js';

/** Cap on a request body; prompts are text, so this is generous. */
const MAX_BODY_BYTES = 1_000_000;
/**
 * How much of an oversized body is read and discarded so the client can still
 * receive the 413. Past this the socket is destroyed: the drain must be
 * bounded, because `/auth/login` reads a body BEFORE authentication and an
 * endless upload would otherwise hold a request open for as long as it liked.
 */
const MAX_DRAIN_BYTES = 8 * MAX_BODY_BYTES;

export async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      // Contract: drain the remaining body before throwing so the socket is
      // not reset while the client is still writing. Node's HTTP/1.1 keep-alive
      // reuses the same TCP connection, so an abrupt reset before the client
      // has finished sending causes a connection-reset RST that may arrive
      // before the 413 response — the client then sees ECONNRESET instead of
      // the status code. Consuming (and discarding) the rest of the stream
      // lets the response travel down the still-open connection cleanly.
      let drained = 0;
      let socketDestroyed = false;
      for await (const extra of req) {
        drained += (extra as Buffer).byteLength;
        if (drained > MAX_DRAIN_BYTES) {
          req.destroy();
          socketDestroyed = true;
          break;
        }
      }
      // 413 is only meaningful when the socket is still open — if the socket
      // was destroyed above the client will see ECONNRESET instead. Throw
      // RequestAbortedError so the dispatcher can silently close without
      // creating any server-side resources or logging a misleading 500.
      if (socketDestroyed) throw new RequestAbortedError();
      console.warn(`[web] oversized upload rejected: body exceeded ${MAX_BODY_BYTES.toLocaleString('en-US')} byte limit (received at least ${total.toLocaleString('en-US')} bytes)`);
      throw new HttpError(413, {
        error: 'payload_too_large',
        message: `Request body exceeds the ${MAX_BODY_BYTES.toLocaleString('en-US')} byte limit.`,
        hint: 'Split the request or reduce the payload size.',
      });
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    // Return sentinel so callers can distinguish 'no body' from 'bad JSON' (fix #13).
    return { _parseError: true, message: 'invalid JSON' };
  }
}
