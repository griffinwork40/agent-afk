/**
 * State reset — `resetState`, extracted from terminal-compositor.ts
 * (free-functions-on-host pattern; see sibling lifecycle/frame/paste modules).
 * The class owns all state; this function clears the narrow {@link ResetStateHost}
 * slice passed as `self` back to its armed-cycle defaults. Called by
 * {@link ./terminal-compositor.lifecycle.ts | Lifecycle.disarm} AND by internal
 * state-resets that keep the suggest engine alive. No behavior change — the body
 * is a byte-for-byte move with `this.` rewritten to `self.`.
 */

import { InputCore, type InputCoreState } from './input-core.js';
import type { AutocompleteState } from './input/autocomplete-state.js';
import type { ImageAttachment } from './input/attachments.js';
import type { CompositorInputMode, FramePlacementMode, PickerController, SubmissionPayload } from './terminal-compositor.types.js';
import type { SuspendObserverHandle } from './terminal-compositor.lifecycle.suspend-observer.js';

/**
 * Narrowest TerminalCompositor state slice {@link resetState} clears. Spans the
 * overlay / input / paste / committed-band / resize fields that must return to
 * armed-cycle defaults between disarm and rearm. `pasteRegistry` and
 * `autocompleteState` keep a readonly reference (mutated in place via
 * `.clear()` / `.reset()`); `clearCommittedBand` is the class delegator this
 * function calls back into. Field semantics are documented authoritatively on
 * the class declarations in terminal-compositor.ts; this is a structural mirror.
 */
export interface ResetStateHost {
  clearCommittedBand(): void;

  overlay: string;
  input: InputCoreState;
  queued: boolean;
  pendingSubmissions: SubmissionPayload[];
  readonly queuedReservations: Set<SubmissionPayload>;
  canceled: boolean;
  backgrounded: boolean;
  softStopped: boolean;
  postEscCoalesce: boolean;
  postEscPayload: SubmissionPayload | null;
  paused: boolean;
  pendingTrailingRepaint: boolean;
  burstActive: boolean;
  activeGhost: string | null;
  anchorRow: number | undefined;
  hasCommitted: boolean;
  placementMode: FramePlacementMode;
  commitInFlight: boolean;
  pendingContentRows: number | null;
  pendingResizeErase: { top: number; bottom: number } | null;
  bandGeometryStale: boolean;
  resizeGeometryStale: boolean;
  lastKnownRows: number;
  lastKnownCols: number;
  cprPending: boolean;
  pickerController: PickerController | null;
  inputMode: CompositorInputMode;
  attachments: ImageAttachment[];
  pasting: boolean;
  pasteStartBufferLen: number;
  pasteStartCursor: number;
  readonly pasteRegistry: Map<string, string>;
  clipboardFailureMsg: string | null;
  clipboardCopyMsg: string | null;
  modeNotice: string | null;
  pendingChordKey: string | undefined;
  readonly autocompleteState?: AutocompleteState;
  resizeUnsub: (() => void) | null;
  resizeImmediateUnsub: (() => void) | null;
  disarmRows: number;
  /** Snapshot of `stdout.columns` at disarm time — mirrors `disarmRows`. */
  disarmCols: number;
  /** Queue-and-replay buffer for commitAbove calls deferred while suspended. */
  suspendCommitQueue: string[];
  /** Write observer installed by suspendInput; nulled by resetState on disarm. */
  suspendObserver: SuspendObserverHandle | null;
}

export function resetState(self: ResetStateHost): void {
  self.overlay = '';
  self.input = InputCore.seed('');
  self.queued = false;
  // Drop any queued-but-undrained messages — a disarm/rearm cycle (skill
  // dispatchers, tests, session swap) must not carry stale type-ahead into
  // the next compose window.
  self.pendingSubmissions = [];
  self.queuedReservations.clear();
  self.canceled = false;
  self.backgrounded = false;
  self.softStopped = false;
  self.postEscCoalesce = false;
  self.postEscPayload = null;
  self.paused = false;
  // Cancel any pending coalesced keystroke repaint and close the burst window
  // so a trailing microtask queued in the previous arm cycle cannot paint a
  // fresh/torn-down frame. disarm() sets armed=false before calling resetState,
  // so flushPendingRepaint would already short-circuit — clearing the flags
  // here also keeps a rearm's first keystroke on the leading edge.
  self.pendingTrailingRepaint = false;
  self.burstActive = false;
  // Clear active ghost — stale suggestions must not survive a disarm/rearm
  // cycle. The engine itself is NOT disposed here (only in disarm) since
  // resetState() is called by both disarm() AND internal state-resets that
  // keep the engine alive (e.g. idle→streaming transition after submit).
  self.activeGhost = null;
  // Clear the working anchor — `repaint()` may have shifted it up during
  // eviction (e.g. declared 15 → working 11 after pushing 4 rows into
  // scrollback). The shifted value is per-cycle state; leaving it set
  // across disarm/rearm would silently under-protect the declared ceiling
  // on the next arm. `arm()` re-seeds from `declaredAnchorRow`.
  self.anchorRow = undefined;
  // Reset commit-presence flag so growthDeficit in repaint() does not fire
  // on the new arm cycle until a commit actually happens.
  self.hasCommitted = false;
  // Reset frame placement to cursor-follow so the fresh arm cycle starts
  // with the prompt just below the banner (no empty gap). Flipped to
  // 'bottom-pinned' by the first commitAbove (committed-band-commit.ts).
  self.placementMode = 'cursor-follow';
  // Drop any retained above-frame committed block + the in-flight commit guard
  // so a fresh arm cycle never re-pins stale transcript from the previous one.
  self.clearCommittedBand();
  self.commitInFlight = false;
  self.pendingContentRows = null;
  // Drop resize ghost-erase state — a pending erase or stale row count from
  // the previous arm cycle must not leak into the next one (the first repaint
  // of a fresh arm re-seeds lastKnownRows before any resize can be detected).
  self.pendingResizeErase = null;
  // Clear the CPR-pending flag so a stale in-flight CPR from the previous
  // arm cycle cannot suppress repaints in the next one.
  self.cprPending = false;
  // F2: a stale-geometry flag from the previous arm cycle must not leak into
  // the next one either — a fresh arm has no geometry yet (rather than WRONG
  // geometry), which is the same "genuinely unknown" case BLOCKER-1 already
  // handles safely, so leaving this true would only over-defer harmlessly —
  // but resetting it keeps the field's meaning exact: "stale since the last
  // resize", not "stale forever until any resize happens to occur".
  self.bandGeometryStale = false;
  self.resizeGeometryStale = false; // mirrors bandGeometryStale reset (#3212)
  self.lastKnownRows = 0;
  self.lastKnownCols = 0;
  // Drop the between-turn resize snapshot — a fresh arm cycle has no
  // geometry yet (same as the bandGeometryStale reset above).
  self.disarmRows = 0;
  self.disarmCols = 0; // mirrors disarmRows reset
  // Drop any active picker — a disarm during a picker would leave
  // the controller's resolve callback orphaned. The runPicker abort
  // path normally exits the picker first; this is defence-in-depth
  // for a hard disarm (process termination, swap path).
  self.pickerController = null;
  self.inputMode = 'streaming';
  // Reset attachment + paste state — between full disarm/rearm cycles
  // (skill dispatchers, tests) we must not carry stale clipboard
  // artifacts into the next session.
  self.attachments = [];
  self.pasting = false;
  self.pasteStartBufferLen = 0;
  self.pasteStartCursor = 0;
  self.pasteRegistry.clear();
  self.clipboardFailureMsg = null;
  self.clipboardCopyMsg = null;
  self.modeNotice = null;
  // Clear any pending chord leader — a stale Ctrl+X arm must not survive
  // a disarm/rearm cycle (new turn, test reset, session swap).
  self.pendingChordKey = undefined;
  // clipboardInFlight is NOT reset — an in-flight osascript probe is
  // tied to a Promise that will resolve/reject independently. Setting
  // the flag to false here would allow a new probe to spawn while the
  // old one's `.finally` is pending, defeating the guard.
  // Reset shared autocomplete state so stale dropdown chrome from this
  // agent turn does not leak into the next user-turn read.
  self.autocompleteState?.reset();
  // Clear any uncommitted queued blocks — they were deferred during suspension
  // and must not outlive the arm cycle. resumeInput() and disarm() drain them
  // first; this is defence-in-depth for any path that bypasses that drain.
  self.suspendCommitQueue.length = 0;
  // L2: null the observer handle so a disarmed compositor never holds a stale
  // stream.write patch reference. disarm() removes the observer before calling
  // resetState(); this is defence-in-depth for any path that bypasses removal.
  self.suspendObserver = null;
  if (self.resizeUnsub) {
    self.resizeUnsub();
    self.resizeUnsub = null;
  }
  if (self.resizeImmediateUnsub) {
    self.resizeImmediateUnsub();
    self.resizeImmediateUnsub = null;
  }
}
