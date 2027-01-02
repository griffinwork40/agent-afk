/**
 * App-level regression test for issue #4333 (tab order).
 *
 * Verifies that pressing Escape in the rendered composer's textarea while the
 * session is idle moves real DOM focus to data-testid="transcript-scroll".
 * The wiring lives in app.tsx: onEscapeIdle={() => containerRef.current?.focus()}.
 * Removing that callback makes this test fail — that is the regression guard.
 *
 * Setup mirrors app.scroll-pill.test.tsx (same module mocks, same apiFetch stub,
 * same global fetch stub for the SSE stream).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { App } from './app';
import { clearCommandsCache } from './components/composer';
import { apiFetch } from './lib/api';

// ---------------------------------------------------------------------------
// Module mocks (identical shape to app.scroll-pill.test.tsx)
// ---------------------------------------------------------------------------

vi.mock('./lib/api', () => ({
  apiFetch: vi.fn(),
  getToken: () => null,
  ApiError: class ApiError extends Error {
    status: number;
    body: Record<string, unknown> | undefined;
    constructor(status: number, message: string, body?: Record<string, unknown>) {
      super(`API ${status}: ${message}`);
      this.name = 'ApiError';
      this.status = status;
      this.body = body;
    }
  },
}));

vi.mock('./hooks/use-sessions', () => ({
  useSessions: () => ({
    sessions: [{ id: 'sess-esc', mode: 'live' as const, title: 'Escape test session' }],
    loading: false,
  }),
}));

vi.mock('./hooks/use-pending-approvals', () => ({
  usePendingApprovals: () => ({ approvals: [], pendingSessionIds: new Set() }),
}));

vi.mock('./hooks/use-transcript', () => ({
  useTranscript: () => ({
    items: [],
    totals: { costUsd: 0, inputTokens: 0, outputTokens: 0, turns: 0 },
    status: 'idle',
    turnActive: false,
    liveTurns: 0,
    choices: [],
    progress: null,
    attach: undefined,
  }),
}));

vi.mock('./hooks/use-queue', () => ({
  useQueue: () => ({
    counts: new Map(),
    sendable: new Set(),
    reconcile: vi.fn(),
    enqueue: vi.fn(),
    flush: vi.fn(),
    clear: vi.fn(),
    entries: [],
    moveItemUp: vi.fn(),
    moveItemDown: vi.fn(),
    removeItem: vi.fn(),
    editItem: vi.fn(),
  }),
}));

vi.mock('./hooks/use-scroll-pin', () => ({
  useScrollPin: () => ({
    containerRef: { current: null },
    scrollToBottom: vi.fn(),
    isPinned: false,
    showScrollButton: false,
    hasNewContent: false,
    notifyNewContent: vi.fn(),
  }),
}));

// ---------------------------------------------------------------------------
// Per-test setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  clearCommandsCache();

  vi.mocked(apiFetch).mockImplementation(async (url) => {
    if (String(url) === '/api/models') return { models: [] };
    if (String(url) === '/api/commands') return { commands: [] };
    return {};
  });

  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    body: new ReadableStream({ start() {} }),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

describe('App — Escape in composer moves focus to transcript (#4333)', () => {
  it('focus lands on data-testid="transcript-scroll" after Escape in idle composer', async () => {
    render(<App />);

    // Select the session so the composer mounts.
    const btn = (await screen.findAllByText('Escape test session'))[0]!.closest('button')!;
    btn.click();

    // Wait for the composer textarea to appear.
    const ta = await screen.findByRole('textbox', {}, { timeout: 3000 });

    // Focus the textarea first (as a real user would have it focused).
    ta.focus();
    expect(document.activeElement).toBe(ta);

    // Press Escape while idle (isBusy=false from the transcript mock).
    fireEvent.keyDown(ta, { key: 'Escape' });

    // Focus must have moved to the transcript scroll container.
    const transcript = screen.getByTestId('transcript-scroll');
    expect(document.activeElement).toBe(transcript);
  });
});
