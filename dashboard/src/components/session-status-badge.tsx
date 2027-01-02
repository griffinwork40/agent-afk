import { cn } from '@/lib/utils';
import type { SessionSummary, SessionStatusGroup } from '@/types/api';

/** Plain text colour: red words on a red tint stay under 4.5:1 in both themes. */
const FAILED = { label: 'Failed', className: 'bg-status-failed/20 text-foreground border-status-failed/50' };
/** Alive in another program that does not say what it is doing. */
const OPEN = { label: 'Open', className: 'bg-muted text-muted-foreground border-border' };

const statusConfig: Record<
  SessionStatusGroup,
  { label: string; className: string }
> = {
  'needs-input': {
    label: 'Needs Input',
    className:
      'bg-status-blocked/20 text-status-blocked border-status-blocked/30',
  },
  active: {
    label: 'Idle',
    className:
      'bg-status-running/20 text-status-running border-status-running/30',
  },
  completed: {
    label: 'Done',
    className: 'bg-muted text-muted-foreground border-border',
  },
};

export function classifySession(
  session: SessionSummary,
  pendingSessionIds: Set<string>,
  busySessionIds?: ReadonlySet<string>,
): SessionStatusGroup {
  if (pendingSessionIds.has(session.id)) return 'needs-input';
  // A live session waiting for input is "Idle" (active), never "Done": it
  // can still take a prompt. Whether a turn is in flight is the badge's
  // separate `running` flag, which clears the moment the turn ends or is
  // stopped. A busy session is active even before its summary reports live.
  if (session.mode === 'live' || session.alive || busySessionIds?.has(session.id)) return 'active';
  return 'completed';
}

/**
 * Invariant: never claim "Idle" without evidence. A session of another program
 * whose activity we cannot see (`busy` absent) says "Open" instead.
 */
export function activityKnown(session: SessionSummary): boolean {
  return session.mode === 'live' || session.busy !== undefined;
}

export function SessionStatusBadge({
  status,
  className,
  running = false,
  failed = false,
  activityUnknown = false,
}: {
  status: SessionStatusGroup;
  running?: boolean;
  /** The newest turn ended in an error. */
  failed?: boolean;
  /** See activityKnown(). */
  activityUnknown?: boolean;
  className?: string;
}) {
  const config = status !== 'active' || running ? statusConfig[status] : failed ? FAILED : activityUnknown ? OPEN : statusConfig.active;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium',
        config.className,
        className,
      )}
    >
      {status === 'active' && running && (
        <span className="size-1.5 animate-pulse rounded-full bg-current" />
      )}
      {status === 'active' && running ? 'Running' : config.label}
    </span>
  );
}
