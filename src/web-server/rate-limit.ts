/**
 * Simple in-memory rate limiter for auth endpoints.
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
