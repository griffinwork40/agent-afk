/**
 * Status strip above the composer for a session running in a terminal
 * (mode 'attached'): the REPL's own queue (read-only; the terminal owns it),
 * an approval-wait notice, and a reconnecting notice.
 */
import type { AttachStatePayload } from '@/types/attach-wire';

export function AttachedStatus({ state }: { state: AttachStatePayload | undefined }) {
  if (!state) return null;
  const notices: string[] = [];
  if (!state.connected) notices.push('Reconnecting to the terminal session…');
  else if (state.promptId) notices.push('Waiting for your answer: reply above or in the terminal');
  else if (state.turnState === 'blocked') notices.push('Waiting for approval in the terminal');
  if (notices.length === 0 && state.queued.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 border-t border-border/50 px-4 py-2 text-xs" data-testid="attached-status">
      {notices.map((n) => (
        <p key={n} role="status" className="font-medium text-status-blocked">{n}</p>
      ))}
      {state.queued.length > 0 && (
        <>
          <p className="text-[0.625rem] font-medium uppercase tracking-wider text-muted-foreground">
            Queued in terminal ({state.queued.length})
          </p>
          <ol className="flex flex-col gap-0.5">
            {state.queued.map((text, i) => (
              <li key={`${i}:${text}`} className="truncate rounded bg-secondary px-2 py-1 text-foreground/80" title={text}>{text}</li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}

/** Small list badge marking a session that runs in a terminal. */
export function TerminalBadge() {
  return (
    <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[0.625rem] text-foreground/80" title="Running in a terminal; driven from here through the REPL">
      Terminal
    </span>
  );
}
