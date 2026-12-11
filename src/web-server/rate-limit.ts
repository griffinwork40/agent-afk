/**
 * Simple in-memory rate limiter for auth endpoints.
 * Sliding window, keyed by IP. No external dependency.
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

  private prune(): void {
    const now = Date.now();
    for (const [ip, entry] of this.store) {
      if (now - entry.windowStart > this.windowMs) this.store.delete(ip);
    }
  }

  stop(): void { clearInterval(this.cleanupTimer); }
}
