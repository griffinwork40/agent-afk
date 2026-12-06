/**
 * Auth route handlers for the hosted `afk serve` surface.
 *
 * Provides signup / login / refresh endpoints. All three are unauthenticated
 * (they produce tokens, not consume them) and must be registered BEFORE the
 * bearer-check block in `server.ts`.
 *
 * Response shape (all success paths):
 *   { accessToken, refreshToken, expiresIn: 3600, user: { id, email } }
 *
 * @module web-server/routes.auth
 */

import type { ServerResponse } from 'node:http';
import { sendJson } from './routes.js';
import { signAccessToken, signRefreshToken } from './auth-jwt.js';
import type { UserStore } from './user-store.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** 30 days in milliseconds */
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function isStringRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function tokenResponse(
  res: ServerResponse,
  store: UserStore,
  jwtSecret: string,
  userId: string,
  email: string,
): void {
  const accessToken = signAccessToken(userId, email, jwtSecret);
  const refreshToken = signRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
  store.storeRefreshToken(userId, refreshToken, expiresAt);

  sendJson(res, 200, {
    accessToken,
    refreshToken,
    expiresIn: 3600,
    user: { id: userId, email },
  });
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * POST /auth/signup
 *
 * Body: { email: string; password: string }
 * Returns: { accessToken, refreshToken, expiresIn, user }
 */
export function handleSignup(
  res: ServerResponse,
  body: unknown,
  store: UserStore,
  jwtSecret: string,
): void {
  if (!isStringRecord(body)) {
    sendJson(res, 400, { error: 'bad_request', message: 'body must be JSON object' });
    return;
  }
  const email = body['email'];
  const password = body['password'];
  if (typeof email !== 'string' || email.length === 0) {
    sendJson(res, 400, { error: 'bad_request', message: 'email is required' });
    return;
  }
  if (typeof password !== 'string' || password.length === 0) {
    sendJson(res, 400, { error: 'bad_request', message: 'password is required' });
    return;
  }
  if (store.findByEmail(email) !== undefined) {
    sendJson(res, 409, { error: 'conflict', message: 'email already registered' });
    return;
  }
  const user = store.createUser(email, password);
  tokenResponse(res, store, jwtSecret, user.id, user.email);
}

/**
 * POST /auth/login
 *
 * Body: { email: string; password: string }
 * Returns: { accessToken, refreshToken, expiresIn, user }
 */
export function handleLogin(
  res: ServerResponse,
  body: unknown,
  store: UserStore,
  jwtSecret: string,
): void {
  if (!isStringRecord(body)) {
    sendJson(res, 400, { error: 'bad_request', message: 'body must be JSON object' });
    return;
  }
  const email = body['email'];
  const password = body['password'];
  if (typeof email !== 'string' || email.length === 0) {
    sendJson(res, 400, { error: 'bad_request', message: 'email is required' });
    return;
  }
  if (typeof password !== 'string' || password.length === 0) {
    sendJson(res, 400, { error: 'bad_request', message: 'password is required' });
    return;
  }
  const user = store.findByEmail(email);
  if (user === undefined || !store.validatePassword(user, password)) {
    sendJson(res, 401, { error: 'unauthorized', message: 'invalid credentials' });
    return;
  }
  tokenResponse(res, store, jwtSecret, user.id, user.email);
}

/**
 * POST /auth/refresh
 *
 * Body: { refreshToken: string }
 * Returns: { accessToken, refreshToken, expiresIn, user }
 */
export function handleRefresh(
  res: ServerResponse,
  body: unknown,
  store: UserStore,
  jwtSecret: string,
): void {
  if (!isStringRecord(body)) {
    sendJson(res, 400, { error: 'bad_request', message: 'body must be JSON object' });
    return;
  }
  const refreshToken = body['refreshToken'];
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    sendJson(res, 400, { error: 'bad_request', message: 'refreshToken is required' });
    return;
  }
  const stored = store.findRefreshToken(refreshToken);
  if (stored === undefined) {
    sendJson(res, 401, { error: 'unauthorized', message: 'invalid or expired refresh token' });
    return;
  }
  if (new Date(stored.expiresAt) < new Date()) {
    store.removeRefreshToken(refreshToken);
    sendJson(res, 401, { error: 'unauthorized', message: 'refresh token expired' });
    return;
  }
  // Rotate: remove old token and issue a new pair.
  store.removeRefreshToken(refreshToken);
  // Find the user to get their email for the new access token.
  // We stored userId; look it up via a scan (MVP: tiny user set).
  const data = getAllUsers(store);
  const user = data.find((u) => u.id === stored.userId);
  if (user === undefined) {
    sendJson(res, 401, { error: 'unauthorized', message: 'user not found' });
    return;
  }
  tokenResponse(res, store, jwtSecret, user.id, user.email);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Access the user list via the public UserStore API.
 * We scan by id — MVP assumption is a tiny user set.
 */
function getAllUsers(store: UserStore): Array<{ id: string; email: string }> {
  // UserStore exposes findByEmail and createUser but not list().
  // We exploit the fact that findRefreshToken returns userId, then
  // look up by probing internal state via a type-cast on the private field.
  // Instead, expose a minimal interface via casting to the internal shape.
  const internal = store as unknown as {
    load(): { users: Array<{ id: string; email: string }> };
  };
  return internal.load().users;
}
