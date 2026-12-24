/**
 * Simple in-memory rate limiter for auth endpoints and failed-auth attempts.
 * Fixed-window, keyed by IP. No external dependency.
 *
 * Contract: fixed-window boundary burst — up to 2× maxRequests may be served
 * in a short interval when requests straddle a window boundary (e.g. 10 at the
 * end of one window + 10 at the start of the next). This is acceptable for
 * low-volume auth endpoints. A sliding-log or token-bucket approach would
 * distribute the allowance more evenly but adds complexity; switch if the burst
 * becomes a practical concern.
 */
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_REQUESTS = 10;

interface Entry { count: number; windowStart: number; }

export class RateLimiter {
  private readonly store = new Map<string, Entry>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  constructor(windowMs = DEFAULT_WINDOW_MS, maxRequests = DEFAULT_MAX_REQUESTS) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.cleanupTimer = setInterval(() => this.prune(), this.windowMs);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  check(ip: string): boolean {
    const now = Date.now();
    const entry = this.store.get(ip);
    if (!entry || now - entry.windowStart > this.windowMs) {
      this.store.set(ip, { count: 1, windowStart: now });
      return true; // allowed
    }
    entry.count++;
    return entry.count <= this.maxRequests;
  }

  /**
   * Milliseconds until the current fixed window resets for `ip`.
   * Returns 0 when no entry exists (not rate-limited) or when the window
   * has already expired. Safe to call after a failed `check()`.
   */
  retryAfterMs(ip: string): number {
    const now = Date.now();
    const entry = this.store.get(ip);
    if (!entry) return 0;
    const remaining = this.windowMs - (now - entry.windowStart);
    return remaining > 0 ? remaining : 0;
  }

  private prune(): void {
    const now = Date.now();
    for (const [ip, entry] of this.store) {
      if (now - entry.windowStart > this.windowMs) this.store.delete(ip);
    }
  }

  stop(): void { clearInterval(this.cleanupTimer); }
}

/**
 * Per-IP limiter for FAILED bearer/JWT authentication attempts on /api/* and /ws.
 *
 * Counts only failures (never successful auth), so legitimate high-volume API
 * traffic is unaffected. Threshold is intentionally higher than the login
 * limiter (20 vs 10) to avoid tripping on quick token rotation, while still
 * bounding brute-force attempts against a weak --token or AFK_WEB_TOKEN.
 *
 * Shared between the HTTP dispatch path (server.ts) and the WebSocket upgrade
 * path (ws-transport.ts) so a single attacker cannot split attempts across
 * transports to stay under each individual threshold.
 *
 * Usage:
 *   if (failedAuthLimiter.isBlocked(ip)) // respond 429 before checking credentials
 *   ...on auth failure:
 *   if (!failedAuthLimiter.recordFailure(ip)) // respond 429, include Retry-After
 */
const FAILED_AUTH_WINDOW_MS = 60_000;
const FAILED_AUTH_MAX_FAILURES = 20;

export class FailedAuthLimiter {
  private readonly store = new Map<string, Entry>();
  private readonly windowMs: number;
  private readonly maxFailures: number;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  constructor(windowMs = FAILED_AUTH_WINDOW_MS, maxFailures = FAILED_AUTH_MAX_FAILURES) {
    this.windowMs = windowMs;
    this.maxFailures = maxFailures;
    this.cleanupTimer = setInterval(() => this.prune(), this.windowMs);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  /**
   * Record one failed auth attempt for `ip`.
   * Returns true when the attempt is within the threshold (allow the 401 through).
   * Returns false when the threshold is exceeded (caller should return 429).
   */
  recordFailure(ip: string): boolean {
    const now = Date.now();
    const entry = this.store.get(ip);
    if (!entry || now - entry.windowStart > this.windowMs) {
      this.store.set(ip, { count: 1, windowStart: now });
      return true;
    }
    entry.count++;
    return entry.count <= this.maxFailures;
  }

  /**
   * True when `ip` has already spent its failed-auth budget in the current
   * window. Callers check this BEFORE evaluating credentials so a locked-out
   * client gets 429 even with a correct token (no 429-vs-200 oracle).
   */
  isBlocked(ip: string): boolean {
    const entry = this.store.get(ip);
    if (!entry || Date.now() - entry.windowStart > this.windowMs) return false;
    return entry.count >= this.maxFailures;
  }

  /** Milliseconds until the window resets for `ip`. 0 when not rate-limited. */
  retryAfterMs(ip: string): number {
    const now = Date.now();
    const entry = this.store.get(ip);
    if (!entry) return 0;
    const remaining = this.windowMs - (now - entry.windowStart);
    return remaining > 0 ? remaining : 0;
  }

  private prune(): void {
    const now = Date.now();
    for (const [ip, entry] of this.store) {
      if (now - entry.windowStart > this.windowMs) this.store.delete(ip);
    }
  }

  stop(): void { clearInterval(this.cleanupTimer); }
}
