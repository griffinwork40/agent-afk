/**
 * Tab title badge + Web Notification when a turn finishes while the tab is hidden.
 *
 * Invariant: notification permission is NEVER requested by this hook. The
 * caller must request permission in response to a direct user gesture (e.g.
 * a "Enable notifications" button click) before notifications will fire.
 * Silent permission-check is fine; silent permission-request is not.
 *
 * Contract: wire once per session view. When `liveTurns` increments and
 * `document.hidden` is true, the document title gains a "(✓) " prefix and —
 * if Notification.permission === 'granted' — a push notification is sent.
 * The badge is cleared on window focus.
 *
 * lib/document-title.ts owns the title, so the badge survives a view change.
 */

import { useEffect, useRef } from 'react';
import { clearTitleBadge, setTitleBadge } from '@/lib/document-title';

const BADGE_PREFIX = '(✓) ';

export interface UseTabNotificationOptions {
  /** Increments when a live (non-replay) turn completes. */
  liveTurns: number;
  /** Used as the notification body text. */
  sessionTitle?: string;
  /** Whether the session is currently active/selected. */
  isSelected?: boolean;
}

export function useTabNotification({
  liveTurns,
  sessionTitle,
  isSelected,
}: UseTabNotificationOptions): void {
  const prevLiveTurnsRef = useRef(liveTurns);

  // Clear badge on focus.
  useEffect(() => {
    function onFocus() {
      clearTitleBadge(BADGE_PREFIX);
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Badge + notify when a new live turn finishes while hidden.
  useEffect(() => {
    const prev = prevLiveTurnsRef.current;
    prevLiveTurnsRef.current = liveTurns;

    // Only act when liveTurns actually incremented (skip initial render).
    if (liveTurns <= prev) return;

    // Only notify when the tab is hidden (or the session is not the selected one).
    if (!document.hidden && isSelected !== false) return;

    // Update title badge.
    setTitleBadge(BADGE_PREFIX);

    // Push notification if permission was already granted.
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const n = new Notification('afk — turn complete', {
          body: sessionTitle ? `Session: ${sessionTitle}` : 'A turn finished.',
          tag: 'afk-turn-complete',
        });
        // Auto-close after 5 s to avoid notification pile-up.
        setTimeout(() => n.close(), 5000);
      } catch {
        // Notification API is available but failed (e.g. SW not registered). Ignore.
      }
    }
  }, [liveTurns, sessionTitle, isSelected]);
}
