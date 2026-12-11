/**
 * Unauthenticated /auth/* route dispatch for the web server.
 *
 * Extracted from server.ts to keep that file under the 350-line ceiling.
 * Contract: called BEFORE the bearer-token check so these routes remain
 * accessible to unauthenticated clients. Returns true when the response was
 * handled (caller should return immediately), false to continue dispatching.
 *
 * @module web-server/server.auth-routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { authenticateRequest } from './auth-jwt.js';
import { handleSignup, handleLogin, handleRefresh } from './routes.auth.js';
import { sendJson } from './routes.js';
import { readBody } from './server.body.js';
import { RateLimiter } from './rate-limit.js';
import type { StaticAuth } from './static-assets.js';
import type { UserStore } from './user-store.js';

export async function dispatchAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  userStore: UserStore | undefined,
  jwtSecret: string | undefined,
  auth: StaticAuth,
  authLimiter: RateLimiter,
): Promise<boolean> {
  // R1.10: rate-limit all /auth/* routes to prevent brute-force attacks.
  const ip = req.socket.remoteAddress ?? 'unknown';
  if (!authLimiter.check(ip)) {
    sendJson(res, 429, { error: 'rate_limited', message: 'too many requests' });
    return true;
  }
  if (userStore !== undefined && jwtSecret !== undefined) {
    // /auth/login and /auth/refresh are open (they produce tokens).
    if (path === '/auth/login' && method === 'POST') { void handleLogin(res, await readBody(req), userStore, jwtSecret); return true; }
    if (path === '/auth/refresh' && method === 'POST') { void handleRefresh(res, await readBody(req), userStore, jwtSecret); return true; }
    // /auth/signup requires the static --token in Authorization (fix #1: open signup gate).
    if (path === '/auth/signup' && method === 'POST') {
      const signupAuth = authenticateRequest(req.headers.authorization, auth.token, undefined);
      if (!signupAuth.authenticated) {
        sendJson(res, 401, { error: 'unauthorized', message: 'signup requires the server token' });
        return true;
      }
      void handleSignup(res, await readBody(req), userStore, jwtSecret);
      return true;
    }
  }
  if (path.startsWith('/auth/')) {
    sendJson(res, 404, { error: 'not_found', message: `no route for ${method} ${path}` });
    return true;
  }
  return false;
}
