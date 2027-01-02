/**
 * Main pane for the Sessions view: loading and empty states, and the
 * transcript with client-local command outputs interleaved at their anchors.
 */

import { useMemo } from 'react';
import { TranscriptView, newestRewindIds } from './transcript-view';
import { getStartedSessionsSeq, useSessionsHealth } from '@/hooks/sessions-health';
import { useStreamHealth } from '@/hooks/stream-health';
import { describeFailure } from './connection-banner';
import { CommandOutput } from './command-output';
import { interleaveCommands } from '@/lib/interleave-commands';
import type { CommandOutputItem } from '@/hooks/use-command-outputs';
import type { SessionSummary } from '@/types/api';
import type { TranscriptItem } from '@/lib/ledger-adapter';
import type { SessionTotals } from './session-meter';
import type { ThinkingUiMode } from '@/types/command-wire';

export function SessionContent({
  loading,
  sessions,
  selectedSession,
  selectedSessionId,
  onCloseSession,
  items,
  cmdItems,
  totals,
  status,
  turnActive,
  thinkingUi,
  onNewSession,
  starting,
  onSuggest,
  onRetry,
  onEdit,
  isBusy,
  currentModel,
  serverCwd,
}: {
  onNewSession?: () => void;
  starting?: boolean;
  onSuggest?: (text: string) => void;
  loading: boolean;
  sessions: SessionSummary[];
  selectedSession: SessionSummary | undefined;
  /** The id in the URL, which may match no listed session. */
  selectedSessionId?: string | null;
  /** Leave the current (missing) session and show the list/landing. */
  onCloseSession?: () => void;
  items: TranscriptItem[];
  cmdItems: CommandOutputItem[];
  totals: SessionTotals;
  status: string;
  turnActive: boolean;
  thinkingUi?: ThinkingUiMode;
  onRetry?: () => void;
  onEdit?: (text: string) => void;
  isBusy?: boolean;
  /** Model alias/name for the welcome screen (from server default or user selection). */
  currentModel?: string;
  /**
   * Server cwd from the session create response or the selected session.
   * Passed explicitly so the folder chip on the welcome screen is visible
   * immediately after a new session is created, before the first turn writes
   * the ledger meta record that populates session.cwd via listWebSessions.
   */
  serverCwd?: string;
}) {
  const missing = useSelectionMissing(selectedSessionId ?? null, selectedSession);
  const streamHealth = useStreamHealth();
  if (selectedSessionId && !selectedSession && missing) {
    return <SessionNotFound reason={missing} onNewSession={onNewSession} onClose={onCloseSession} starting={starting} />;
  }
  if (selectedSessionId && !selectedSession) {
    // Selected but not listed YET (first load, or a list refresh still in
    // flight): never fall through to the landing screen.
    return (
      <div className="flex h-full items-center justify-center" data-testid="session-pending">
        <div className="flex flex-col items-center gap-2 text-muted-foreground">
          <div className="size-6 animate-spin rounded-full border-2 border-current border-t-transparent" />
          <span className="text-sm">Opening session...</span>
        </div>
      </div>
    );
  }
  if (loading && !sessions.length) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="flex flex-col items-center gap-2 text-muted-foreground">
          <div className="size-6 animate-spin rounded-full border-2 border-current border-t-transparent" />
          <span className="text-sm">Loading sessions...</span>
        </div>
      </div>
    );
  }

  if (selectedSession && (items.length > 0 || cmdItems.length > 0)) {
    return (
      <TranscriptWithCommands
        sessionId={selectedSession.id}
        items={items}
        cmdItems={cmdItems}
        totals={totals}
        turnActive={turnActive}
        thinkingUi={thinkingUi}
        onRetry={onRetry}
        onEdit={onEdit}
        isBusy={isBusy}
      />
    );
  }
  if (selectedSession) {
    return (
      <div className="flex min-h-full items-center justify-center text-muted-foreground">
        <div className="flex min-w-0 flex-col items-center gap-2">
          {status === 'connecting' || status === 'reconnecting' ? (
            <>
              <div className="size-5 animate-spin rounded-full border-2 border-current border-t-transparent" />
              <span className="text-sm">Connecting to session...</span>
              {streamHealth.sessionId === selectedSession.id && streamHealth.reason && (
                <span className="max-w-sm text-center text-xs" data-testid="connecting-reason">
                  {describeFailure(streamHealth.reason)}
                </span>
              )}
            </>
          ) : selectedSession.mode === 'live' ? (
            <div className="afk-rise mx-auto w-full max-w-xl px-5 py-10 text-center">
              <h2 className="afk-display text-3xl text-foreground md:text-4xl">What can we work on?</h2>
              <WorkspaceChips cwd={selectedSession.cwd ?? serverCwd} model={currentModel} />
              <p className="mt-3 text-sm leading-relaxed">Ask a question, explore your project, or turn an idea into working code.</p>
              <div className="afk-suggestions mt-8 grid gap-3">
                {[
                  ['Explore this project', 'Give me a concise overview of this project and its architecture.'],
                  ['Find a bug', 'Help me investigate a bug. Ask me what is going wrong first.'],
                  ['Plan a feature', 'Help me plan a new feature. Ask me what I want to build.'],
                  ['Review my changes', 'Review my current changes for correctness and potential risks.'],
                ].map(([label, text]) => (
                  <button key={label} onClick={() => onSuggest?.(text!)}
                    className="afk-tile afk-press flex min-h-14 items-center justify-between gap-3 px-4 py-3 text-left text-sm font-medium text-foreground hover:border-brand hover:shadow-md">
                    {label}
                    <span aria-hidden="true" className="text-brand">→</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <span className="text-sm">No transcript data</span>
          )}
        </div>
      </div>
    );
  }
  // Derive working folder from any available session cwd.
  // Prefer serverCwd (from the create response or selected session) so the
  // folder chip shows immediately on the welcome screen without waiting for
  // the ledger meta record to propagate through listWebSessions.
  const anyCwd = serverCwd ?? sessions.find((s) => s.cwd)?.cwd;
  const folderName = folderNameOf(anyCwd);

  return (
    <div className="flex min-h-full items-center justify-center text-muted-foreground">
      <div className="afk-rise min-w-0 max-w-lg px-6 py-12 text-center">
        <img src="/brand-mark.svg" alt="" className="mx-auto mb-7 size-14" />
        <h2 className="afk-display text-4xl text-foreground md:text-5xl">Your next idea starts here</h2>
        {(folderName ?? currentModel) && (
          <p className="mt-2 flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground wrap-anywhere">
            {folderName && (
              <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-muted-foreground">{folderName}</span>
            )}
            {currentModel && (
              <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-muted-foreground">{currentModel}</span>
            )}
          </p>
        )}
        <p className="mt-4 text-sm leading-relaxed">Chat with an agent that can explore your project, explain code, and help you get things done. You stay in control.</p>
        <button onClick={onNewSession} disabled={starting}
          className="afk-press mt-8 min-h-12 rounded-full bg-brand px-7 text-sm font-semibold text-primary-foreground shadow-md hover:brightness-110 disabled:opacity-60">
          {starting ? 'Starting…' : 'New chat'}
        </button>
        {sessions.length > 0 && <p className="mt-4 text-xs">Or continue a conversation from the sidebar.</p>}
      </div>
    </div>
  );
}

/**
 * Renders SSE transcript items interleaved with client-local command output
 * items in insertion order. Command outputs appear after the transcript items
 * that were visible when the command ran (they are appended in real time).
 */
function TranscriptWithCommands({
  sessionId,
  items,
  cmdItems,
  totals,
  turnActive,
  thinkingUi,
  onRetry,
  onEdit,
  isBusy,
}: {
  sessionId: string;
  items: TranscriptItem[];
  cmdItems: CommandOutputItem[];
  totals: SessionTotals;
  turnActive: boolean;
  thinkingUi?: ThinkingUiMode;
  onRetry?: () => void;
  onEdit?: (text: string) => void;
  isBusy?: boolean;
}) {
  // Contract: outputs render at their anchor (see interleave-commands), and
  // only the first transcript segment carries the session meter.
  const segments = interleaveCommands(items, cmdItems);
  // Rewind targets span segments: only the newest prompt/answer overall.
  const rewindIds = newestRewindIds(items);
  const leadsWithCommand = segments[0]?.kind !== 'transcript';
  return (
    <div className="afk-measure afk-transcript flex flex-col wrap-anywhere">
      {leadsWithCommand && (
        <TranscriptView sessionId={sessionId} items={[]} totals={totals} hideEmptyState />
      )}
      {segments.map((seg, i) =>
        seg.kind === 'transcript' ? (
          <TranscriptView
            key={`t-${i}`}
            sessionId={sessionId}
            items={seg.items}
            {...(i === 0 ? { totals } : {})}
            turnActive={turnActive && i === segments.length - 1}
            hideEmptyState
            thinkingUi={thinkingUi}
            onRetry={onRetry}
            onEdit={onEdit}
            isBusy={isBusy}
            rewindIds={rewindIds}
          />
        ) : (
          <div key={`c-${seg.item.key}`} className="px-2 py-3">
            <CommandOutput input={seg.item.input} blocks={seg.item.response.blocks} />
          </div>
        ),
      )}
    </div>
  );
}

type MissingReason = 'absent' | 'invalid';

/**
 * Decide whether the selected id is definitively missing.
 *
 * Invariant: "absent" needs a session list that was REQUESTED after the id
 * was selected and came back without it. A list fetched earlier (still
 * loading, or in flight when a new chat was created) proves nothing, so the
 * not-found panel cannot flash on first load or right after "New chat".
 * "invalid" comes from the stream itself: 400 (malformed id) or 404.
 */
function useSelectionMissing(selectedSessionId: string | null, selectedSession: SessionSummary | undefined): MissingReason | null {
  const list = useSessionsHealth();
  const stream = useStreamHealth();
  // Deliberately keyed on the id only: the sequence at the moment of selection.
  const selectedAtSeq = useMemo(() => getStartedSessionsSeq(), [selectedSessionId]);
  if (!selectedSessionId || selectedSession) return null;
  if (stream.sessionId === selectedSessionId &&
      stream.reason?.kind === 'bad-request') return 'invalid';
  // A stream 404 means the session is gone from the server — treat as absent
  // ("Session not found") rather than invalid ("bad link").
  if (stream.sessionId === selectedSessionId &&
      stream.reason?.kind === 'not-found') return 'absent';
  if (list.loaded && list.shownSeq > selectedAtSeq) return 'absent';
  return null;
}

function SessionNotFound({ reason, onNewSession, onClose, starting }: {
  reason: MissingReason; onNewSession?: () => void; onClose?: () => void; starting?: boolean;
}) {
  return (
    <div className="flex h-full items-center justify-center text-muted-foreground" data-testid="session-not-found">
      <div role="status" className="max-w-md px-6 py-12 text-center">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">
          {reason === 'invalid' ? 'This session link is not valid' : 'Session not found'}
        </h2>
        <p className="mt-3 text-sm leading-relaxed">
          {reason === 'invalid'
            ? 'The address does not contain a session id this server understands. Check the link, or start over.'
            : 'This session is not on the afk server. It may have ended when the server restarted, or the link may be from another server.'}
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <button onClick={onNewSession} disabled={starting}
            className="min-h-11 rounded-xl bg-brand px-5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-brand/90 disabled:opacity-60">
            {starting ? 'Starting…' : 'New chat'}
          </button>
          <button onClick={onClose}
            className="min-h-11 rounded-xl border px-5 text-sm font-medium text-foreground transition-colors hover:bg-accent">
            Back to sessions
          </button>
        </div>
      </div>
    </div>
  );
}

/** Repo/folder name of a cwd (last path segment), or undefined. */
function folderNameOf(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const trimmed = cwd.replace(/[/\\]+$/, '');
  return trimmed.split(/[/\\]/).pop() || cwd;
}

/** Folder (repo name) + model chips for an empty session's welcome screen. */
export function WorkspaceChips({ cwd, model }: { cwd?: string; model?: string }) {
  const folder = folderNameOf(cwd);
  if (!folder && !model) return null;
  return (
    <p className="mt-2 flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground wrap-anywhere" data-testid="workspace-chips">
      {folder && <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-muted-foreground" title={cwd} data-testid="folder-chip">{folder}</span>}
      {model && <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-muted-foreground" data-testid="model-chip">{model}</span>}
    </p>
  );
}
