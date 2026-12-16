/**
 * Tests for src/web-server/auth-jwt.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock env before importing the module under test
// ---------------------------------------------------------------------------

let mockJwtSecret: string | undefined = undefined;

vi.mock('../config/env.js', () => ({
  env: new Proxy({} as Record<string, string | undefined>, {
    get(_target, prop: string) {
      if (prop === 'AFK_JWT_SECRET') return mockJwtSecret;
      return undefined;
    },
  }),
}));

import {
  signAccessToken,
  verifyAccessToken,
  signRefreshToken,
  authenticateRequest,
  isJwtAuthEnabled,
  extractJwtUserId,
  isJwtShaped,
} from './auth-jwt.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SECRET = 'test-secret-at-least-32-chars-long';
const USER_ID = 'user-abc-123';
const EMAIL = 'test@example.com';

// ---------------------------------------------------------------------------
// signAccessToken
// ---------------------------------------------------------------------------

describe('signAccessToken', () => {
  it('returns a non-empty string', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(0);
  });

  it('looks like a JWT (three dot-separated parts)', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(token.split('.').length).toBe(3);
  });

  it('is verifiable with the same secret', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    const payload = verifyAccessToken(token, SECRET);
    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe(USER_ID);
    expect(payload?.email).toBe(EMAIL);
  });

  it('is NOT verifiable with a different secret', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(verifyAccessToken(token, 'wrong-secret')).toBeNull();
  });

  it('two calls produce different tokens (iat jitter)', async () => {
    // Add a tiny delay so iat differs between the two
    const t1 = signAccessToken(USER_ID, EMAIL, SECRET);
    await new Promise((r) => setTimeout(r, 1100));
    const t2 = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(t1).not.toBe(t2);
  });
});

// ---------------------------------------------------------------------------
// verifyAccessToken
// ---------------------------------------------------------------------------

describe('verifyAccessToken', () => {
  it('returns payload for a valid token', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    const payload = verifyAccessToken(token, SECRET);
    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe(USER_ID);
    expect(payload?.email).toBe(EMAIL);
    expect(payload?.iss).toBe('agent-afk');
  });

  it('returns null for a malformed token', () => {
    expect(verifyAccessToken('not.a.jwt', SECRET)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(verifyAccessToken('', SECRET)).toBeNull();
  });

  it('returns null when the secret is wrong', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(verifyAccessToken(token, 'bad-secret')).toBeNull();
  });

  it('returns null for a completely random string', () => {
    expect(verifyAccessToken('abc123garbage', SECRET)).toBeNull();
  });

  it('returns null for an expired token', async () => {
    // Sign with 1-second TTL and wait for it to expire
    const { default: jwt } = await import('jsonwebtoken');
    const token = jwt.sign(
      { sub: USER_ID, email: EMAIL },
      SECRET,
      { expiresIn: 1, issuer: 'agent-afk' },
    );
    await new Promise((r) => setTimeout(r, 1100));
    expect(verifyAccessToken(token, SECRET)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// signRefreshToken
// ---------------------------------------------------------------------------

describe('signRefreshToken', () => {
  it('returns a 128-character hex string', () => {
    const token = signRefreshToken();
    expect(token).toMatch(/^[0-9a-f]{128}$/);
  });

  it('is unique across calls', () => {
    const tokens = new Set(Array.from({ length: 10 }, () => signRefreshToken()));
    expect(tokens.size).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// isJwtAuthEnabled
// ---------------------------------------------------------------------------

describe('isJwtAuthEnabled', () => {
  beforeEach(() => {
    mockJwtSecret = undefined;
  });

  it('returns false when AFK_JWT_SECRET is undefined', () => {
    mockJwtSecret = undefined;
    expect(isJwtAuthEnabled()).toBe(false);
  });

  it('returns false when AFK_JWT_SECRET is empty string', () => {
    mockJwtSecret = '';
    expect(isJwtAuthEnabled()).toBe(false);
  });

  it('returns true when AFK_JWT_SECRET has a value', () => {
    mockJwtSecret = 'some-secret';
    expect(isJwtAuthEnabled()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// extractJwtUserId
// ---------------------------------------------------------------------------

describe('extractJwtUserId', () => {
  it('returns the userId (sub) from a valid token', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(extractJwtUserId(token, SECRET)).toBe(USER_ID);
  });

  it('returns undefined for an invalid token', () => {
    expect(extractJwtUserId('bad.token.here', SECRET)).toBeUndefined();
  });

  it('returns undefined when the secret does not match', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(extractJwtUserId(token, 'wrong')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// authenticateRequest
// ---------------------------------------------------------------------------

describe('authenticateRequest — JWT path', () => {
  it('accepts a valid JWT and returns userId', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    const result = authenticateRequest(`Bearer ${token}`, 'static-token', SECRET);
    expect(result.authenticated).toBe(true);
    expect(result.userId).toBe(USER_ID);
  });

  it('rejects JWT without Bearer prefix (fix #4: bearerFromHeader is strict)', () => {
    // bearerFromHeader requires the 'Bearer ' prefix (case-insensitive).
    // A raw JWT sent as the Authorization header value without the prefix is rejected.
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    const result = authenticateRequest(token, 'static-token', SECRET);
    expect(result.authenticated).toBe(false);
  });

  it('falls through to bearer check when JWT is invalid', () => {
    const result = authenticateRequest('Bearer bad.jwt.here', 'static-token', SECRET);
    expect(result.authenticated).toBe(false);
  });
});

describe('authenticateRequest — bearer-token fallback', () => {
  const BEARER = 'a'.repeat(64);

  it('accepts the exact static bearer token', () => {
    const result = authenticateRequest(`Bearer ${BEARER}`, BEARER, undefined);
    expect(result.authenticated).toBe(true);
    expect(result.userId).toBeUndefined();
  });

  it('rejects a wrong bearer token', () => {
    const result = authenticateRequest(`Bearer ${'b'.repeat(64)}`, BEARER, undefined);
    expect(result.authenticated).toBe(false);
  });

  it('rejects a bearer token that is too short (timing-safe: no throw)', () => {
    expect(() =>
      authenticateRequest('Bearer short', BEARER, undefined),
    ).not.toThrow();
    const result = authenticateRequest('Bearer short', BEARER, undefined);
    expect(result.authenticated).toBe(false);
  });

  it('rejects a missing Authorization header', () => {
    const result = authenticateRequest(undefined, BEARER, undefined);
    expect(result.authenticated).toBe(false);
  });

  it('rejects an empty Authorization header', () => {
    const result = authenticateRequest('', BEARER, undefined);
    expect(result.authenticated).toBe(false);
  });
});

describe('authenticateRequest — jwtSecret undefined skips JWT path', () => {
  it('falls straight to bearer check when jwtSecret is undefined', () => {
    const BEARER = 'z'.repeat(64);
    const result = authenticateRequest(`Bearer ${BEARER}`, BEARER, undefined);
    expect(result.authenticated).toBe(true);
    expect(result.userId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// isJwtShaped
// ---------------------------------------------------------------------------

describe('isJwtShaped', () => {
  it('returns true for a three-part dot-separated string', () => {
    expect(isJwtShaped('header.payload.sig')).toBe(true);
  });

  it('returns true for a real JWT', () => {
    const token = signAccessToken(USER_ID, EMAIL, SECRET);
    expect(isJwtShaped(token)).toBe(true);
  });

  it('returns false for a plain bearer token (no dots)', () => {
    expect(isJwtShaped('a'.repeat(64))).toBe(false);
  });

  it('returns false for a two-part string', () => {
    expect(isJwtShaped('header.payload')).toBe(false);
  });

  it('returns false for a four-part string', () => {
    expect(isJwtShaped('a.b.c.d')).toBe(false);
  });

  it('returns false for an empty string', () => {
    expect(isJwtShaped('')).toBe(false);
  });
});
