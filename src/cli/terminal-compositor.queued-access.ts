/**
 * Out-of-band read/drain access to the typed-ahead submission queue.
 *
 * The normal queue lifecycle is enqueue-on-Enter (`.input-dispatch`) →
 * drain-one-on-idle (`.input-mode`). Ctrl+B needs a THIRD door: peek the queued
 * text while the turn is still streaming, then remove that snapshot only once the agent
 * layer confirms the text was actually delivered into the running turn. Both
 * halves live here so the `postEscPayload` bookkeeping contract has exactly one
 * out-of-band owner rather than being re-implemented at the keypress site.
 *
 * @module cli/terminal-compositor.queued-access
 */

import type { SubmissionPayload } from './terminal-compositor.types.js';

/**
 * Minimal host surface. Structural, so the compositor class satisfies it
 * without this module importing the class (which would be circular).
 */
export interface QueuedAccessHost {
  pendingSubmissions: SubmissionPayload[];
  readonly queuedReservations: Set<SubmissionPayload>;
  queued: boolean;
  postEscCoalesce: boolean;
  postEscPayload: SubmissionPayload | null;
  readonly onInputCleared?: () => void;
  repaint(): void;
}

export interface QueuedSnapshot {
  readonly text: string;
  readonly preview: string;
  /** Opaque payload identities used to consume exactly this snapshot. */
  readonly payloads: readonly SubmissionPayload[];
}

/** Reserve a snapshot on its owning compositor until promotion settles. */
export function reserveQueued(self: QueuedAccessHost, snapshot: QueuedSnapshot): void {
  for (const payload of snapshot.payloads) self.queuedReservations.add(payload);
}

/** Release a failed/unclaimed snapshot back to the ordinary idle drain. */
export function releaseQueued(self: QueuedAccessHost, snapshot: QueuedSnapshot): void {
  for (const payload of snapshot.payloads) self.queuedReservations.delete(payload);
}

/** Whether this compositor's Ctrl+B flush currently owns the payload. */
export function isQueuedReserved(self: QueuedAccessHost, payload: SubmissionPayload): boolean {
  return self.queuedReservations.has(payload);
}

/**
 * Snapshot of every currently queued payload, FIFO order, newline-joined —
 * `undefined` when nothing is queued or nothing survives trimming.
 *
 * Read-only by contract: Ctrl+B must not consume the queue before the agent
 * layer confirms delivery, because promotion can legitimately fail (no
 * background registry wired, or the background-job cap was hit) and the message
 * must then stay queued.
 *
 * Attachments are a hard bail-out, not a silent drop: a flushed note rides a
 * `tool_result` content string, which cannot carry image blocks. When any queued
 * payload has attachments we return `undefined` so the whole queue drains
 * normally as its own turn with its images intact.
 */
/**
 * Presence check for the tool yield contract (`agent/tools/user-yield.ts`):
 * true when the user has committed (Enter) a message that still awaits
 * delivery. Deliberately distinct from {@link peekQueuedText}, whose
 * attachment bail-out exists only because a Ctrl+B flush rides a text-only
 * tool_result — an image-bearing message is still a message the user is
 * waiting on, and the normal idle drain delivers it with images intact.
 *
 * Excludes: whitespace-only text with no attachments (not a real message), and
 * payloads a Ctrl+B flush has reserved (already bound for the running turn).
 */
export function hasPendingSubmission(self: QueuedAccessHost): boolean {
  return self.pendingSubmissions.some(
    (p) =>
      !self.queuedReservations.has(p) && (p.text.trim().length > 0 || p.attachments.length > 0),
  );
}

export function peekQueuedText(self: QueuedAccessHost): QueuedSnapshot | undefined {
  if (self.pendingSubmissions.length === 0) return undefined;
  // A second Ctrl+B can promote a sibling before the first claim settles.
  // Keep the FIFO intact until that reservation is dropped or released.
  if (self.pendingSubmissions.some((p) => self.queuedReservations.has(p) || p.attachments.length > 0)) return undefined;
  const payloads = [...self.pendingSubmissions];
  const text = payloads.map((p) => p.text).join('\n');
  if (text.trim().length === 0) return undefined;
  return {
    text,
    preview: payloads.map((p) => p.displayText ?? p.text).join('\n'),
    payloads,
  };
}

/**
 * Remove only the snapshotted payloads after their text has been delivered out-of-band.
 * Returns how many were dropped.
 *
 * Invariant (post-ESC epoch bookkeeping — see the removal-site contract in
 * `.input-dispatch`'s coalesce block): a non-null `postEscPayload` must always
 * be PRESENT in `pendingSubmissions`, and every site that removes the tracked
 * payload has to clear the reference or the next post-ESC Enter throws on a
 * dangling target. This site is semantically the drain case, not the ↑-recall
 * case: the text is now bound for a RUNNING turn, so the coalesce epoch is over
 * and BOTH the flag and the reference are cleared — matching what the
 * `→ idle` drain does, not the recall pop (which deliberately leaves the epoch
 * armed).
 */
export function dropQueued(self: QueuedAccessHost, snapshot: QueuedSnapshot): number {
  const included = new Set(snapshot.payloads);
  releaseQueued(self, snapshot);
  const dropped = self.pendingSubmissions.reduce((n, payload) => n + Number(included.has(payload)), 0);
  if (dropped === 0) return 0;
  self.pendingSubmissions = self.pendingSubmissions.filter((payload) => !included.has(payload));
  self.queued = self.pendingSubmissions.length > 0;
  if (self.postEscPayload !== null && included.has(self.postEscPayload)) {
    self.postEscCoalesce = false;
    self.postEscPayload = null;
  }
  self.repaint();
  if (!self.queued) self.onInputCleared?.();
  return dropped;
}

/**
 * Commit `payload` to the typed-ahead FIFO exactly as a streaming-mode Enter
 * does, for an out-of-band keyboard (the REPL attach server). When the prompt
 * is idle with a submit handler installed, the caller flips the compositor to
 * `'idle'` afterwards, whose flush drains this payload through the same
 * `onSubmit` path a typed line takes. Does not join a post-ESC coalesce epoch:
 * an external message always runs as its own turn.
 */
export function enqueueSubmission(self: QueuedAccessHost, payload: SubmissionPayload): void {
  self.pendingSubmissions.push(payload);
  self.queued = true;
  self.repaint();
}

/** Display texts of every queued payload, oldest first. */
export function queuedTexts(self: QueuedAccessHost): string[] {
  return self.pendingSubmissions.map((p) => p.displayText ?? p.text);
}
