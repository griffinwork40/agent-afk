/**
 * Tracks fire-and-forget handoff fs sweeps so a `stop()` can drain them
 * before resolving (#3925). Only short fs-maintenance promises belong here:
 * NEVER track an agent session run, or stop() waits for the whole task.
 *
 * @module agent/daemon/pending-work
 */

export class PendingWork {
  private readonly pending = new Set<Promise<unknown>>();

  track(p: Promise<unknown>): void {
    this.pending.add(p);
    void p.catch(() => undefined).finally(() => this.pending.delete(p));
  }

  /** Resolve once every tracked promise (including ones added meanwhile) settles. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }
}
