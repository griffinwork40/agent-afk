/**
 * Tests for the "Jump to latest" scroll pill in app.tsx.
 *
 * Issue #6102 item 1: nothing tested the class that hides the pill while a
 * dock field has focus on touch phones. The pill is only rendered when
 * `showScrollButton` is true; existing test mocks always returned false for
 * that flag, so the pill was never exercised.
 *
 * These tests verify:
 *   1. The pill renders when showScrollButton is true (smoke).
 *   2. The wrapper div carries the hiding class
 *      `max-md:pointer-coarse:group-has-[:is(textarea,input):focus]/dock:hidden`.
 *      Removing that class (or misspelling it) makes test 2 fail — that is the
 *      regression guard the issue asked for.
 *   3. The pill shows "New messages" when hasNewContent is true.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { App } from './app';
import { clearCommandsCache } from './components/composer';
import { apiFetch } from './lib/api';

// ---------------------------------------------------------------------------
// Module mocks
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
    sessions: [{ id: 'sess-pill', mode: 'live' as const, title: 'Pill session' }],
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
    enqueue: vi.fn(),
    flush: vi.fn(),
    clear: vi.fn(),
    entries: [],
    moveItemUp: vi.fn(),
    moveItemDown: vi.fn(),
    removeItem: vi.fn(),
    editItem: vi.fn(),
    counts: new Map(),
    sendable: new Set(),
    reconcile: vi.fn(),
  }),
}));

// useScrollPin is backed by a plain object whose fields the tests mutate
// directly in beforeEach — avoids nested vi.mock() calls (which are hoisted).
const mockScrollPin = {
  containerRef: { current: null } as { current: HTMLDivElement | null },
  scrollToBottom: vi.fn(),
  isPinned: false,
  showScrollButton: true,
  hasNewContent: false,
  notifyNewContent: vi.fn(),
};

vi.mock('./hooks/use-scroll-pin', () => ({
  useScrollPin: () => mockScrollPin,
}));

// ---------------------------------------------------------------------------
// Per-test setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  clearCommandsCache();

  // Reset scroll-pin state.
  mockScrollPin.showScrollButton = true;
  mockScrollPin.hasNewContent = false;
  mockScrollPin.isPinned = false;

  // apiFetch: return enough for ModelSelector (/api/models) and Composer
  // (/api/commands). Without this ModelSelector throws "Cannot read properties
  // of undefined (reading 'then')" because vi.fn() returns undefined.
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    if (String(url) === '/api/models') return { models: [] };
    if (String(url) === '/api/commands') return { commands: [] };
    return {};
  });

  // fetch (global): the SSE stream that useTranscript opens when a session is
  // selected. Without this the dock never mounts. Return a noop stream.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    body: new ReadableStream({ start() {} }),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Helper: render App, select the session, wait for the pill button.
// ---------------------------------------------------------------------------

/**
 * Render App, click the session card (session title appears in both the
 * desktop and mobile sidebars — use getAllByText[0] like app.controls.test.tsx),
 * and return the pill wrapper div.
 */
async function renderAndGetPillWrapper(): Promise<HTMLElement> {
  render(<App />);
  const btn = (await screen.findAllByText('Pill session'))[0]!.closest('button')!;
  btn.click();
  const pillButton = await screen.findByRole('button', { name: /jump to latest/i }, { timeout: 3000 });
  const wrapper = pillButton.parentElement;
  if (wrapper === null) throw new Error('Pill button has no parent element');
  return wrapper;
}

/** Select the session without expecting the pill to appear. */
async function renderAndSelectSession(): Promise<void> {
  render(<App />);
  const btn = (await screen.findAllByText('Pill session'))[0]!.closest('button')!;
  btn.click();
  // Wait for the dock to mount (composer textarea appears).
  await screen.findByRole('textbox', {}, { timeout: 3000 });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('App — Jump to latest pill', () => {
  it('renders the pill button when showScrollButton is true', async () => {
    await renderAndGetPillWrapper();
    expect(screen.getByRole('button', { name: /jump to latest/i })).toBeTruthy();
  });

  /**
   * Regression guard for issue #6102 item 1.
   *
   * The wrapper div at app.tsx:413 must carry the class
   *   max-md:pointer-coarse:group-has-[:is(textarea,input):focus]/dock:hidden
   * which hides the pill on touch phones while a dock field has keyboard focus.
   *
   * If that class is removed or misspelled, this test fails — that is the
   * regression the issue asked us to guard against.
   */
  it('pill wrapper carries the touch-keyboard hiding class (app.tsx:413)', async () => {
    const wrapper = await renderAndGetPillWrapper();
    expect(wrapper.className).toContain(
      'max-md:pointer-coarse:group-has-[:is(textarea,input):focus]/dock:hidden',
    );
  });

  it('pill does not render when showScrollButton is false', async () => {
    mockScrollPin.showScrollButton = false;
    await renderAndSelectSession();
    // The dock is mounted but the pill wrapper is conditional on showScrollButton.
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /jump to latest|new messages/i }),
      ).toBeNull();
    });
  });

  it('pill shows "Jump to latest" label when hasNewContent is false', async () => {
    await renderAndGetPillWrapper();
    expect(screen.getByRole('button', { name: 'Jump to latest' })).toBeTruthy();
  });

  it('pill shows "New messages" label when hasNewContent is true', async () => {
    mockScrollPin.hasNewContent = true;
    render(<App />);
    const btn = (await screen.findAllByText('Pill session'))[0]!.closest('button')!;
    btn.click();
    expect(
      await screen.findByRole('button', { name: 'New messages' }, { timeout: 3000 }),
    ).toBeTruthy();
  });
});
