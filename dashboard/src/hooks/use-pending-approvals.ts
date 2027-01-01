import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { isAuthRejected, onAuthRejected } from '@/lib/auth-latch';
import type { PendingApproval } from '@/types/api';

const POLL_INTERVAL_MS = 1_000;

interface PendingResponse {
  pending: PendingApproval[];
}

/**
 * Poll GET /api/pending every second for elicitation cards.
 *
 * Returns the set of pending session IDs for status classification, plus
 * the full approval objects for rendering approval cards later (Phase 4).
 */
export function usePendingApprovals(): {
  approvals: PendingApproval[];
  pendingSessionIds: Set<string>;
} {
  const [approvals, setApprovals] = useState<PendingApproval[]>([] as PendingApproval[]);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  const fetch_ = useCallback(async () => {
    try {
      const data = await apiFetch<PendingResponse>('/api/pending');
      setApprovals(data.pending);
    } catch {
      // Deliberately silent: this polls every second, so a toast per failure
      // would spam. A dead server is already visible through the stream status
      // and through any action the user takes (those report their failures);
      // the last known approvals stay on screen until a poll succeeds.
    }
  }, []);

  useEffect(() => {
    if (isAuthRejected()) return;
    void fetch_();
    timerRef.current = setInterval(() => void fetch_(), POLL_INTERVAL_MS);
    const unsubscribe = onAuthRejected(() => clearInterval(timerRef.current));
    return () => { unsubscribe(); clearInterval(timerRef.current); };
  }, [fetch_]);

  const pendingSessionIds = new Set(
    approvals.map((a) => a.sessionId).filter((id): id is string => !!id),
  );

  return { approvals, pendingSessionIds };
}
