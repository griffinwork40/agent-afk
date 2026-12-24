/**
 * React hook for the mid-run message queue.
 *
 * Manages a list of queued prompts with reorder/edit/remove operations,
 * and a one-at-a-time drain that sends the next entry only when the current
 * turn is idle. Pure immutable list operations originally ported from
 * the removed legacy vanilla-TS frontend's queue-reorder module.
 *
 * Contract: the queue holds entries and drains them one at a time on turn
 * boundaries. POST /prompt answers 202 on ACCEPTANCE, not completion, so a
 * while(queue.length) drain would empty the list instantly. Holding the rest
 * until the turn finishes is what lets entries dwell long enough to reorder.
 *
 * Each entry carries a stable numeric `id` so that after the in-flight POST
 * succeeds the correct entry is removed by identity, not by position.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { describeFailure } from '@/lib/describe-failure';

// ---- queue entry type -------------------------------------------------------

/** A queued prompt with a stable identity. */
export interface QueueEntry {
  id: number;
  text: string;
  /** Why the last send of this entry failed; cleared on the next attempt. */
  error?: string;
  /** True while an automatic retry is scheduled. */
  retrying?: boolean;
}

/** Delays between automatic retries of a refused-as-busy flush. */
export const QUEUE_RETRY_DELAYS_MS = [400, 800, 1600, 3200] as const;

const AUTO_RETRY_CODES = new Set(['session_busy', 'rate_limited']);

// ---- pure list operations (from queue-reorder.ts) ---------------------------

function isInBounds<T>(list: readonly T[], index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < list.length;
}

function moveUp<T>(list: readonly T[], index: number): T[] {
  if (!isInBounds(list, index) || index === 0) return list.slice();
  const next = list.slice();
  const above = next[index - 1];
  const current = next[index];
  if (above === undefined || current === undefined) return list.slice();
  next[index - 1] = current;
  next[index] = above;
  return next;
}

function moveDown<T>(list: readonly T[], index: number): T[] {
  if (!isInBounds(list, index) || index === list.length - 1) return list.slice();
  const next = list.slice();
  const below = next[index + 1];
  const current = next[index];
  if (below === undefined || current === undefined) return list.slice();
  next[index + 1] = current;
  next[index] = below;
  return next;
}

function removeAt<T>(list: readonly T[], index: number): T[] {
  if (!isInBounds(list, index)) return list.slice();
  const next = list.slice();
  next.splice(index, 1);
  return next;
}

function editAt(list: readonly QueueEntry[], index: number, text: string): QueueEntry[] {
  if (!isInBounds(list, index)) return list.slice();
  const next = list.slice();
  next[index] = { ...next[index]!, text, error: undefined };
  return next;
}

// ---- hook -------------------------------------------------------------------

interface UseQueueOpts {
  /** POST one prompt; must reject unless the server accepted it. */
  submit: (text: string) => Promise<void>;
  /** Whether the active session can be driven from this process. */
  isLive: boolean;
}

export interface UseQueueResult {
  entries: readonly QueueEntry[];
  enqueue: (text: string) => void;
  moveItemUp: (index: number) => void;
  moveItemDown: (index: number) => void;
  removeItem: (index: number) => void;
  editItem: (index: number, text: string) => void;
  clear: () => void;
  /** Clear the head's error and send it now (manual retry). */
  retry: () => void;
  /** Attempt to flush the next queued entry. Call on turn-boundary events. */
  flush: () => Promise<void>;
}

export function useQueue({ submit, isLive }: UseQueueOpts): UseQueueResult {
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const flushingRef = useRef(false);
  const nextIdRef = useRef(0);
  // Mirror of the queue state readable synchronously without a state-updater
  // side effect — avoids running side effects inside the setQueue updater
  // (which React 18 StrictMode invokes twice).
  const queueRef = useRef<QueueEntry[]>([]);

  const enqueue = useCallback((text: string) => {
    const id = nextIdRef.current++;
    const next = [...queueRef.current, { id, text }];
    queueRef.current = next;
    setQueue(next);
  }, []);

  const moveItemUp = useCallback((i: number) => {
    const next = moveUp(queueRef.current, i);
    queueRef.current = next;
    setQueue(next);
  }, []);

  const moveItemDown = useCallback((i: number) => {
    const next = moveDown(queueRef.current, i);
    queueRef.current = next;
    setQueue(next);
  }, []);

  const removeItem = useCallback((i: number) => {
    const next = removeAt(queueRef.current, i);
    queueRef.current = next;
    setQueue(next);
  }, []);

  const editItem = useCallback((i: number, text: string) => {
    const next = editAt(queueRef.current, i, text);
    queueRef.current = next;
    setQueue(next);
  }, []);

  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const attemptsRef = useRef(0);
  const flushRef = useRef<() => Promise<void>>(async () => {});

  const cancelRetry = useCallback(() => {
    clearTimeout(retryTimerRef.current);
    retryTimerRef.current = undefined;
  }, []);

  useEffect(() => cancelRetry, [cancelRetry]);

  /** Patch one entry by id (no-op when it was removed meanwhile). */
  const patch = useCallback((id: number, fields: Partial<QueueEntry>) => {
    if (!queueRef.current.some((e) => e.id === id)) return;
    const next = queueRef.current.map((e) => (e.id === id ? { ...e, ...fields } : e));
    queueRef.current = next;
    setQueue(next);
  }, []);

  const clear = useCallback(() => {
    cancelRetry();
    attemptsRef.current = 0;
    queueRef.current = [];
    setQueue([]);
  }, [cancelRetry]);

  // Invariant: a failed send never drops the entry; it stays at the head with
  // `error` set to a readable reason. The `done` record reaches the browser
  // before the server finishes the turn's drain and autosave, so the first
  // flush can be refused with 409 `session_busy`; that (and `rate_limited`)
  // is retried with short backoff before the reason is left on the entry.
  // Any later turn boundary, or `retry()`, tries the head again.
  const flush = useCallback(async () => {
    if (flushingRef.current) return;
    if (!isLive) return;

    // Read the queue head synchronously from the ref — no state-updater side
    // effect, so React 18 StrictMode double-invocation is harmless.
    const head = queueRef.current[0];
    if (head === undefined) return;

    const headId = head.id;
    const headText = head.text;

    cancelRetry();
    flushingRef.current = true;
    // Fire-and-forget the submit, then remove by id on success.
    void submit(headText)
      .then(() => {
        attemptsRef.current = 0;
        // Remove the entry that was submitted, identified by its stable id.
        const next = queueRef.current.filter((entry) => entry.id !== headId);
        queueRef.current = next;
        setQueue(next);
      })
      .catch((err: unknown) => {
        const desc = describeFailure(err);
        // A deliberate abort (session switch) clears the queue itself.
        if (desc.aborted) return;
        const attempt = attemptsRef.current;
        if (AUTO_RETRY_CODES.has(desc.code) && attempt < QUEUE_RETRY_DELAYS_MS.length) {
          attemptsRef.current = attempt + 1;
          // Busy clears within a second or two (drain + autosave), so the
          // backoff ladder rules; a rate limit's server-given wait wins.
          const serverWait = desc.code === 'rate_limited' ? desc.retryAfterMs ?? 0 : 0;
          const delay = Math.max(QUEUE_RETRY_DELAYS_MS[attempt]!, serverWait);
          patch(headId, { error: 'Waiting for the session to finish the last turn…', retrying: true });
          retryTimerRef.current = setTimeout(() => { void flushRef.current(); }, delay);
          return;
        }
        attemptsRef.current = 0;
        // Keep the entry so the user can retry, edit or remove it.
        patch(headId, { error: `Not sent: ${desc.message}`, retrying: false });
      })
      .finally(() => {
        flushingRef.current = false;
      });
  }, [submit, isLive, cancelRetry, patch]);
  flushRef.current = flush;

  const retry = useCallback(() => {
    if (flushingRef.current) return;
    const head = queueRef.current[0];
    if (!head) return;
    attemptsRef.current = 0;
    patch(head.id, { error: undefined, retrying: false });
    void flush();
  }, [flush, patch]);

  return { entries: queue, enqueue, moveItemUp, moveItemDown, removeItem, editItem, clear, retry, flush };
}
