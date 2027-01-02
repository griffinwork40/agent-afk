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
 * Contract: every chat has its own lane. Switching chats shows another lane and
 * never drops, moves or sends a message to the wrong chat. A chat left with
 * messages waiting is flushed by `reconcile` (see use-chat-activity.ts).
 * Lanes survive a reload of the tab, held (see lib/queue-storage.ts).
 *
 * Each entry carries a stable numeric `id` so that after the in-flight POST
 * succeeds the correct entry is removed by identity, not by position.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeFailure } from '@/lib/describe-failure';
import { loadQueue, saveQueue } from '@/lib/queue-storage';

// ---- queue entry type -------------------------------------------------------

/** A queued prompt with a stable identity. */
export interface QueueEntry {
  id: number;
  text: string;
  /** Why the last send of this entry failed; cleared on the next attempt. */
  error?: string;
  /** True while an automatic retry is scheduled. */
  retrying?: boolean;
  /** The request carrying this entry has not been answered yet. */
  sending?: boolean;
  /**
   * Never sent automatically, only by `retry()`. `reloaded`: restored after a
   * page reload. `unconfirmed`: its request got no clear answer, so the server may
   * have accepted it and a second send could run the work twice.
   */
  held?: 'reloaded' | 'unconfirmed';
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
  next[index] = { ...next[index]!, text, error: undefined, sending: undefined };
  return next;
}

// ---- hook -------------------------------------------------------------------

interface UseQueueOpts {
  /** POST one prompt to one chat; must reject unless the server accepted it. */
  submit: (text: string, sessionId: string) => Promise<void>;
  /** Whether the active session can be driven from this process. */
  isLive: boolean;
  /** The chat on screen. Its lane is the one `entries` and the editing calls use. */
  sessionId?: string;
}

export interface UseQueueResult {
  entries: readonly QueueEntry[];
  enqueue: (text: string) => void;
  moveItemUp: (index: number) => void;
  moveItemDown: (index: number) => void;
  removeItem: (index: number) => void;
  editItem: (index: number, text: string) => void;
  /** Drop a chat's messages: the one on screen, unless another is named. */
  clear: (sessionId?: string) => void;
  /** Clear the head's error and send it now (manual retry). */
  retry: () => void;
  /** Attempt to flush the next queued entry. Call on turn-boundary events. */
  flush: () => Promise<void>;
  /** Messages waiting, per chat (chats with none are absent). */
  counts: ReadonlyMap<string, number>;
  /** Chats whose next message may be sent automatically. */
  sendable: ReadonlySet<string>;
  /**
   * Send the head of one chat's lane because that chat looks idle. Unlike
   * `flush`, a "still busy" refusal is not an error: the caller asks again.
   */
  reconcile: (sessionId: string) => void;
}

/** Send state of one chat. Not rendered, so it lives outside React state. */
interface LaneControl {
  flushing: boolean;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

type Lanes = ReadonlyMap<string, readonly QueueEntry[]>;
const NO_ENTRIES: readonly QueueEntry[] = [];

/** A head with a visible reason, or held, waits for the user or its own retry. */
function isSendable(list: readonly QueueEntry[] | undefined): boolean {
  const head = list?.[0];
  return head !== undefined && head.error === undefined && head.held === undefined;
}

export function useQueue({ submit, isLive, sessionId = '' }: UseQueueOpts): UseQueueResult {
  const nextIdRef = useRef(0);
  const [lanes, setLanes] = useState<Lanes>(() => loadQueue(() => nextIdRef.current++));
  // Mirror of the lanes readable synchronously without a state-updater
  // side effect — avoids running side effects inside the setLanes updater
  // (which React 18 StrictMode invokes twice).
  const lanesRef = useRef<Lanes>(lanes);
  const controls = useRef(new Map<string, LaneControl>());
  const mounted = useRef(true);

  const controlOf = useCallback((id: string): LaneControl => {
    let control = controls.current.get(id);
    if (!control) controls.current.set(id, control = { flushing: false, attempts: 0 });
    return control;
  }, []);

  const update = useCallback((id: string, change: (list: readonly QueueEntry[]) => readonly QueueEntry[]) => {
    const next = new Map(lanesRef.current);
    const list = change(next.get(id) ?? NO_ENTRIES);
    if (list.length > 0) next.set(id, list);
    else next.delete(id);
    lanesRef.current = next;
    // At once, not in an effect: a reload can come before the next render.
    saveQueue(next);
    setLanes(next);
  }, []);

  const enqueue = useCallback((text: string) => {
    const id = nextIdRef.current++;
    update(sessionId, (list) => [...list, { id, text }]);
  }, [sessionId, update]);
  /**
   * A scheduled retry belongs to the message that was at the head. Once the
   * order changes that schedule is void, so drop it and its notice: the next
   * turn boundary or reconcile sends whichever message leads now.
   */
  const reorder = useCallback((change: (list: readonly QueueEntry[]) => readonly QueueEntry[]) => {
    const control = controlOf(sessionId);
    clearTimeout(control.timer);
    control.timer = undefined;
    control.attempts = 0;
    update(sessionId, (list) => change(list).map((e) => (e.retrying ? { ...e, retrying: false, error: undefined } : e)));
  }, [controlOf, sessionId, update]);
  const moveItemUp = useCallback((i: number) => reorder((list) => moveUp(list, i)), [reorder]);
  const moveItemDown = useCallback((i: number) => reorder((list) => moveDown(list, i)), [reorder]);
  const removeItem = useCallback((i: number) => update(sessionId, (list) => removeAt(list, i)), [sessionId, update]);
  const editItem = useCallback((i: number, text: string) => update(sessionId, (list) => editAt(list, i, text)), [sessionId, update]);

  const clear = useCallback((id: string = sessionId) => {
    const control = controlOf(id);
    clearTimeout(control.timer);
    control.attempts = 0;
    update(id, () => NO_ENTRIES);
  }, [sessionId, controlOf, update]);

  useEffect(() => {
    const all = controls.current;
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const control of all.values()) clearTimeout(control.timer);
    };
  }, []);

  const submitRef = useRef(submit);
  submitRef.current = submit;

  // Invariant: a failed send never drops the entry; it stays at the head with
  // `error` set to a readable reason. The `done` record reaches the browser
  // before the server finishes the turn's drain and autosave, so the first
  // flush can be refused with 409 `session_busy`; that (and `rate_limited`)
  // is retried with short backoff before the reason is left on the entry.
  // Any later turn boundary, or `retry()`, tries the head again.
  const send = useCallback((id: string, quietWhenBusy: boolean) => {
    const control = controlOf(id);
    // Read the head synchronously from the ref — no state-updater side
    // effect, so React 18 StrictMode double-invocation is harmless.
    const head = lanesRef.current.get(id)?.[0];
    if (control.flushing || head === undefined || head.held) return;

    /** Patch the sent entry (no-op when it was removed meanwhile). */
    const patch = (fields: Partial<QueueEntry>) => update(id, (list) =>
      list.map((e) => (e.id === head.id ? { ...e, ...fields } : e)));

    clearTimeout(control.timer);
    control.timer = undefined;
    control.flushing = true;
    patch({ sending: true });
    // Fire-and-forget the submit, then remove by id on success.
    void submitRef.current(head.text, id)
      .then(() => {
        control.attempts = 0;
        // Edited while it was being sent: the old words went, the new ones stay queued.
        update(id, (list) => list
          .filter((entry) => entry.id !== head.id || entry.text !== head.text)
          .map((entry) => (entry.id === head.id ? { ...entry, sending: undefined } : entry)));
      })
      .catch((err: unknown) => {
        const desc = describeFailure(err);
        patch({ sending: undefined });
        // A deliberate abort (/clear) clears the queue itself.
        if (desc.aborted) return;
        if (quietWhenBusy && AUTO_RETRY_CODES.has(desc.code)) return;
        // The answer came after this message lost its place, or after the page
        // closed: a retry scheduled now would send something else, or nobody's.
        if (AUTO_RETRY_CODES.has(desc.code) && (!mounted.current || lanesRef.current.get(id)?.[0]?.id !== head.id)) {
          control.attempts = 0;
          return;
        }
        const attempt = control.attempts;
        if (AUTO_RETRY_CODES.has(desc.code) && attempt < QUEUE_RETRY_DELAYS_MS.length) {
          control.attempts = attempt + 1;
          // Busy clears within a second or two (drain + autosave), so the
          // backoff ladder rules; a rate limit's server-given wait wins.
          const serverWait = desc.code === 'rate_limited' ? desc.retryAfterMs ?? 0 : 0;
          const delay = Math.max(QUEUE_RETRY_DELAYS_MS[attempt]!, serverWait);
          patch({ error: 'Waiting for the session to finish the last turn…', retrying: true });
          control.timer = setTimeout(() => send(id, false), delay);
          return;
        }
        control.attempts = 0;
        // No answer (connection lost, timeout) is not a refusal. Nor is a 5xx
        // without an AFK error code: a proxy can send it after AFK accepted.
        if (desc.status === undefined || /^http_5/.test(desc.code)) { patch({ held: 'unconfirmed', retrying: false, error: undefined }); return; }
        // Keep the entry so the user can retry, edit or remove it.
        patch({ error: `Not sent: ${desc.message}`, retrying: false });
      })
      .finally(() => {
        control.flushing = false;
      });
  }, [controlOf, update]);

  const flush = useCallback(async () => {
    if (isLive) send(sessionId, false);
  }, [isLive, send, sessionId]);

  const reconcile = useCallback((id: string) => {
    if (isSendable(lanesRef.current.get(id))) send(id, true);
  }, [send]);

  const retry = useCallback(() => {
    const control = controlOf(sessionId);
    if (control.flushing || !lanesRef.current.has(sessionId)) return;
    control.attempts = 0;
    // One click releases one message. The others kept from before a reload may
    // also be queued in a duplicate of this tab, so each needs its own click.
    update(sessionId, ([head, ...rest]) => [{ ...head!, error: undefined, retrying: false, held: undefined }, ...rest]);
    void flush();
  }, [controlOf, flush, sessionId, update]);

  const counts = useMemo(() => new Map([...lanes].map(([id, list]) => [id, list.length])), [lanes]);
  const sendable = useMemo(() => new Set([...lanes].filter(([, list]) => isSendable(list)).map(([id]) => id)), [lanes]);

  return {
    entries: lanes.get(sessionId) ?? NO_ENTRIES, enqueue, moveItemUp, moveItemDown, removeItem, editItem,
    clear, retry, flush, counts, sendable, reconcile,
  };
}
