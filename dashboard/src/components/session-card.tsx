import { useId } from 'react';
import { cn } from '@/lib/utils';
import type { SessionSummary, SessionStatusGroup } from '@/types/api';
import {
  SessionStatusBadge,
  classifySession,
} from './session-status-badge';
import { RotateCcw } from 'lucide-react';
import { sessionDisplayTitle } from '@/lib/session-title';
import { TerminalBadge } from './attached-status';

/** Format a date as relative time ("2m ago", "3h ago", "Jan 5"). */
function relativeTime(iso: string): string {
  const now = Date.now();
  const then = new Date(iso).getTime();
  const diffSec = Math.floor((now - then) / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

/** Extract the last path segment from a cwd for display. */
function cwdLabel(cwd: string): string {
  const segments = cwd.replace(/\/+$/, '').split('/');
  return segments[segments.length - 1] ?? cwd;
}

export function SessionCard({
  session,
  pendingSessionIds,
  busySessionIds,
  selected,
  onSelect,
  onResume,
  running = false,
}: {
  running?: boolean;
  session: SessionSummary;
  pendingSessionIds: Set<string>;
  busySessionIds?: Set<string>;
  selected: boolean;
  onSelect: (id: string) => void;
  /** Called when the Resume button is clicked on a readonly session. */
  onResume?: (sessionId: string) => void;
}) {
  const titleId = useId();
  const status: SessionStatusGroup = classifySession(session, pendingSessionIds, busySessionIds);
  // A live session with no title has not run its first turn yet (its title
  // comes from the first user message in the ledger), so it is "new", not
  // anonymous.
  const title = sessionDisplayTitle(session, session.mode === 'live' ? 'New session' : 'Untitled session');

  return (
    <div
      className={cn(
        'group relative flex w-full flex-wrap items-center rounded-xl border transition-colors focus-within:z-10',
        selected ? 'border-border bg-card shadow-sm' : 'border-transparent hover:bg-secondary',
      )}
    >
      {selected && <span aria-hidden="true" className="pointer-events-none absolute inset-y-3 left-0 w-0.75 rounded-full bg-brand" />}
      <button
        type="button"
        onClick={() => onSelect(session.id)}
        aria-current={selected ? 'true' : undefined}
        className="flex min-h-14 min-w-0 grow basis-36 flex-col justify-center gap-1 rounded-xl px-3 py-2 text-left"
      >
        <span
          id={titleId}
          title={title}
          className={cn(
            'line-clamp-2 wrap-anywhere text-sm leading-snug text-foreground',
            selected && 'forced-colors:underline',
            selected || status === 'needs-input' ? 'font-semibold' : 'font-medium',
          )}
        >
          {title}
        </span>
        <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <SessionStatusBadge status={status} running={running} className="shrink-0 border-0 bg-transparent p-0" />
          {session.mode === 'attached' && <TerminalBadge />}
          {session.updatedAt && (
            <time dateTime={session.updatedAt} className="shrink-0 tabular-nums">
              {relativeTime(session.updatedAt)}
            </time>
          )}
          {(session.cwd || session.model) && (
            <span className="flex min-w-0 grow basis-24 items-center justify-between gap-2 font-mono">
              {session.cwd && <span className="truncate" title={session.cwd}>{cwdLabel(session.cwd)}</span>}
              {session.model && <span className="truncate" title={session.model}>{session.model}</span>}
            </span>
          )}
        </span>
      </button>

      {/* Keep Resume visible and separate from selection, including on touch. */}
      {session.mode === 'readonly' && session.alive !== true && onResume && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onResume(session.id); }}
          className="tap afk-press my-1 mr-2 ml-auto flex min-h-11 items-center gap-1 rounded-full border border-input bg-card px-2.5 text-xs font-semibold text-brand hover:bg-secondary"
          title="Resume this session"
          aria-label="Resume this session"
          aria-describedby={titleId}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          Resume
        </button>
      )}
    </div>
  );
}
