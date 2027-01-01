/**
 * Queued messages survive a reload of their own tab.
 *
 * Kept in sessionStorage, so they are private to one tab and go when it
 * closes. Like composer drafts, they never leave the browser.
 *
 * Invariant: nothing restored here is sent without a click. The page cannot
 * know what happened while it was gone: a message that was on its way may have
 * been accepted, and sending it again would run the work twice.
 */
import type { QueueEntry } from '@/hooks/use-queue';

const KEY = 'afk:queue';

type Lanes = ReadonlyMap<string, readonly QueueEntry[]>;
interface StoredEntry { text: string; unconfirmed?: true }

export const RELOADED_NOTICE = 'Kept from before the page reloaded. Sent only when you choose Send now.';
export const UNCONFIRMED_NOTICE = 'This may already have been sent. Check the chat, then send or remove it.';

export function saveQueue(lanes: Lanes): void {
  try {
    if (lanes.size === 0) { sessionStorage.removeItem(KEY); return; }
    const stored = [...lanes].map(([id, list]) => [id, list.map((e): StoredEntry => ({
      text: e.text, ...(e.sending || e.held === 'unconfirmed' ? { unconfirmed: true as const } : {}),
    }))]);
    sessionStorage.setItem(KEY, JSON.stringify(stored));
  } catch {
    // Blocked or full storage: the queue still works, it just does not survive a
    // reload. Drop the older copy, or a reload would bring back sent messages.
    try { sessionStorage.removeItem(KEY); } catch { /* blocked: nothing was saved */ }
  }
}

/** Entries saved by this tab, all held. Anything unreadable is ignored. */
export function loadQueue(nextId: () => number): Map<string, QueueEntry[]> {
  const lanes = new Map<string, QueueEntry[]>();
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(stored)) return lanes;
    for (const lane of stored as unknown[]) {
      if (!Array.isArray(lane) || typeof lane[0] !== 'string' || !Array.isArray(lane[1])) continue;
      const entries = (lane[1] as unknown[]).flatMap((raw): QueueEntry[] => {
        const { text, unconfirmed } = (raw ?? {}) as Partial<StoredEntry>;
        return typeof text === 'string' && text !== '' ? [{ id: nextId(), text, held: unconfirmed ? 'unconfirmed' : 'reloaded' }] : [];
      });
      if (entries.length > 0) lanes.set(lane[0], entries);
    }
  } catch {
    // Same as above.
  }
  return lanes;
}
