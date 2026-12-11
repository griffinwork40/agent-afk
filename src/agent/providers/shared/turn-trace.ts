/**
 * Witness-layer bracket around one provider turn: `loop_start` on entry,
 * `interrupt_halt` + `loop_end` on every exit path, and the
 * interrupt-timestamp bookkeeping the halt-latency measurement needs.
 *
 * Shared by both providers — promoted from `anthropic-direct/loop/turn-trace.ts`
 * after confirming `openai-compatible/query.ts`'s inline equivalent (its own
 * comments describe it as mirroring this one) has no anthropic-SDK-specific
 * coupling and only one behavioral parameter: the `provider` label stamped on
 * the `interrupt_halt` metadata, which each caller now passes explicitly.
 *
 * Contract: this owns a lifetime that belongs to NO single loop phase. The
 * abort listener can fire during any phase (or before the loop starts), and its
 * timestamp is read only at teardown. Grouping it with the round-scoped or
 * turn-scoped tallies would misrepresent when it changes.
 *
 * Every emit is fire-and-forget: a broken or slow trace writer must never stall
 * tool dispatch, nor an already-returning turn.
 *
 * @module agent/providers/shared/turn-trace
 */

import type { TraceSink } from '../../trace/index.js';
import { emitSessionPhase } from '../../trace/emit.js';
import type { TurnProvenance } from '../../turn-provenance.js';

/**
 * Brackets a turn with its witness events. Construct at loop entry (which emits
 * `loop_start`), call {@link finish} from the loop's `finally`.
 */
export class TurnTrace {
  private interruptedAt: number | null;
  /**
   * Cumulative milliseconds spent inside elicitation and approval calls
   * (`ask_question`, `exit_plan_mode`, `clipboard` confirmation) during this
   * turn. Accumulated by {@link addAwaitingUser}; reported on `loop_end`.
   */
  private _awaitingUserMs = 0;
  /**
   * Cumulative milliseconds parked inside operator-pause or provider-backoff
   * calls during this turn. Accumulated by {@link addPaused}; reported on
   * `loop_end`.
   */
  private _pausedMs = 0;

  /**
   * @param signal        - The turn's abort signal. Watched for the ESC soft-stop.
   * @param traceWriter   - Absent on a no-trace session; every method no-ops safely.
   * @param provider      - Stamped onto the `interrupt_halt` metadata so the two
   *                        providers' halt-latency events stay distinguishable.
   * @param turnProvenance - Optional per-turn origin (issue #2906, PR A). When
   *                        supplied, emitted alongside `loop_start` so trace
   *                        consumers can answer "what started this turn?" without
   *                        inspecting injected text. Data only; no behaviour change.
   */
  constructor(
    private readonly signal: AbortSignal,
    private readonly traceWriter: TraceSink | undefined,
    private readonly provider: 'anthropic-direct' | 'openai-compatible',
    turnProvenance?: TurnProvenance,
  ) {
    // Invariant: emit order matches the pre-split loop prologue — `loop_start`
    // is the first witness event of the turn, and the interrupt listener is
    // registered after it. Both are synchronous with respect to each other
    // (the emit is fire-and-forget, and neither statement awaits), so no abort
    // can land between them — this ordering is about keeping the trace stream
    // byte-comparable with pre-split sessions, not correctness.

    // Mark loop entry once for this turn. Include turnProvenance when available
    // (issue #2906, PR A — data only).
    void emitSessionPhase(traceWriter, {
      phase: 'loop_start',
      ...(turnProvenance !== undefined ? { turnProvenance } : {}),
    });

    // Interrupt→halt latency instrumentation. Stamp the instant the turn signal
    // fires so `finish()` can report ESC→terminal wall-clock in the
    // `interrupt_halt` phase — the field-visible proof the ESC-lag fix keeps the
    // halt within an event-loop turn. A single long-lived listener (not
    // per-event) records the time at most once; `{ once: true }` plus the
    // null-guard make it idempotent. Registered only when a writer is present so
    // a no-trace session pays nothing.
    this.interruptedAt = signal.aborted ? Date.now() : null;
    if (traceWriter && !signal.aborted) {
      signal.addEventListener('abort', this.onInterrupt, { once: true });
    }
  }

  // Bound field, not a method, so add/removeEventListener see one identity.
  private readonly onInterrupt = (): void => {
    if (this.interruptedAt === null) this.interruptedAt = Date.now();
  };

  /**
   * Accumulate time spent waiting for a human response (elicitation /
   * approval calls). Call once per elicitation with the wall-clock duration
   * of that call in milliseconds.
   */
  addAwaitingUser(ms: number): void {
    if (ms > 0) this._awaitingUserMs += ms;
  }

  /**
   * Accumulate time spent in an operator-pause or provider-backoff park.
   * Call once per park with the wall-clock duration in milliseconds.
   */
  addPaused(ms: number): void {
    if (ms > 0) this._pausedMs += ms;
  }

  /**
   * Tear down the listener and emit the closing phases. Called from the
   * generator's `finally`, so it covers every exit path — abort, error, clean
   * end-of-turn, capped — without per-site annotation.
   *
   * `interrupt_halt` is emitted ONLY when this turn ended because of an ESC
   * soft-stop (`interrupt()` aborts with reason `'interrupted'`). Every abort
   * exit yields its terminal `turn.completed` immediately before the generator
   * returns into the `finally`, so `Date.now()` here is that terminal instant
   * while `interruptedAt` is when the signal fired. A session `close()` (reason
   * `'closed'`) and a clean/error/capped end are all excluded — the former is
   * not a halt-latency event, the latter never aborted the signal.
   *
   * @param turnElapsedMs - Whole-turn wall clock, for the `loop_end` duration.
   */
  finish(turnElapsedMs: number): void {
    this.signal.removeEventListener('abort', this.onInterrupt);

    if (this.interruptedAt !== null && this.signal.reason === 'interrupted') {
      void emitSessionPhase(this.traceWriter, {
        phase: 'interrupt_halt',
        durationMs: Date.now() - this.interruptedAt,
        metadata: { provider: this.provider },
      });
    }

    // Emit loop_end regardless of which exit path fired.
    void emitSessionPhase(this.traceWriter, {
      phase: 'loop_end',
      durationMs: turnElapsedMs,
      ...(this._awaitingUserMs > 0 ? { awaitingUserMs: this._awaitingUserMs } : {}),
      ...(this._pausedMs > 0 ? { pausedMs: this._pausedMs } : {}),
    });
  }
}
