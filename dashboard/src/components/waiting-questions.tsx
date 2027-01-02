/**
 * Questions that wait for the user, told everywhere they might be.
 *
 * An agent that asks something stops until it is answered, so the question
 * must reach someone who is in another chat, in Settings, or not looking at
 * the screen. The card itself belongs to its own chat (approval-cards.tsx).
 */
import { useEffect, useRef, useState } from 'react';
import { HelpCircle } from 'lucide-react';
import { approvalSummary } from '@/lib/approval-text';
import type { PendingApproval } from '@/types/api';

interface WaitingProps {
  approvals: readonly PendingApproval[];
  /** The chat on screen, or null when another view is showing. */
  visibleSessionId: string | null;
  titleOf: (sessionId: string) => string;
}

/**
 * Invariant: this region is mounted for the life of the app and only its text
 * changes. Screen readers announce changes INSIDE a live region they already
 * know; a region inserted together with its text is often skipped.
 *
 * Each question is announced once, when it first appears. Answering it, or
 * walking between views, says nothing.
 */
export function QuestionAnnouncer({ approvals, visibleSessionId, titleOf }: WaitingProps) {
  // `n` remounts the text, so two questions with the same words are both announced.
  const [{ n, message }, setMessage] = useState({ n: 0, message: '' });
  const announced = useRef(new Set<string>());
  const context = useRef({ visibleSessionId, titleOf });
  context.current = { visibleSessionId, titleOf };

  useEffect(() => {
    const fresh = approvals.filter((a) => !announced.current.has(a.id));
    announced.current = new Set(approvals.map((a) => a.id));
    if (approvals.length === 0) { setMessage((m) => (m.message ? { n: m.n, message: '' } : m)); return; }
    if (fresh.length === 0) return;
    const text = fresh.map((a) => {
      const here = !a.sessionId || a.sessionId === context.current.visibleSessionId;
      return here ? approvalSummary(a) : `${context.current.titleOf(a.sessionId!)} needs you. ${approvalSummary(a)}`;
    }).join('. ');
    setMessage((m) => ({ n: m.n + 1, message: text }));
  }, [approvals]);

  return <div aria-live="polite" aria-atomic="true" className="sr-only" data-testid="question-announcer">{message && <span key={n}>{message}</span>}</div>;
}

/** One line per chat, outside the one on screen, that is waiting for an answer. */
export function WaitingElsewhere({ approvals, visibleSessionId, titleOf, onGo }: WaitingProps & { onGo: (sessionId: string) => void }) {
  const first = new Map<string, PendingApproval>();
  for (const a of approvals) {
    if (a.sessionId && a.sessionId !== visibleSessionId && !first.has(a.sessionId)) first.set(a.sessionId, a);
  }
  if (first.size === 0) return null;
  return (
    <section aria-label="Waiting for you" className="max-h-[30dvh] shrink-0 overflow-y-auto border-b border-status-blocked/30 bg-status-blocked/10">
      <ul>
        {[...first].map(([sessionId, approval]) => (
          <li key={sessionId} className="flex items-center gap-2.5 px-3 py-1.5 text-sm md:px-4">
            <HelpCircle aria-hidden="true" className="size-4 shrink-0 text-status-blocked" />
            <p className="min-w-0 flex-1 truncate text-foreground">
              <strong className="font-semibold">{titleOf(sessionId)}</strong>{' '}
              <span>{approvalSummary(approval)}</span>
            </p>
            <button type="button" onClick={() => onGo(sessionId)}
              aria-label={`Answer in ${titleOf(sessionId)}`}
              className="min-h-6 shrink-0 rounded-md px-2.5 py-1 text-xs font-medium text-foreground underline underline-offset-2 pointer-coarse:min-h-11">
              Answer
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
