import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, renderHook } from '@testing-library/react';
import { AttachedStatus, TerminalBadge } from './attached-status';
import { Composer, clearCommandsCache } from './composer';
import { useAttachState } from '@/hooks/use-attach-state';
import * as api from '@/lib/api';

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
  ApiError: class ApiError extends Error {},
}));

beforeEach(() => {
  vi.clearAllMocks();
  clearCommandsCache();
});

describe('AttachedStatus', () => {
  it('shows the terminal queue and the approval notice', () => {
    render(<AttachedStatus state={{ type: 'attach_state', connected: true, turnState: 'blocked', queued: ['one', 'two'] }} />);
    expect(screen.getByText('Waiting for approval in the terminal')).toBeTruthy();
    expect(screen.getByText('Queued in terminal (2)')).toBeTruthy();
    expect(screen.getByText('two')).toBeTruthy();
  });

  it('renders nothing when idle with an empty queue', () => {
    const { container } = render(<AttachedStatus state={{ type: 'attach_state', connected: true, turnState: 'idle', queued: [] }} />);
    expect(container.innerHTML).toBe('');
  });

  it('shows a reconnecting notice when disconnected', () => {
    render(<AttachedStatus state={{ type: 'attach_state', connected: false, turnState: 'idle', queued: [] }} />);
    expect(screen.getByText(/Reconnecting/)).toBeTruthy();
  });

  it('badge reads Terminal', () => {
    render(<TerminalBadge />);
    expect(screen.getByText('Terminal')).toBeTruthy();
  });
});

describe('useAttachState', () => {
  it('returns the newest attach_state frame', () => {
    const { result } = renderHook(() => useAttachState([
      { type: 'attach_state', connected: true, turnState: 'busy', queued: ['a'] },
      { record: { kind: 'user' } },
      { type: 'attach_state', connected: true, turnState: 'idle', queued: [] },
    ]));
    expect(result.current?.turnState).toBe('idle');
  });
});

describe('Composer for an attached (terminal) session', () => {
  it('sends slash commands raw to /prompt even while busy (the REPL queues them)', async () => {
    vi.mocked(api.apiFetch).mockResolvedValue({ ok: true, queued: true });
    render(<Composer sessionId="term" sessionMode="attached" isBusy={true} />);
    const ta = screen.getByRole('textbox');
    fireEvent.change(ta, { target: { value: '/compact now' } });
    fireEvent.keyDown(ta, { key: 'Enter' });
    await waitFor(() => expect(api.apiFetch).toHaveBeenCalledWith('/api/sessions/term/prompt', expect.objectContaining({ method: 'POST', body: JSON.stringify({ text: '/compact now' }) })));
    expect(api.apiFetch).not.toHaveBeenCalledWith('/api/sessions/term/commands', expect.anything());
  });

  it('Stop posts interrupt', async () => {
    vi.mocked(api.apiFetch).mockResolvedValue({ ok: true });
    render(<Composer sessionId="term" sessionMode="attached" isBusy={true} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    await waitFor(() => expect(api.apiFetch).toHaveBeenCalledWith('/api/sessions/term/interrupt', { method: 'POST' }));
  });
});
