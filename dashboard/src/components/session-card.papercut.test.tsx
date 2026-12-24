/**
 * Papercut tests for session-card: resume button always visible (D7),
 * and aria-label present on action buttons (D8 is in message-actions.papercut.test.tsx).
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SessionCard } from './session-card';
import type { SessionSummary } from '@/types/api';

const readonlySession: SessionSummary = {
  id: 's-past',
  mode: 'readonly',
  title: 'Past session',
  alive: false,
  updatedAt: new Date().toISOString(),
};

const liveSession: SessionSummary = {
  id: 's-live',
  mode: 'live',
  title: 'Live session',
  updatedAt: new Date().toISOString(),
};

describe('SessionCard resume button (D7)', () => {
  it('is always visible (not opacity-0) on a readonly session', () => {
    render(
      <SessionCard
        session={readonlySession}
        pendingSessionIds={new Set()}
        selected={false}
        onSelect={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    const btn = screen.getByRole('button', { name: 'Resume this session' });
    expect(btn).toBeInTheDocument();
    // Must not carry the opacity-0 class that made it hover-only before the fix.
    expect(btn.className).not.toContain('opacity-0');
  });

  it('has an accessible aria-label', () => {
    render(
      <SessionCard
        session={readonlySession}
        pendingSessionIds={new Set()}
        selected={false}
        onSelect={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Resume this session' })).toBeInTheDocument();
  });

  it('is not rendered for a live session', () => {
    render(
      <SessionCard
        session={liveSession}
        pendingSessionIds={new Set()}
        selected={false}
        onSelect={vi.fn()}
        onResume={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Resume this session' })).toBeNull();
  });
});
