import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { ArrowDown, SquarePen } from 'lucide-react';
import { Sidebar } from './components/sidebar';
import { getNavItem } from './lib/nav-registry';
import { CommandPalette } from './components/command-palette';
import { KeyboardShortcuts } from './components/keyboard-shortcuts';
import { SessionMeter } from './components/session-meter';
import { MemoryView } from './components/memory-view';
import { SchedulesView } from './components/schedules-view';
import { BgJobsView } from './components/bg-jobs-view';
import { HandoffsView } from './components/handoffs-view';
import { SettingsView } from './components/settings-view';
import { Composer } from './components/composer';
import { ApprovalCards } from './components/approval-cards';
import { QuestionAnnouncer, WaitingElsewhere } from './components/waiting-questions';
import { QueuePanel } from './components/queue-panel';
import { MobileSidebar, HamburgerButton } from './components/mobile-sidebar';
import { ToastProvider, useToast } from './components/toast';
import { ErrorBoundary } from './components/error-boundary';
import { useSessions } from './hooks/use-sessions';
import { usePendingApprovals } from './hooks/use-pending-approvals';
import { useTranscript } from './hooks/use-transcript';
import { useScrollPin } from './hooks/use-scroll-pin';
import { useQueue } from './hooks/use-queue';
import { useChatActivity } from './hooks/use-chat-activity';
import { useViewTitle } from './hooks/use-view-title';
import { useCommandOutputs } from './hooks/use-command-outputs';
import { useSessionUrl } from './hooks/use-session-url';
import { SessionContent } from './components/session-content';
import { newestRewindIds } from './components/transcript-view';
import { ConnectionBanner } from './components/connection-banner';
import { ChoiceDialog } from './components/choice-dialog';
import { CommandProgress } from './components/command-progress';
import { apiFetch, ApiError } from './lib/api';
import { useReportFailure } from './hooks/use-report-failure';
import type { CommandResponse, ThinkingUiMode } from './types/command-wire';
import { useRewind } from './hooks/use-rewind';
import { useTabNotification } from './hooks/use-tab-notification';
import { sessionDisplayTitle } from './lib/session-title';
import { AttachedStatus } from './components/attached-status';


export function App() {
  return (
    <ToastProvider>
      <Dashboard />
    </ToastProvider>
  );
}

function Dashboard() {
  const { sessions: serverSessions, loading, refresh: refreshSessions } = useSessions();
  const [sessionUpdates, setSessionUpdates] = useState<Record<string, { model?: string; title?: string; titleExplicit?: boolean; thinkingUi?: ThinkingUiMode }>>({});
  const sessions = serverSessions.map((session) => ({ ...session, ...sessionUpdates[session.id] }));
  const { approvals: allApprovals, pendingSessionIds } = usePendingApprovals();
  const { toast } = useToast();
  const reportFailure = useReportFailure();

  const [activeNav, setActiveNav] = useState('sessions');
  const [selectedSessionId, setSelectedSessionId] = useSessionUrl();
  const [prefill, setPrefill] = useState<{ text: string; nonce: number; sessionId: string }>();
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  // Memoize so handleNewSession's dep array only invalidates when the
  // selected session's data actually changes, not on every render cycle.
  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedSessionId, serverSessions, sessionUpdates],
  );
  const resetEpochs = useRef<Record<string, number>>({});
  const clearStartedAt = useRef<Record<string, number>>({});
  const pendingClearReset = useRef<Record<string, boolean>>({});
  const { items, totals, status, turnActive, liveTurns, choices, progress, attach } = useTranscript(selectedSessionId, () => {
    if (!selectedSessionId) return;
    resetEpochs.current[selectedSessionId] = (resetEpochs.current[selectedSessionId] ?? 0) + 1;
    clearCmdItems(selectedSessionId, pendingClearReset.current[selectedSessionId]);
    pendingClearReset.current[selectedSessionId] = false;
    dropQueue(selectedSessionId);
    prevTurnsRef.current = 0;
  });
  const { containerRef, scrollToBottom, isPinned, showScrollButton, hasNewContent, notifyNewContent } = useScrollPin();

  // Per-tab command outputs survive reload without sending local UI state to the server.
  const { itemsFor: cmdItemsFor, addItem: addCmdItem, clearItems: clearCmdItems } = useCommandOutputs();
  const cmdItems = cmdItemsFor(selectedSessionId);
  const [answeredChoice, setAnsweredChoice] = useState<string | null>(null);
  const activeChoice = status === 'open' && selectedSession?.mode === 'live'
    ? choices.find((choice) => `${selectedSessionId}:${choice.corrId}` !== answeredChoice) : undefined;
  useEffect(() => { setAnsweredChoice(null); setPrefill(undefined); setNewSessionCwd(undefined); }, [selectedSessionId]);
  useEffect(() => {
    if (answeredChoice && !choices.some((choice) => `${selectedSessionId}:${choice.corrId}` === answeredChoice)) {
      setAnsweredChoice(null);
    }
  }, [choices, selectedSessionId, answeredChoice]);


  // Auto-scroll when new transcript items arrive and user is pinned to the bottom.
  // When not pinned, arm the "New messages" pill so the user knows content arrived.
  // Layout effect: scroll in the same commit that appends a live draft, so the
  // draft is never painted below the fold (content-visibility:auto skips it).
  useEffect(() => {
    if (isPinned) scrollToBottom();
    else notifyNewContent();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, cmdItems.length]);
  useEffect(() => { scrollToBottom(); }, [selectedSessionId, scrollToBottom]);
  useEffect(() => { if (selectedSessionId) setActiveNav('sessions'); }, [selectedSessionId]);

  const visibleSessionId = activeNav === 'sessions' ? selectedSessionId : null;
  // A question belongs to the chat that asked it. One without a chat id (an
  // older sender) shows in whichever chat is open, or it could never be answered.
  // The same goes for a chat that cannot be opened to answer (not listed, or ended).
  const canOpen = (id: string) => sessions.some((s) => s.id === id && s.mode !== 'readonly');
  const approvals = allApprovals.filter((a) => !a.sessionId || a.sessionId === selectedSessionId || !canOpen(a.sessionId));
  const elsewhere = allApprovals.filter((a) => a.sessionId && a.sessionId !== visibleSessionId && canOpen(a.sessionId));
  const titleOf = (id: string) => {
    const session = sessions.find((s) => s.id === id);
    return session ? sessionDisplayTitle(session, 'New session') : 'Another chat';
  };
  useViewTitle(
    activeNav === 'sessions' && selectedSession ? titleOf(selectedSession.id) : getNavItem(activeNav)?.title ?? 'AFK',
    pendingSessionIds.size,
  );
  // "Answer" on a question from another chat: open that chat, then focus its card.
  const [answerIn, setAnswerIn] = useState<string | null>(null);
  useEffect(() => {
    if (answerIn === null || visibleSessionId !== answerIn || !selectedSession) return;
    setAnswerIn(null);
    document.querySelector<HTMLElement>('[data-testid="composer-dock"] [role="dialog"]')?.focus();
  }, [answerIn, visibleSessionId, selectedSession]);

  const handleNavigate = (nav: string) => {
    if (!getNavItem(nav)) return;
    setActiveNav(nav);
    setMobileSidebarOpen(false);
  };

  const handleSelectSession = (id: string) => {
    setSelectedSessionId(id);
    setActiveNav('sessions');
    setMobileSidebarOpen(false);
  };

  // Terminal sessions: the REPL's own state is authoritative (it also covers queued turns).
  const attached = selectedSession?.mode === 'attached';
  const isBusy = turnActive || (attached && attach !== undefined && attach.turnState !== 'idle');

  // Retry / edit-and-resend via POST /api/sessions/:id/rewind.
  const { retry, editAndResend } = useRewind(selectedSessionId ?? '', isBusy);

  // Tab title badge + Web Notification when a turn finishes in a hidden tab.
  useTabNotification({
    liveTurns,
    sessionTitle: selectedSession?.title,
    isSelected: true,
  });

  // A refused rewind (409) must surface, never fail silently.
  const rewindFailed = (err: unknown) => {
    const message = err instanceof ApiError && typeof err.body?.['message'] === 'string' ? err.body['message'] : err instanceof Error ? err.message : '';
    toast(message ? `Could not rewind: ${message}` : 'Could not rewind', 'error');
  };

  const [selectedModel, setSelectedModel] = useState<string>();
  const currentModel = selectedSession?.model ?? selectedModel;
  // Server cwd received from the session create response; used to show the
  // folder chip on the welcome screen before the first turn completes and the
  // session list is refreshed with the real cwd from the ledger meta record.
  const [newSessionCwd, setNewSessionCwd] = useState<string | undefined>();

  const handleCommandOutput = (input: string, response: CommandResponse) => {
    if (!selectedSessionId) return;
    if (response.control.kind === 'clear') {
      prevTurnsRef.current = 0;
      // Preserve this confirmation only if its SSE boundary is still pending.
      pendingClearReset.current[selectedSessionId] =
        clearStartedAt.current[selectedSessionId] === (resetEpochs.current[selectedSessionId] ?? 0);
    }
    addCmdItem(selectedSessionId, input, response, items.length);
    const metadata = response.session;
    if (metadata) {
      setSessionUpdates((prev) => ({
        ...prev,
        [selectedSessionId]: {
          ...prev[selectedSessionId],
          ...(metadata.model !== undefined ? { model: metadata.model } : {}),
          ...(metadata.name !== undefined ? { title: metadata.name, titleExplicit: metadata.nameExplicit === true } : {}),
          ...(metadata.thinkingUi !== undefined ? { thinkingUi: metadata.thinkingUi } : {}),
        },
      }));
    }
  };

  /** Navigate to a session returned by /fork or /resume. */
  const handleNavigateToSession = useCallback((targetSessionId: string) => {
    setSelectedSessionId(targetSessionId);
    setActiveNav('sessions');
    // The new session is not in the polled list yet; refresh now rather than
    // leaving it shown as unknown/read-only for up to one poll interval.
    refreshSessions();
  }, [refreshSessions, setSelectedSessionId]);

  /** Handle /exit: deselect and refresh so the session shows as ended now. */
  const handleSessionEnded = useCallback(() => {
    // Deselect so the user sees the sidebar and picks their next session.
    setSelectedSessionId(null);
    refreshSessions();
  }, [refreshSessions, setSelectedSessionId]);

  /**
   * Resume a past session from the sidebar Resume button through the
   * dedicated resume route, then select the new live session. Errors are
   * surfaced as a notice rather than swallowed.
   */
  const handleResumeFromSidebar = useCallback(async (pastSessionId: string) => {
    try {
      const result = await apiFetch<{ session: { id: string } }>(
        `/api/sessions/${encodeURIComponent(pastSessionId)}/resume`,
        { method: 'POST' },
      );
      setSelectedSessionId(result.session.id);
      refreshSessions();
    } catch (err) {
      toast(err instanceof Error ? `Could not resume: ${err.message}` : 'Could not resume this session', 'error');
    }
  }, [toast, refreshSessions, setSelectedSessionId]);

  const handleNewSession = useCallback(async () => {
    // D1: if we are already on an empty live session (no title, no turns yet),
    // reuse it rather than piling up idle rows in the sidebar. A session is
    // considered "empty" when it has no explicit title and the transcript has
    // not received any items yet. This is the safer change vs. deferred
    // server-creation because it requires no protocol change.
    if (selectedSession?.mode === 'live' && !selectedSession.title && items.length === 0 && status === 'open') {
      setActiveNav('sessions');
      setMobileSidebarOpen(false);
      return;
    }

    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      const result = await apiFetch<{ session: { id: string } }>('/api/sessions', {
        method: 'POST', body: JSON.stringify(selectedModel ? { model: selectedModel } : {}),
      });
      // Invariant: navigate only after creation succeeds; failed starts keep the current chat.
      setSelectedSessionId(result.session.id);
      setActiveNav('sessions');
      setMobileSidebarOpen(false);
      // Capture server cwd immediately so the welcome screen folder chip shows
      // before the first turn completes and refreshSessions updates the list.
      setNewSessionCwd((result.session as { cwd?: string }).cwd);
      await refreshSessions(); // the composer needs the new row; do not wait for the 5 s poll
    } catch (err) {
      // D9: use reportFailure so raw JSON bodies are described, not surfaced verbatim.
      reportFailure(err, { prefix: 'Could not start chat' });
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, [selectedModel, selectedSession, items, status, setSelectedSessionId, refreshSessions, reportFailure]);

  // Per chat: /clear aborts that chat's queued message while it is being sent.
  // Switching chats does not: the message is already addressed to its own chat.
  const abortRef = useRef(new Map<string, AbortController>());

  const submitPrompt = useCallback(async (text: string, sessionId: string) => {
    const controller = new AbortController();
    abortRef.current.set(sessionId, controller);
    try {
      await apiFetch(`/api/sessions/${sessionId}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
    } finally {
      if (abortRef.current.get(sessionId) === controller) abortRef.current.delete(sessionId);
    }
  }, []);

  const queue = useQueue({
    submit: submitPrompt,
    isLive: selectedSession?.mode === 'live',
    sessionId: selectedSessionId ?? '',
  });
  /** The conversation is gone: its messages must not reach the next one. */
  const dropQueue = (id: string) => {
    queue.clear(id);
    abortRef.current.get(id)?.abort();
  };
  // Without its stream the open chat cannot know its turn ended; the list can.
  const selectedBusy = status === 'open' ? isBusy : selectedSession?.busy ?? isBusy;
  const busySessionIds = useChatActivity({
    sessions, selectedSessionId, selectedBusy, sendable: queue.sendable, reconcile: queue.reconcile,
  });
  const turnFailed = !isBusy && (status === 'open' ? newestRewindIds(items).failure !== undefined : selectedSession?.lastTurnFailed === true);

  // Track the previous liveTurns value to detect new turn completions.
  const prevTurnsRef = useRef(0);

  // Invariant: a chat switch must not read the old chat's turn count as a turn
  // the new chat just finished. useTranscript resets the count a render later.
  useEffect(() => {
    prevTurnsRef.current = liveTurns;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on a switch
  }, [selectedSessionId]);

  // Flush the queue when a live turn completes.
  useEffect(() => {
    if (liveTurns > prevTurnsRef.current) {
      void queue.flush();
    }
    prevTurnsRef.current = liveTurns;
  }, [liveTurns, queue.flush]);

  const sidebarContent = (
    <Sidebar
      sessions={sessions}
      pendingSessionIds={pendingSessionIds}
      busySessionIds={busySessionIds}
      queuedCounts={queue.counts}
      selectedSessionId={selectedSessionId}
      onSelectSession={handleSelectSession}
      onResumeSession={(id) => void handleResumeFromSidebar(id)}
      activeNav={activeNav}
      onNavChange={handleNavigate}
      collapsed={sidebarCollapsed}
      failedSessionId={turnFailed ? selectedSessionId : null}
      onNewSession={() => void handleNewSession()}
      starting={starting}
      onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
    />
  );

  return (
    <div className="flex h-dvh overflow-hidden">
      <QuestionAnnouncer approvals={allApprovals} visibleSessionId={visibleSessionId} titleOf={titleOf} />
      <CommandPalette
        onNavigate={handleNavigate}
        sessions={sessions}
        onSelectSession={handleSelectSession}
        {...((selectedSession?.mode === 'live' || attached) && selectedSessionId
          ? { onInsertCommand: (text: string) => { setActiveNav('sessions'); setPrefill({ text, nonce: Date.now(), sessionId: selectedSessionId }); } }
          : {})}
      />
      <KeyboardShortcuts onNavigate={handleNavigate} />

      {/* Desktop sidebar */}
      <div className="hidden md:block">{sidebarContent}</div>

      {/* Mobile sidebar */}
      <MobileSidebar
        open={mobileSidebarOpen}
        onClose={() => setMobileSidebarOpen(false)}
      >
        <Sidebar sessions={sessions} pendingSessionIds={pendingSessionIds}
          busySessionIds={busySessionIds} queuedCounts={queue.counts}
          selectedSessionId={selectedSessionId} onSelectSession={handleSelectSession}
          onResumeSession={(id) => void handleResumeFromSidebar(id)} activeNav={activeNav}
          onNavChange={handleNavigate} collapsed={false} onToggleCollapse={() => undefined}
          failedSessionId={turnFailed ? selectedSessionId : null}
          onNewSession={() => void handleNewSession()} starting={starting} />
      </MobileSidebar>

      <ErrorBoundary label="this view" variant="pane" resetKey={`${activeNav}:${selectedSessionId ?? ''}`}>
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <ConnectionBanner />
        <WaitingElsewhere approvals={elsewhere} visibleSessionId={visibleSessionId} titleOf={titleOf}
          onGo={(id) => { handleSelectSession(id); setAnswerIn(id); }} />
        {/* Top bar */}
        <header className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b px-3 md:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <HamburgerButton
              className="md:hidden"
              onClick={() => setMobileSidebarOpen(true)}
            />
            {activeNav === 'sessions' && selectedSession ? (
              <>
                <StreamStatusDot status={status} running={isBusy} waiting={approvals.length > 0} failed={turnFailed} />
                <h1 className="min-w-0 truncate text-sm font-medium text-foreground" title={selectedSession.title ?? undefined}>
                  {sessionDisplayTitle(selectedSession, 'New session')}
                </h1>
                {selectedSession.model && (
                  <span className="hidden shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-secondary-foreground sm:inline-block" title="Session model">
                    {selectedSession.model}
                  </span>
                )}
              </>
            ) : (
              <h1 className="text-sm font-medium text-muted-foreground">
                {getNavItem(activeNav)?.title}
              </h1>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {/* Phones: one-tap new chat (the sidebar button lives in the closed drawer). */}
            <button type="button" onClick={() => void handleNewSession()} disabled={starting}
              title="New chat" aria-label="New chat"
              className="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50 md:hidden">
              <SquarePen className="h-4 w-4" />
            </button>
            {activeNav === 'sessions' && selectedSession && (
              <SessionMeter totals={totals} className="hidden lg:flex" />
            )}
            {/* P1-9 cross-lane: text-foreground/70 gives ≥4.5:1 on bg-secondary (was text-muted-foreground = 4.17). */}
            <kbd className="hidden rounded border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-foreground/70 sm:inline-block">
              ⌘K
            </kbd>
          </div>
        </header>

        {/* Content area */}
        <div className="relative flex flex-1 flex-col overflow-hidden">
          <div ref={containerRef} data-testid="transcript-scroll" tabIndex={0} aria-label="Conversation transcript" className="relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
            <div className="flex-1">
              {activeNav === 'sessions' && (
                <SessionContent
                  loading={loading}
                  sessions={sessions}
                  selectedSession={selectedSession}
                  selectedSessionId={selectedSessionId}
                  onCloseSession={() => setSelectedSessionId(null)}
                  items={items}
                  cmdItems={cmdItems}
                  totals={totals}
                  status={status}
                  turnActive={turnActive}
                  thinkingUi={selectedSession?.thinkingUi}
                  onNewSession={() => void handleNewSession()}
                  starting={starting}
                  onSuggest={(text) => { if (selectedSessionId) setPrefill({ text, nonce: Date.now(), sessionId: selectedSessionId }); }}
                  onRetry={() => { scrollToBottom(); void retry(lastUserText(items)).catch(rewindFailed); }}
                  onEdit={(text) => { scrollToBottom(); void editAndResend(text).catch(rewindFailed); }}
                  isBusy={isBusy}
                  currentModel={currentModel}
                  serverCwd={selectedSession?.cwd ?? newSessionCwd}
                />
              )}
              {activeNav === 'sessions' && selectedSession && status === 'open' &&
                <CommandProgress progress={progress} />}

              {activeNav === 'memory' && <MemoryView />}
              {activeNav === 'schedules' && <SchedulesView />}
              {activeNav === 'jobs' && <BgJobsView />}
              {activeNav === 'handoffs' && <HandoffsView />}
              {activeNav === 'settings' && <SettingsView />}
            </div>

          </div>
            {activeNav === 'sessions' && selectedSession?.mode === 'readonly' && queue.entries.length > 0 && (
              <div className="shrink-0 border-t px-4 py-2">
                <p role="status" className="text-sm text-foreground">This chat ended before these messages were sent. Copy what you need, then remove them.</p>
                <QueuePanel queue={queue} />
              </div>
            )}
            {/* Invariant: only the transcript scrolls; turn controls stay in the viewport. */}
            {activeNav === 'sessions' && selectedSession && selectedSession.mode !== 'readonly' && (
              <div className="group/dock relative shrink-0 pb-[env(safe-area-inset-bottom)]" data-testid="composer-dock">
                {showScrollButton && (
                  // Anchored to the dock, so it clears the composer at any height. On touch phones a
                  // focused text field means the keyboard is up and the dock sits mid-screen, where
                  // the pill would cover body text, so it hides until the field loses focus. Match
                  // fields only, not focus-within: tapping the pill must not hide it before its click.
                  <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-2 max-md:pointer-coarse:group-has-[:is(textarea,input):focus]/dock:hidden">
                    <button
                      onClick={scrollToBottom}
                      aria-label={hasNewContent ? 'New messages' : 'Jump to latest'}
                      className="pointer-events-auto flex items-center gap-1.5 whitespace-nowrap rounded-full bg-brand px-3 py-2 text-xs font-medium text-primary-foreground shadow-lg"
                    >
                      <ArrowDown className="size-3" />
                      {hasNewContent ? 'New messages' : 'Jump to latest'}
                    </button>
                  </div>
                )}
                {approvals.length > 0 && (
                  <ApprovalCards approvals={approvals} />
                )}
                {attached && <AttachedStatus state={attach} />}
                <Composer
                  key={selectedSession.id}
                  sessionId={selectedSession.id}
                  prefill={prefill?.sessionId === selectedSession.id ? prefill : undefined}
                  sessionMode={selectedSession.mode}
                  isBusy={isBusy}
                  queue={attached ? undefined : queue}
                  onModelSelect={setSelectedModel}
                  currentModel={currentModel}
                  onPromptSent={scrollToBottom}
                  onEscapeIdle={() => containerRef.current?.focus()}
                  onCommandStart={(input) => {
                    scrollToBottom();
                    if (/^\/clear(?:\s|$)/.test(input)) {
                      clearStartedAt.current[selectedSession.id] = resetEpochs.current[selectedSession.id] ?? 0;
                    }
                  }}
                  onCommandOutput={handleCommandOutput}
                  onCleared={() => dropQueue(selectedSession.id)}
                  onToast={(msg) => toast(msg, 'info')}
                  onNavigate={handleNavigateToSession}
                  onSessionEnded={handleSessionEnded}

                />
              </div>
            )}
        </div>
      </main>
      </ErrorBoundary>
      {activeNav === 'sessions' && selectedSessionId && activeChoice &&
        <ChoiceDialog key={`${selectedSessionId}:${activeChoice.corrId}`} sessionId={selectedSessionId}
          request={activeChoice} onAnswered={() => setAnsweredChoice(`${selectedSessionId}:${activeChoice.corrId}`)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------


/** State of the open chat, named for screen readers and on hover. */
function StreamStatusDot({ status, running, waiting, failed }: { status: string; running: boolean; waiting: boolean; failed: boolean }) {
  if (status === 'open') {
    const [label, colour] = waiting ? ['Waiting for you', 'bg-status-blocked']
      : running ? ['Working', 'bg-status-running animate-pulse']
        : failed ? ['Last turn failed', 'bg-status-failed'] : ['Ready', 'bg-status-running'];
    return <span role="img" aria-label={label} className={`size-2 shrink-0 rounded-full ${colour}`} title={label} />;
  }
  if (status === 'connecting' || status === 'reconnecting') {
    return <span className="size-2 animate-pulse rounded-full bg-status-blocked" title={status} />;
  }
  if (status === 'ended') {
    return <span className="size-2 rounded-full bg-muted-foreground" title="Session ended" />;
  }
  return null;
}

/** The newest user prompt as displayed (the ledger's typed `input`). */
function lastUserText(items: readonly { kind: string; text?: string }[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (items[i]!.kind === 'user') return items[i]!.text;
  return undefined;
}

