/**
 * Input-mode state machine — `setInputMode`, `getInputMode`, `enterPickerMode`,
 * `exitPickerMode`, and `repaintPicker` — extracted from terminal-compositor.ts.
 * Follows the free-functions-on-host pattern used by the sibling
 * paste/autocomplete/render/committed-band/input-dispatch modules: the
 * TerminalCompositor owns all state; these functions read and MUTATE the narrow
 * {@link InputModeHost} slice it passes as `self`. No behavior change — bodies
 * are byte-for-byte moves with `this.` rewritten to `self.`.
 */

import { type InputCoreState } from './input-core.js';
import { retireGhost } from './terminal-compositor.ghost.js';
import { isQueuedReserved } from './terminal-compositor.queued-access.js';
import type { ImageAttachment } from './input/attachments.js';
import type { AutocompleteState } from './input/autocomplete-state.js';
import type {
  CompositorInputMode,
  PickerController,
  SubmissionPayload,
  SuggestEngine,
} from './terminal-compositor.types.js';

/**
 * Narrowest TerminalCompositor state slice the input-mode functions touch.
 * Mode/flag/buffer fields are mutated in place; `repaint` is a class method
 * the functions call back into; `autocompleteState` and `onSubmit` are
 * readonly references whose objects/callbacks are invoked through the reference.
 */
export interface InputModeHost {
  activeGhost: string | null;
  readonly ghostEngine: SuggestEngine | undefined;
  /** Re-render the live frame. */
  repaint(): void;

  /** Current input mode — mutated by setInputMode and enterPickerMode/exitPickerMode. */
  inputMode: CompositorInputMode;

  /** Saved mode from before enterPickerMode; restored by exitPickerMode. */
  pickerSavedMode: CompositorInputMode;

  /** Active picker controller — non-null iff inputMode === 'picker'. */
  pickerController: PickerController | null;

  /** Autocomplete state — reset() called on certain mode transitions. */
  readonly autocompleteState?: AutocompleteState;

  /** Once-only ESC soft-stop guard. */
  softStopped: boolean;

  /** Post-ESC coalesce epoch — held until the coalesced redirect drains (authoritative field docs in terminal-compositor.ts). */
  postEscCoalesce: boolean;

  /** Merge target for the post-ESC coalesce epoch (by reference), or null before the first post-ESC Enter / after it drains. */
  postEscPayload: SubmissionPayload | null;

  /** Hard-abort flag (Ctrl+C in streaming mode). */
  canceled: boolean;

  /** Once-only Ctrl+B background guard. */
  backgrounded: boolean;

  /** Maintained mirror of `pendingSubmissions.length > 0`. */
  queued: boolean;

  /**
   * FIFO of messages typed + Entered mid-turn. The `→ idle` flush shifts ONE
   * payload (oldest first) per transition so the queue drains one message per
   * turn. The live buffer is NOT part of this queue.
   */
  pendingSubmissions: SubmissionPayload[];
  /** In-flight Ctrl+B ownership, scoped to this compositor instance. */
  readonly queuedReservations: Set<SubmissionPayload>;

  /** Live input buffer. */
  input: InputCoreState;

  /** Image attachments accumulated this compose window. */
  attachments: ImageAttachment[];

  /** Side-table for truncated pastes; cleared on submit. */
  readonly pasteRegistry: Map<string, string>;

  /** Insertion cursor snapshotted at bracketed-paste start (required by PasteHost). */
  readonly pasteStartCursor: number;

  /** Submission handler — may be absent (legacy getBuffer() path). */
  readonly onSubmit?: (payload: SubmissionPayload) => void;

  /**
   * Fired at the top of every `setInputMode` call that changes the mode,
   * before `prev` is read. Optional — set via the compositor's
   * `setOnInputModeTransition` API. Used to close any open
   * bash-output-viewer (whose `exitPickerMode` restores the saved mode)
   * so `enterPickerMode` does not throw on the next overlay.
   */
  onInputModeTransition?: () => void;
}

/**
 * Rent the input region to a picker overlay — see {@link PickerController}.
 * While active, the compositor's input buffer + dropdown + hint rows are
 * hidden, and all keystrokes route to `controller.onKey`. The picker is
 * responsible for its own cancel/confirm semantics; the compositor offers
 * no Enter/Esc defaults in picker mode.
 *
 * Invariant: the autocomplete dropdown must NOT bleed into the picker frame,
 * so this method calls `autocompleteState?.reset()`. The previous `inputMode`
 * is saved and restored by {@link exitPickerMode}.
 *
 * @throws if a picker is already active (callers must `exitPickerMode`
 * before installing a new controller).
 */
export function enterPickerMode(self: InputModeHost, controller: PickerController): void {
  if (self.pickerController) {
    throw new Error('enterPickerMode: a picker is already active; call exitPickerMode first');
  }
  self.pickerSavedMode = self.inputMode;
  self.pickerController = controller;
  self.inputMode = 'picker';
  // Clear the autocomplete dropdown so its rows don't render on top
  // of the picker frame (see compositor risk #2 in the integration
  // brief — repaint composes dropdown rows from autocompleteState
  // and ignores inputMode otherwise).
  self.autocompleteState?.reset();
  self.repaint();
}

/**
 * Exit picker mode and restore the previous input mode. The picker
 * controller is cleared and the compositor resumes rendering its
 * own input buffer + dropdown rows.
 *
 * No-op when no picker is active (idempotent — safe to call from
 * cleanup paths that don't know whether `enterPickerMode` was reached).
 */
export function exitPickerMode(self: InputModeHost): void {
  if (!self.pickerController) return;
  self.pickerController = null;
  self.inputMode = self.pickerSavedMode;
  self.repaint();
}

/**
 * Force a repaint while the picker is active. The picker calls
 * this after mutating its internal selection state so the next
 * `renderRows()` invocation reflects the new state.
 *
 * No-op when no picker is active (defence-in-depth — a late repaint
 * from a cancelled picker won't double-render the input row).
 */
export function repaintPicker(self: InputModeHost): void {
  if (!self.pickerController) return;
  self.repaint();
}

/**
 * Invariant: in the `→ 'idle'` flush path, SHIFT the next payload off
 * `pendingSubmissions` BEFORE invoking `onSubmit` (teardown-before-setup;
 * otherwise a reentrant onSubmit observes the not-yet-consumed queue and
 * could double-fire the same payload).
 *
 * Transition input mode. Default is `'streaming'`; the persistent
 * InputSurface flips to `'idle'` between turns and back to
 * `'streaming'` at turn start.
 *
 * ## Ordered operation
 *
 * External constraint: `→ 'idle'` with a non-empty `pendingSubmissions` +
 * `onSubmit` MUST shift the payload off the queue BEFORE invoking the
 * handler. Otherwise a reentrant `onSubmit` (e.g. one that synchronously
 * calls `setInputMode('streaming')` again) would observe stale queue state.
 * Mirror of the teardown-before-setup invariant on TUI lifecycle ops.
 *
 * ## Flush semantics (mode → idle)
 *
 * Fires on ANY transition to idle while the queue is non-empty + a handler
 * is set, not just `streaming → idle`. ONE payload drains per transition
 * (FIFO, oldest first): the loop runs it as a turn, and that turn's end
 * re-enters idle to drain the next — sequential-turn delivery. The
 * `idle → idle` case also covers a race where the user types-and-Enters in
 * the brief window between a previous `readLine` resolving and the next one
 * installing a handler: the Enter commits to the queue, and the next
 * `readLine`'s `setInputMode('idle')` drains it. Without this widening, a
 * queued message would be stranded until the user pressed Enter again.
 */
export function setInputMode(self: InputModeHost, mode: CompositorInputMode): void {
  // Invariant: the transition hook runs BEFORE `prev` is read. An open
  // output viewer closes here via exitPickerMode(), which writes
  // `inputMode = pickerSavedMode`; reading `prev` afterwards means the
  // branches below see the logical pre-viewer mode (so idle → streaming
  // still resets the once-only guards, and → idle still flushes the queue),
  // and the `inputMode = mode` write below cannot be clobbered by it.
  if (mode !== self.inputMode) self.onInputModeTransition?.();
  const prev = self.inputMode;
  self.inputMode = mode;
  // idle → streaming: clear the once-only canceled/backgrounded/softStopped
  // guards so the new turn can be interrupted (ESC/Ctrl+C) and/or
  // backgrounded (Ctrl+B). Without this reset, a Ctrl+C or ESC between two
  // turns would arm the once-only flag in the second turn, breaking
  // ESC/Ctrl+C mid-stream forever after.
  if (prev === 'idle' && mode === 'streaming') {
    self.canceled = false;
    self.backgrounded = false;
    self.softStopped = false;
    // Clear the post-ESC coalesce epoch ONLY when no coalesced redirect is still
    // pending (postEscPayload === null): a fresh user turn — or a stale ESC where
    // the user never typed a post-ESC message — must start clean, but a pre-ESC
    // payload draining ahead of the redirect must NOT drop the epoch (the redirect
    // is still queued and later pokes should keep merging into it).
    if (self.postEscPayload === null) self.postEscCoalesce = false;
    // Reset autocomplete at the idle→streaming transition so any
    // open dropdown rows are not rendered into the first streaming
    // frame. Mirrors the reset in the idle Enter handler above.
    // Both sites are needed: the Enter handler fires when onSubmit is
    // installed (persistent InputSurface path); this branch fires when
    // the caller drives mode directly (e.g. slash-command dispatcher
    // calling setInputMode('streaming') from outside readLine).
    // A nonempty type-ahead draft still owns its completion.
    if (self.input.buffer.length === 0) retireGhost(self);
    self.autocompleteState?.reset();
    self.repaint();
    return;
  }
  // ESC soft-stop, → idle: clear the once-only `softStopped` guard (bounding
  // its lifetime to the stopped turn) and FALL THROUGH to the queued-flush
  // branch below. We deliberately do NOT de-queue.
  //
  // Behavior (Bug B fix): a message the user typed + Entered during the ESC
  // interrupt window AUTO-SUBMITS as the next turn — identical to normal
  // mid-turn type-ahead — matching the user's intent ("I stopped the agent,
  // typed a message, hit Enter: send it"). The prior design de-queued the
  // buffer to an editable draft that required a SECOND explicit Enter, which
  // read as "looks like it sends but no turn starts, and I have to send again."
  //
  // Why this is safe now: the soft-stop handler CALLS session.interrupt()
  // synchronously on ESC (turn-handler.ts / run-skill-dispatch-turn.ts), but
  // interrupt() itself only fires an AbortController — it does NOT synchronously
  // stop the model stream. Two provider-side fixes make the halt actually prompt
  // and single-turn (without them this branch reopened the very lag it claims to
  // close — the reason ESC "input lag" persisted across releases):
  //   1. abortable-stream.ts races each SSE pull against the turn signal, so the
  //      stream halts within an event-loop turn instead of lagging until the
  //      SDK's parked read settles (seconds, for a mid-stream Opus thinking
  //      response). Without it the turn lingered in 'streaming' and every Enter
  //      queued instead of submitting — the "landed one turn late" symptom.
  //   2. loop.ts suppresses the abort's in-band `error` event so an interrupted
  //      turn emits EXACTLY ONE terminal (turn.completed). Without it the turn
  //      emitted [error, turn.completed]; AgentSession breaks on the first, and
  //      the stranded turn.completed was eaten by the NEXT turn's first pull as a
  //      no-op — so the post-ESC message ran a full turn late (the "type after
  //      ESC → nothing happens → poke to start it" bug).
  // Caveat: a turn parked on a SUBAGENT await still tears down only after the
  // child cancels (see the teardown-gap note in terminal-compositor.input-
  // dispatch.ts) — but that path also ends in a single terminal, so it delays
  // the flush without stranding a turn. With both fixes, auto-flushing the queued
  // buffer is normal sequential-turn submission, not a phantom unconfirmed turn.
  //
  // `softStopped` is set only by ESC; its remaining roles are the second-ESC
  // no-op (handleEscape) and the idle→streaming reset above. Clearing it here
  // keeps an EMPTY-buffer ESC from leaving it armed into the idle period.
  if (mode === 'idle' && self.softStopped) {
    self.softStopped = false;
    // Deliberately do NOT clear `postEscCoalesce` / `postEscPayload` here. The
    // epoch must survive this teardown → idle so a poke typed after teardown
    // (softStopped now false) but before the redirect drains still merges into
    // it — the residual the old softStopped-window coalesce missed (the lone-"."
    // symptom). The epoch is ended where the coalesced payload actually drains
    // (the flush branch below) or at idle→streaming when nothing is pending.
    // No early return: fall through so a queued buffer flushes via the branch
    // below when onSubmit is installed (readLine→idle), or — at the
    // dispose→idle transition where onSubmit is still null — stays queued for
    // the next readLine→idle to flush. The streaming→idle repaint at the
    // bottom of this function clears/refreshes the frame either way.
  }
  // → idle with queued messages + handler: drain ONE payload (oldest first).
  // Widened from streaming→idle to any→idle to cover the inter-readLine race
  // (see jsdoc above). The queue holds only Enter-committed messages, so a
  // fully-empty input never lands here (Enter on empty input is suppressed at
  // the keypress level). One payload drains per `→ idle` transition: onSubmit
  // resolves the surface's readLine, the loop runs that message as a turn, and
  // that turn's end re-enters idle to drain the next payload — sequential-turn
  // delivery, one queued message per turn.
  //
  // Unlike the pre-multi-queue single-slot flush, this does NOT clear
  // self.input / attachments / pasteRegistry: the live buffer holds the user's
  // in-progress NEXT message, which must survive draining a queued one. Each
  // payload is self-contained (paste-expanded + attachments snapshotted at
  // commit time in handleEnter), so no live-buffer read is needed here.
  if (mode === 'idle' && self.pendingSubmissions.length > 0 && self.onSubmit) {
    const handler = self.onSubmit;
    // Reservation protocol: Ctrl+B owns its snapshotted prefix until promotion
    // settles. Idle may fire during that await, so it must not drain through the
    // reservation; later submissions remain behind it to preserve FIFO order.
    const payload = self.pendingSubmissions[0]!;
    if (isQueuedReserved(self, payload)) return;
    // Shift BEFORE invoking the handler so a reentrant call back into this
    // compositor (e.g. the handler synchronously flips mode again) observes
    // the already-consumed queue and cannot double-fire the same payload.
    self.pendingSubmissions.shift();
    self.queued = self.pendingSubmissions.length > 0;
    // The coalesced post-ESC redirect is now draining to a running turn — end
    // the epoch so input typed against the NEW turn is normal (sequential)
    // type-ahead again, not folded into an already-running redirect.
    if (payload === self.postEscPayload) {
      self.postEscCoalesce = false;
      self.postEscPayload = null;
    }
    self.repaint();
    handler(payload);
    return;
  }
  // Other transitions (idle→idle without queue, streaming→streaming,
  // → idle without handler) just record the new mode. A → idle with
  // queued but no handler is a no-op — the buffer stays queued
  // (matches the legacy contract where the parent reads via
  // getBuffer()).
  if (prev !== mode) self.repaint();
}

/**
 * Current input mode. Surfaced for tests + the InputSurface idle
 * check; not consumed by any production code path inside the
 * compositor outside of {@link setInputMode}.
 */
export function getInputMode(self: InputModeHost): CompositorInputMode {
  return self.inputMode;
}
