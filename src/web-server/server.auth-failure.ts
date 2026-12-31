/**
 * Failed-auth rejection helper and tuning options.
 *
 * Extracted from server.ts to keep dispatch() under the 200-line ceiling.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { retryAfterSeconds, type FailedAuthLimiter } from './rate-limit.js';
import { authenticateRequest, type AuthResult } from './auth-jwt.js';
import { header, sendJson } from './routes.js';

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

function sendLockedOut(res: ServerResponse, retryAfterMs: number): void {
  res.setHeader('Retry-After', String(retryAfterSeconds(retryAfterMs)));
  sendJson(res, 429, { error: 'rate_limited', message: 'Too many failed auth attempts. Try again later.', retryAfterMs });
}

/**
 * Authenticate an /api/* request against the failed-auth budget.
 *
 * The budget is checked BEFORE the credential is evaluated: once an IP is
 * locked out every request gets 429, correct token or not, so the response
 * cannot be used as a 429-vs-200 oracle to keep guessing. Returns the
 * AuthResult on success, or undefined after a 401/429 has been sent.
 */
export function authenticateWithBudget(
  req: IncomingMessage,
  res: ServerResponse,
  bearerToken: string,
  jwtSecret: string | undefined,
  failedAuthLimiter: FailedAuthLimiter | undefined,
): AuthResult | undefined {
  // Real connections always have a remoteAddress; 'unknown' is a fallback for
  // synthetic/test requests. All address-less requests share one bucket and can
  // lock each other out, but that is acceptable: real clients are unaffected.
  const ip = req.socket?.remoteAddress ?? 'unknown';
  if (failedAuthLimiter?.isBlocked(ip)) {
    sendLockedOut(res, failedAuthLimiter.retryAfterMs(ip));
    return undefined;
  }
  const authResult = authenticateRequest(header(req, 'authorization'), bearerToken, jwtSecret);
  if (authResult.authenticated) return authResult;
  rejectFailedAuth(res, ip, failedAuthLimiter);
  return undefined;
}

export function rejectFailedAuth(
  res: ServerResponse,
  ip: string,
  failedAuthLimiter: FailedAuthLimiter | undefined,
): true {
  if (failedAuthLimiter && !failedAuthLimiter.recordFailure(ip)) {
    sendLockedOut(res, failedAuthLimiter.retryAfterMs(ip));
  } else {
    sendJson(res, 401, { error: 'unauthorized', message: 'missing or invalid bearer token' });
  }
  return true;
}
