/**
 * Papercut tests for the new-session flow:
 *   D1  – clicking New chat when already on an empty live session reuses it.
 *   D1b – same guard fires when status flips to 'open' after the first render.
 *   D9  – new-session failure toast uses useReportFailure (no raw JSON).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { useSessions } from '@/hooks/use-sessions';
import type { useTranscript } from '@/hooks/use-transcript';
import type { useSessionUrl } from '@/hooks/use-session-url';

// ---- module mocks -----------------------------------------------------------

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
  ApiError: class ApiError extends Error {
    status: number;
    body: Record<string, unknown> | undefined;
    rawBody: string;
    constructor(status: number, message: string, body?: Record<string, unknown>) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.body = body;
      this.rawBody = message;
    }
  },
}));

const mockUseSessions = vi.fn<typeof useSessions>(() => ({ sessions: [], loading: false, error: null, refresh: vi.fn() }));
vi.mock('@/hooks/use-sessions', () => ({
  useSessions: (...args: Parameters<typeof useSessions>) => mockUseSessions(...args),
}));
vi.mock('@/hooks/use-pending-approvals', () => ({
  usePendingApprovals: () => ({ approvals: [], pendingSessionIds: new Set() }),
}));
const mockUseTranscript = vi.fn<typeof useTranscript>(() => ({ items: [], totals: { costUsd: 0, durationMs: 0, turns: 0 }, status: 'closed', error: null, turnActive: false, liveTurns: 0, choices: [], progress: [], attach: undefined, clear: vi.fn() }));
vi.mock('@/hooks/use-transcript', () => ({
  useTranscript: (...args: Parameters<typeof useTranscript>) => mockUseTranscript(...args),
}));
vi.mock('@/hooks/use-scroll-pin', () => ({
  useScrollPin: () => ({ containerRef: { current: null }, scrollToBottom: vi.fn(), isPinned: true, showScrollButton: false, hasNewContent: false, notifyNewContent: vi.fn() }),
}));
vi.mock('@/hooks/use-rewind', () => ({
  useRewind: () => ({ retry: vi.fn(), editAndResend: vi.fn() }),
}));
vi.mock('@/hooks/use-tab-notification', () => ({ useTabNotification: () => undefined }));
const mockUseSessionUrl = vi.fn<typeof useSessionUrl>(() => [null, vi.fn()]);
vi.mock('@/hooks/use-session-url', () => ({
  useSessionUrl: (...args: Parameters<typeof useSessionUrl>) => mockUseSessionUrl(...args),
}));
vi.mock('@/hooks/use-command-outputs', () => ({
  useCommandOutputs: () => ({ itemsFor: () => [], addItem: vi.fn(), clearItems: vi.fn() }),
}));
vi.mock('@/hooks/use-queue', () => ({
  useQueue: () => ({ enqueue: vi.fn(), clear: vi.fn(), flush: vi.fn(), items: [] }),
}));
vi.mock('@/components/session-content', () => ({ SessionContent: () => <div data-testid="session-content" /> }));
vi.mock('@/components/composer', () => ({ Composer: () => null }));
vi.mock('@/components/command-palette', () => ({ CommandPalette: () => null }));
vi.mock('@/components/keyboard-shortcuts', () => ({ KeyboardShortcuts: () => null }));
vi.mock('@/components/mobile-sidebar', () => ({
  MobileSidebar: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  HamburgerButton: () => null,
}));

import { apiFetch, ApiError } from '@/lib/api';
import { App } from './app';

describe('New chat (D1 + D9)', () => {
  it('D1b: guard fires when status changes to "open" after the first render (stale-closure regression)', async () => {
    // Regression guard for the missing `status` dep in handleNewSession's
    // useCallback (dep array: [..., status, ...]). The bug scenario:
    //   1. Component mounts with status='closed' (stream not yet connected).
    //   2. Stream connects → status becomes 'open'.
    //   3. User clicks "New chat" — the guard (status === 'open') must fire
    //      and suppress the POST, reusing the existing empty live session.
    // Without `status` in the dep array the callback keeps the stale 'closed'
    // value and the POST fires, creating a duplicate session.
    const sessionId = 's-live-empty-late';
    // Stable setter so setSelectedSessionId stays identity-equal across renders,
    // ensuring the dep array only invalidates on the status change.
    const stableSetSessionId = vi.fn();
    mockUseSessionUrl.mockImplementation(() => [sessionId, stableSetSessionId]);

    mockUseSessions.mockReturnValue({
      sessions: [{ id: sessionId, mode: 'live', title: undefined, model: undefined }],
      loading: false,
      error: null,
      refresh: vi.fn(),
    });

    // Mount with status='closed' (stream not yet open).
    mockUseTranscript.mockReturnValue({
      items: [], totals: { costUsd: 0, durationMs: 0, turns: 0 }, status: 'closed',
      error: null, turnActive: false, liveTurns: 0, choices: [], progress: [],
      attach: undefined, clear: vi.fn(),
    });

    vi.mocked(apiFetch).mockResolvedValue({ session: { id: sessionId } });

    const { rerender } = render(<App />);

    // Stream connects — status flips to 'open'.
    mockUseTranscript.mockReturnValue({
      items: [], totals: { costUsd: 0, durationMs: 0, turns: 0 }, status: 'open',
      error: null, turnActive: false, liveTurns: 0, choices: [], progress: [],
      attach: undefined, clear: vi.fn(),
    });
    await act(async () => { rerender(<App />); });

    // Click "New chat" — guard must see the current 'open' status and suppress POST.
    const btns = screen.getAllByRole('button', { name: 'New chat' });
    await act(async () => { fireEvent.click(btns[0]!); });

    expect(vi.mocked(apiFetch)).not.toHaveBeenCalledWith('/api/sessions', expect.anything());
  });

  it('D1: clicking New chat on an empty open live session reuses it instead of creating a new one', async () => {
    // Set up a live session with no title and an open SSE connection.
    const sessionId = 's-live-empty';
    mockUseSessionUrl.mockReturnValue([sessionId, vi.fn()]);
    mockUseSessions.mockReturnValue({
      sessions: [{ id: sessionId, mode: 'live', title: undefined, model: undefined }],
      loading: false,
      error: null,
      refresh: vi.fn(),
    });
    // Transcript has no items and the stream is open — this is the guard condition.
    mockUseTranscript.mockReturnValue({
      items: [], totals: { costUsd: 0, durationMs: 0, turns: 0 }, status: 'open', error: null, turnActive: false, liveTurns: 0, choices: [], progress: [], attach: undefined, clear: vi.fn(),
    });

    // apiFetch should NOT be called if the guard fires.
    vi.mocked(apiFetch).mockResolvedValue({ session: { id: sessionId } });

    render(<App />);

    const btns = screen.getAllByRole('button', { name: 'New chat' });
    await act(async () => { fireEvent.click(btns[0]!); });

    // Guard must have fired: no POST to /api/sessions.
    expect(vi.mocked(apiFetch)).not.toHaveBeenCalledWith(
      '/api/sessions',
      expect.anything(),
    );
  });

  it('D9: failure toast shows human-readable message, not raw JSON body', async () => {
    // Reset to default mocks (no selected session, transcript idle).
    mockUseSessionUrl.mockReturnValue([null, vi.fn()]);
    mockUseSessions.mockReturnValue({ sessions: [], loading: false, error: null, refresh: vi.fn() });
    mockUseTranscript.mockReturnValue({
      items: [], totals: { costUsd: 0, durationMs: 0, turns: 0 }, status: 'closed', error: null, turnActive: false, liveTurns: 0, choices: [], progress: [], attach: undefined, clear: vi.fn(),
    });

    // Simulate a server error with a JSON body — raw message would be ugly JSON.
    const rawBody = { error: 'internal', message: 'Database lock timeout' };
    vi.mocked(apiFetch).mockRejectedValue(
      new ApiError(500, '{"error":"internal","message":"Database lock timeout"}', rawBody),
    );

    render(<App />);

    // Click the first "New chat" button (sidebar or header mobile button).
    const btns = screen.getAllByRole('button', { name: 'New chat' });
    await act(async () => { fireEvent.click(btns[0]!); });

    // A toast must appear with a human-readable message (not raw JSON).
    await waitFor(() => {
      expect(document.body.textContent).toContain('Could not start chat');
    });

    // The raw JSON must NOT appear in any toast text.
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).not.toContain('{"error"');
    expect(bodyText).not.toContain('"message"');
  });
});
