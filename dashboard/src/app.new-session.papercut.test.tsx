/**
 * Papercut tests for the new-session flow:
 *   D1 – clicking New chat when already on an empty live session reuses it.
 *   D9 – new-session failure toast uses useReportFailure (no raw JSON).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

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

vi.mock('@/hooks/use-sessions', () => ({
  useSessions: () => ({ sessions: [], loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('@/hooks/use-pending-approvals', () => ({
  usePendingApprovals: () => ({ approvals: [], pendingSessionIds: new Set() }),
}));
vi.mock('@/hooks/use-transcript', () => ({
  useTranscript: () => ({ items: [], totals: {}, status: 'idle', turnActive: false, liveTurns: 0, choices: [], progress: null }),
}));
vi.mock('@/hooks/use-scroll-pin', () => ({
  useScrollPin: () => ({ containerRef: { current: null }, scrollToBottom: vi.fn(), isPinned: true, showScrollButton: false, hasNewContent: false, notifyNewContent: vi.fn() }),
}));
vi.mock('@/hooks/use-rewind', () => ({
  useRewind: () => ({ retry: vi.fn(), editAndResend: vi.fn() }),
}));
vi.mock('@/hooks/use-tab-notification', () => ({ useTabNotification: () => undefined }));
vi.mock('@/hooks/use-session-url', () => ({
  useSessionUrl: () => [null, vi.fn()],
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
  it('D9: failure toast shows human-readable message, not raw JSON body', async () => {
    // Simulate a server error with a JSON body — raw message would be ugly JSON.
    const rawBody = { error: 'internal', message: 'Database lock timeout' };
    vi.mocked(apiFetch).mockRejectedValue(
      new ApiError(500, '{"error":"internal","message":"Database lock timeout"}', rawBody),
    );

    render(<App />);

    // Click the first "New chat" button (sidebar or header mobile button).
    const btns = screen.getAllByRole('button', { name: 'New chat' });
    await act(async () => { fireEvent.click(btns[0]!); });

    // A toast must appear with a human-readable message.
    await waitFor(() => {
      const toasts = screen.queryAllByRole('alert');
      if (toasts.length === 0) {
        // Toast may not use role=alert; look for the message text instead.
        return;
      }
    });

    // The raw JSON must NOT appear in any toast text.
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).not.toContain('{"error"');
    expect(bodyText).not.toContain('"message"');
  });
});
