/**
 * JWT operations and authentication middleware for the hosted `afk serve` surface.
 *
 * When `AFK_JWT_SECRET` is set, incoming requests may carry a JWT in
 * `Authorization: Bearer <token>`. The middleware tries JWT verification first
 * and falls back to bearer-token equality, so existing local `afk web` clients
 * are unaffected.
 *
 * @module web-server/auth-jwt
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { bearerFromHeader } from './auth.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface JwtPayload {
  sub: string;
  email: string;
  iss: string;
  iat: number;
  exp: number;
}

export interface AuthResult {
  authenticated: boolean;
  userId?: string;
}

// ---------------------------------------------------------------------------
// Token operations
// ---------------------------------------------------------------------------

const JWT_ISSUER = 'agent-afk';
const ACCESS_TOKEN_TTL_S = 3600; // 1 hour

/**
 * Sign a short-lived access token (1h) for the given user.
 */
export function signAccessToken(userId: string, email: string, secret: string): string {
  return jwt.sign({ sub: userId, email }, secret, {
    expiresIn: ACCESS_TOKEN_TTL_S,
    issuer: JWT_ISSUER,
  });
}

/**
 * Generate a random opaque refresh token (64 hex bytes = 128 chars).
 */
export function signRefreshToken(): string {
  return randomBytes(64).toString('hex');
}

/**
 * Verify a JWT and return its decoded payload, or null on any error
 * (expired, bad signature, malformed, etc.).
 */
export function verifyAccessToken(token: string, secret: string): JwtPayload | null {
  try {
    const decoded = jwt.verify(token, secret, { issuer: JWT_ISSUER });
    if (typeof decoded === 'object' && decoded !== null && 'sub' in decoded) {
      return decoded as JwtPayload;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Convenience wrapper: extract userId from a JWT, or undefined on failure.
 */
export function extractJwtUserId(token: string, secret: string): string | undefined {
  const payload = verifyAccessToken(token, secret);
  return payload?.sub;
}

/**
 * Returns true when `token` looks like a JWT (three dot-separated parts).
 *
 * Used as a format guard: a token that is structurally JWT-shaped but fails
 * verification should not fall through to bearer-token equality — that would
 * allow an identity bypass where an attacker crafts a JWT with an arbitrary
 * sub claim and exploits the bearer path as a fallback. Both `authenticateRequest`
 * and the WS upgrade handler apply this guard after a failed JWT verification.
 */
export function isJwtShaped(token: string): boolean {
  return token.includes('.') && token.split('.').length === 3;
}

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

/**
 * Returns true when JWT auth is enabled (AFK_JWT_SECRET is set and non-empty).
 */
export function isJwtAuthEnabled(): boolean {
  const secret = env.AFK_JWT_SECRET;
  return typeof secret === 'string' && secret.length > 0;
}

/**
 * Authenticate an incoming request against either a JWT (preferred when
 * `jwtSecret` is set) or the static bearer token.
 *
 * Authentication order:
 *   1. If `jwtSecret` is set, extract the `Authorization: Bearer <token>` value
 *      and try JWT verification. On success, return the userId from the JWT `sub`.
 *   2. Fall back to constant-time bearer-token equality (existing behaviour).
 *
 * This keeps the local `afk web` path unchanged: when `jwtSecret` is undefined,
 * only step 2 runs and the behaviour is identical to the pre-JWT server.
 *
 * @param authHeader  - Raw `Authorization` header value (may be undefined).
 * @param bearerToken - The server's static bearer token (always present).
 * @param jwtSecret   - JWT signing secret; undefined when JWT auth is disabled.
 */
export function authenticateRequest(
  authHeader: string | undefined,
  bearerToken: string,
  jwtSecret: string | undefined,
): AuthResult {
  // Use bearerFromHeader (case-insensitive) instead of manual prefix strip (fix #4).
  const provided = bearerFromHeader(authHeader) ?? '';

  // ── JWT path (hosted mode) ─────────────────────────────────────────────
  if (jwtSecret && provided.length > 0) {
    const payload = verifyAccessToken(provided, jwtSecret);
    if (payload !== null) {
      return { authenticated: true, userId: payload.sub };
    }
  }

  // ── JWT format guard (R1.9) ───────────────────────────────────────────
  // A token that looks like a JWT but failed verification should not
  // fall through to bearer comparison — reject to prevent identity bypass.
  if (jwtSecret && isJwtShaped(provided)) {
    return { authenticated: false };
  }

  // ── Bearer-token fallback (local mode + backward compat) ─────────────
  // Constant-time compare to avoid timing attacks.
  const tokenBuf = Buffer.from(bearerToken, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (
    tokenBuf.length > 0 &&
    providedBuf.length === tokenBuf.length &&
    timingSafeEqual(tokenBuf, providedBuf)
  ) {
    return { authenticated: true };
  }

  return { authenticated: false };
}
