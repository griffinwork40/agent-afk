import { PanelLeft, PanelLeftClose, Plus } from 'lucide-react';
import { listNavItems } from '@/lib/nav-registry';
import { cn } from '@/lib/utils';
import type { SessionStatusGroup, SessionSummary } from '@/types/api';
import { SessionCard } from './session-card';
import { classifySession } from './session-status-badge';

const groups = [
  { status: 'needs-input', heading: 'Waiting' },
  { status: 'active', heading: 'Live' },
  { status: 'completed', heading: 'Earlier' },
] as const;

export function Sidebar({
  sessions,
  pendingSessionIds,
  busySessionIds,
  selectedSessionId,
  onSelectSession,
  onResumeSession,
  activeNav,
  onNavChange,
  collapsed,
  onToggleCollapse,
  onNewSession,
  starting = false,
  runningSessionId,
}: {
  onNewSession?: () => void;
  starting?: boolean;
  runningSessionId?: string | null;
  sessions: SessionSummary[];
  pendingSessionIds: Set<string>;
  busySessionIds?: Set<string>;
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
  /** Called when user clicks Resume on a readonly session card. */
  onResumeSession?: (sessionId: string) => void;
  activeNav: string;
  onNavChange: (nav: string) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
}) {
  const toggleLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  const ToggleIcon = collapsed ? PanelLeft : PanelLeftClose;
  const showSessions = activeNav === 'sessions' && !collapsed;
  const byStatus: Record<SessionStatusGroup, SessionSummary[]> = {
    'needs-input': [], active: [], completed: [],
  };
  if (showSessions) {
    for (const session of sessions) {
      byStatus[classifySession(session, pendingSessionIds, busySessionIds)].push(session);
    }
  }

  return (
    <aside
      aria-label="Workspace"
      className={cn(
        'flex h-full max-w-[85vw] shrink-0 flex-col overflow-y-auto bg-sidebar motion-safe:transition-[width] duration-200 ease-soft',
        collapsed ? 'w-16' : 'w-72',
      )}
    >
      <div className={cn('flex h-16 shrink-0 items-center', collapsed ? 'justify-center' : 'justify-between px-4')}>
        {!collapsed && (
          <div className="flex items-center gap-2.5">
            <img src="/brand-mark.svg" alt="" width={28} height={28} />
            <span className="afk-display text-xl">AFK</span>
          </div>
        )}
        <button
          type="button"
          onClick={onToggleCollapse}
          className="tap afk-press hidden size-11 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground md:inline-flex"
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-expanded={!collapsed}
        >
          <ToggleIcon className="size-4.5" aria-hidden="true" />
        </button>
      </div>

      {onNewSession && (
        <button
          type="button"
          onClick={onNewSession}
          disabled={starting}
          title="Start a new chat"
          className={cn(
            'tap afk-press flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-full bg-brand text-sm font-semibold text-primary-foreground shadow-sm hover:shadow-md disabled:cursor-wait',
            collapsed ? 'mx-2.5' : 'mx-3',
          )}
        >
          <Plus className="size-4.5 shrink-0" aria-hidden="true" />
          <span className={collapsed ? 'sr-only' : undefined}>{starting ? 'Starting…' : 'New chat'}</span>
        </button>
      )}

      <nav aria-label="Views" className={cn('grid shrink-0 gap-1 py-3', collapsed ? 'px-2.5' : 'grid-cols-2 px-3')}>
        {listNavItems().map((item) => (
          <button
            type="button"
            key={item.id}
            onClick={() => onNavChange(item.id)}
            className={cn(
              'tap afk-press relative flex min-h-11 min-w-0 items-center gap-2 rounded-xl border text-left text-sm',
              collapsed ? 'justify-center' : 'px-2.5',
              activeNav === item.id
                ? 'border-border bg-card font-semibold text-foreground shadow-sm before:absolute before:inset-y-3 before:left-0 before:w-0.75 before:rounded-full before:bg-brand forced-colors:underline'
                : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground',
            )}
            title={collapsed ? item.label : undefined}
            aria-label={item.label}
            aria-current={activeNav === item.id ? 'page' : undefined}
          >
            <item.icon className={cn('size-4 shrink-0', activeNav === item.id && 'text-brand')} aria-hidden="true" />
            {!collapsed && <span className="wrap-anywhere">{item.label}</span>}
          </button>
        ))}
      </nav>

      {showSessions && (sessions.length === 0 ? (
        <p className="px-3 py-6 text-center text-sm text-muted-foreground">No sessions found</p>
      ) : (
        // Keep a single sibling list: moving between groups must not remount a focused card.
        <ul aria-label="Sessions" className="afk-scroll min-h-24 flex-1 scroll-py-2 overflow-y-auto overscroll-contain px-3 pb-3">
          {groups.flatMap(({ status, heading }) => byStatus[status].map((session, index) => (
            <li key={session.id} className="pt-0.5">
              {index === 0 && (
                <h2 className="afk-eyebrow flex items-center gap-3 px-3 pt-2 pb-1.5 after:h-px after:flex-1 after:bg-border">
                  {heading}
                </h2>
              )}
              <SessionCard
                session={session}
                pendingSessionIds={pendingSessionIds}
                busySessionIds={busySessionIds}
                selected={selectedSessionId === session.id}
                running={runningSessionId === session.id}
                onSelect={onSelectSession}
                onResume={onResumeSession}
              />
            </li>
          )))}
        </ul>
      ))}
    </aside>
  );
}
