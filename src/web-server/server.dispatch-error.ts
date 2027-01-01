/**
 * Maps an error thrown out of `dispatch()` to an HTTP response.
 *
 * Extracted from server.ts to keep that file under the 350-line ceiling.
 */
import type { ServerResponse } from 'node:http';
import { HttpError, RequestAbortedError } from './http-error.js';
import { sendJson } from './routes.js';

export function sendDispatchError(res: ServerResponse, err: unknown): void {
  if (err instanceof RequestAbortedError) {
    // Socket was destroyed during drain — the client already got ECONNRESET.
    // End the response object so Node can reclaim it, but do not write anything.
    if (!res.writableEnded) res.end();
    return;
  }
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  if (err instanceof HttpError) {
    sendJson(res, err.status, err.envelope);
    return;
  }
  // Never reflect internal error details to the browser — log server-side only.
  console.error('[web] unhandled dispatch error:', err);
  sendJson(res, 500, {
    error: 'internal',
    message: 'An unexpected error occurred. Check the server log for details.',
  });
}
