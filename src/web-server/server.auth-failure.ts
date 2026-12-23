/**
 * Failed-auth rejection helper and tuning options.
 *
 * Extracted from server.ts to keep dispatch() under the 200-line ceiling.
 */
import type { ServerResponse } from 'node:http';
import type { FailedAuthLimiter } from './rate-limit.js';
import { sendJson } from './routes.js';

/**
 * Failed-auth limiter tuning. Test-only fields; not for production use.
 * Defaults: windowMs = 60 000, maxFailures = 20.
 */
export interface FailedAuthOptions {
  /** Override the failed-auth limiter window (ms). Defaults to 60 000. */
  failedAuthWindow?: number;
  /** Override the failed-auth limiter max failures per window. Defaults to 20. */
  failedAuthMax?: number;
}

export function rejectFailedAuth(
  res: ServerResponse,
  ip: string,
  failedAuthLimiter: FailedAuthLimiter | undefined,
): true {
  if (failedAuthLimiter && !failedAuthLimiter.recordFailure(ip)) {
    const retryAfterMs = failedAuthLimiter.retryAfterMs(ip);
    const retryAfterSecs = Math.ceil(retryAfterMs / 1000);
    res.setHeader('Retry-After', String(retryAfterSecs));
    sendJson(res, 429, { error: 'rate_limited', message: 'Too many failed auth attempts. Try again later.', retryAfterMs });
  } else {
    sendJson(res, 401, { error: 'unauthorized', message: 'missing or invalid bearer token' });
  }
  return true;
}
