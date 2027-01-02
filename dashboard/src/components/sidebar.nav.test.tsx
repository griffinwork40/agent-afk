import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@/types/api';
import { Sidebar } from './sidebar';

const sessions: SessionSummary[] = [
  { id: 'past', mode: 'readonly', title: 'Old notes' },
  { id: 'busy', mode: 'readonly', title: 'In progress', alive: true },
  { id: 'ask', mode: 'live', title: 'Review changes' },
  { id: 'live', mode: 'live', title: 'New work' },
];

function props() {
  return {
    sessions, activeNav: 'sessions', collapsed: false, selectedSessionId: 'ask',
    pendingSessionIds: new Set(['ask']), busySessionIds: new Set(['ask', 'busy']),
    runningSessionId: 'busy', onSelectSession: vi.fn(), onResumeSession: vi.fn(),
    onNavChange: vi.fn(), onToggleCollapse: vi.fn(), onNewSession: vi.fn(),
  };
}

describe('Session navigation', () => {
  it('prioritizes waiting sessions, preserves caller order within groups and keeps focus as rows move', () => {
    const sidebar = props();
    const { rerender } = render(<Sidebar {...sidebar} />);
    const list = within(screen.getByRole('list', { name: 'Sessions' }));
    expect(list.getAllByRole('heading').map(h => h.textContent)).toEqual(['Waiting', 'Live', 'Earlier']);
    const selected = list.getByRole('button', { name: /Review changes/ });
    const busy = list.getByRole('button', { name: /In progress/ });
    const idle = list.getByRole('button', { name: /New work/ });
    const past = list.getByRole('button', { name: /Old notes/ });
    expect(list.getAllByRole('button')).toEqual([
      selected, busy, idle, past, list.getByRole('button', { name: 'Resume this session' }),
    ]);
    expect(selected).toHaveAttribute('aria-current', 'true');
    expect(busy).not.toHaveAttribute('aria-current');
    expect(busy).toHaveTextContent('Running');
    selected.focus();
    rerender(<Sidebar {...sidebar} pendingSessionIds={new Set()} />);
    expect(list.queryByRole('heading', { name: 'Waiting' })).toBeNull();
    expect(list.getAllByRole('button')[1]).toBe(selected);
    expect(selected).toHaveFocus();
    expect(selected).toHaveAttribute('aria-current', 'true');
    fireEvent.click(idle);
    expect(sidebar.onSelectSession).toHaveBeenCalledWith('live');
  });

  it('groups a busy session as live before its summary catches up', () => {
    const sidebar = props();
    const session: SessionSummary = { id: 'busy', mode: 'readonly', title: 'Still working' };
    const { rerender } = render(<Sidebar {...sidebar} sessions={[session]} />);
    expect(screen.getByRole('heading')).toHaveTextContent('Live');
    const card = screen.getByRole('button', { name: /Still working/ });
    expect(card).toHaveTextContent('Running');
    rerender(<Sidebar {...sidebar} sessions={[session]} busySessionIds={new Set()} runningSessionId={null} />);
    expect(screen.getByRole('heading')).toHaveTextContent('Earlier');
    expect(screen.getByRole('button', { name: /Still working/ })).toBe(card);
    expect(card).not.toHaveTextContent('Running');
  });

  it('offers a separate, session-specific Resume action without changing selection', () => {
    const sidebar = props();
    render(<Sidebar {...sidebar} />);
    const resume = screen.getByRole('button', { name: 'Resume this session' });
    expect(resume).toHaveAccessibleDescription('Old notes');
    expect(resume).toHaveAttribute('type', 'button');
    fireEvent.click(resume);
    expect(sidebar.onResumeSession).toHaveBeenCalledWith('past');
    expect(sidebar.onSelectSession).not.toHaveBeenCalled();
  });

  it('keeps the icon-only rail operable and exposes loading and expansion state', () => {
    const sidebar = props();
    const { rerender } = render(<Sidebar {...sidebar} collapsed />);
    const toggle = screen.getByRole('button', { name: 'Expand sidebar' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(sidebar.onToggleCollapse).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(sidebar.onNewSession).toHaveBeenCalledOnce();
    rerender(<Sidebar {...sidebar} starting />);
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toHaveAttribute('aria-expanded', 'true');
  });
});
