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

async function tokenResponse(
  res: ServerResponse,
  store: UserStore,
  jwtSecret: string,
  userId: string,
  email: string,
): Promise<void> {
  const accessToken = signAccessToken(userId, email, jwtSecret);
  const refreshToken = signRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
  await store.storeRefreshToken(userId, refreshToken, expiresAt);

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
export async function handleSignup(
  res: ServerResponse,
  body: unknown,
  store: UserStore,
  jwtSecret: string,
): Promise<void> {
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
  // Minimum password length — signup only (fix #12).
  if (password.length < 8) {
    sendJson(res, 400, { error: 'bad_request', message: 'password must be at least 8 characters' });
    return;
  }
  if (store.findByEmail(email) !== undefined) {
    sendJson(res, 409, { error: 'conflict', message: 'email already registered' });
    return;
  }
  const user = await store.createUser(email, password);
  await tokenResponse(res, store, jwtSecret, user.id, user.email);
}

/**
 * POST /auth/login
 *
 * Body: { email: string; password: string }
 * Returns: { accessToken, refreshToken, expiresIn, user }
 */
export async function handleLogin(
  res: ServerResponse,
  body: unknown,
  store: UserStore,
  jwtSecret: string,
): Promise<void> {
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
  await tokenResponse(res, store, jwtSecret, user.id, user.email);
}

/**
 * POST /auth/refresh
 *
 * Body: { refreshToken: string }
 * Returns: { accessToken, refreshToken, expiresIn, user }
 */
export async function handleRefresh(
  res: ServerResponse,
  body: unknown,
  store: UserStore,
  jwtSecret: string,
): Promise<void> {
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
    await store.removeRefreshToken(refreshToken);
    sendJson(res, 401, { error: 'unauthorized', message: 'refresh token expired' });
    return;
  }
  // Find user BEFORE rotating so we never drop the old token without a replacement.
  const user = store.findById(stored.userId);
  if (user === undefined) {
    await store.removeRefreshToken(refreshToken);
    sendJson(res, 401, { error: 'unauthorized', message: 'user not found' });
    return;
  }
  // Atomic rotate: new token stored before old is removed (fix #5).
  const newRefreshToken = signRefreshToken();
  const newExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
  await store.rotateRefreshToken(refreshToken, user.id, newRefreshToken, newExpiresAt);
  const accessToken = signAccessToken(user.id, user.email, jwtSecret);
  sendJson(res, 200, {
    accessToken,
    refreshToken: newRefreshToken,
    expiresIn: 3600,
    user: { id: user.id, email: user.email },
  });
}
