/**
 * Plan-mode-exit state machine, extracted from {@link AgentSession}.
 *
 * Owns the small cluster of state that survives from a mid-turn model-callable
 * `exit_plan_mode` tool call to the post-turn REPL boundary: the pending
 * implement-turn seed and the captured pre-plan permission mode to restore.
 * Pure bookkeeping — all provider / metadata I/O stays on the session, which
 * calls {@link PlanExitBridge.recordModeTransition} for the plan capture and
 * drains the seed via {@link PlanExitBridge.takeSeed}.
 *
 * Lives on the session (not the per-turn dispatcher) so it survives from the
 * mid-turn tool call to the post-turn REPL boundary.
 *
 * @module agent/session/plan-exit-bridge
 */

import type { PermissionMode } from '../types.js';
import { PlanTextTracker } from './plan-text-tracker.js';

export class PlanExitBridge {
  /**
   * Visible-plan-text gate state for `exit_plan_mode`. Fed every provider
   * event by the turn runner and reset at each user turn by
   * `sendMessageStreamInternal`; read by the handler via
   * `PlanExitControls.checkPlanText`. See {@link PlanTextTracker}.
   */
  readonly planText = new PlanTextTracker();

  /**
   * Pending plan-exit implement-turn queued by an approved `exit_plan_mode`
   * tool call. The REPL drains it with {@link takeSeed} after the current turn,
   * which atomically applies the deferred permission-mode flip and returns the
   * seed message. Stores both the message and the approved mode so the flip can
   * be deferred to the post-turn boundary — closing the mid-turn TOCTOU window.
   */
  private pendingSeed: { message: string; mode: PermissionMode } | undefined;

  /**
   * The permission mode the session was in immediately BEFORE entering plan
   * mode. Captured by {@link recordModeTransition} on the transition INTO
   * 'plan' (covering every entry path — `/plan`, free-text `/plan`, Shift+Tab)
   * and read by an approved plan-exit ({@link getPrePlanMode}) so the
   * implement-turn restores it instead of forcing 'acceptEdits'. `undefined` until
   * the first plan-entry, and reset to `undefined` when the prior mode is not
   * directly restorable by a bare flip, so restore falls back to 'acceptEdits'.
   */
  private prePlanMode: PermissionMode | undefined;

  /**
   * Record the plan bookkeeping for a permission-mode transition. Pure state
   * update — the caller applies the actual provider/metadata flip. `current` is
   * the live mode read BEFORE the flip.
   *
   * Captures the mode being LEFT on the transition INTO plan, so an approved
   * exit can restore it. Guards on the non-plan → plan edge only: a redundant
   * plan → plan flip must not overwrite the real pre-plan mode with 'plan'.
   * The ring is now two-stop (`plan ↔ bypassPermissions`); `default` is no
   * longer in the ring so there is no transient hop to rescue.
   */
  recordModeTransition(mode: PermissionMode, current: PermissionMode | undefined): void {
    if (mode === 'plan' && current !== 'plan') {
      this.prePlanMode = current;
    }
  }

  /**
   * The permission mode the session was in immediately before entering plan
   * mode, or `undefined` if none was captured (never entered plan, or the prior
   * mode was not directly restorable). An approved plan-exit restores this;
   * callers fall back to 'bypassPermissions' on `undefined`.
   */
  getPrePlanMode(): PermissionMode | undefined {
    return this.prePlanMode;
  }

  /** Queue the deferred implement-turn from an approved `exit_plan_mode` call. */
  requestImplementSeed(message: string, mode: PermissionMode): void {
    this.pendingSeed = { message, mode };
  }

  /**
   * Return and CLEAR the pending plan-exit seed, or `undefined` if none is
   * pending. Single-shot: a second call returns `undefined` until the next
   * approval. The caller applies the deferred permission-mode flip.
   */
  takeSeed(): { message: string; mode: PermissionMode } | undefined {
    const seed = this.pendingSeed;
    this.pendingSeed = undefined;
    return seed;
  }
}
