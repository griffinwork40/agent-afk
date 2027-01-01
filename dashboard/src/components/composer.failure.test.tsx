import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Composer, clearCommandsCache } from './composer';
import { ToastProvider } from './toast';
import { ApiError, NetworkError } from '@/lib/api';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', async (orig) => {
  const actual = await orig<typeof import('@/lib/api')>();
  return { ...actual, apiFetch: (...args: unknown[]) => apiFetchMock(...args) };
});

const baseProps = { sessionId: 'sess-1', sessionMode: 'live' as const, isBusy: false };

function renderComposer(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  render(<ToastProvider><Composer {...baseProps} {...props} /></ToastProvider>);
  return screen.getByRole('textbox') as HTMLTextAreaElement;
}

function send(ta: HTMLElement, value: string) {
  fireEvent.change(ta, { target: { value } });
  fireEvent.keyDown(ta, { key: 'Enter' });
}

beforeEach(() => {
  apiFetchMock.mockReset();
  clearCommandsCache();
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe('Composer — failed prompt send', () => {
  it('server down: keeps the text and does not claim to know whether it was sent', async () => {
    apiFetchMock.mockRejectedValue(new NetworkError(new TypeError('Failed to fetch')));
    const ta = renderComposer();
    send(ta, 'my long carefully typed prompt');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/No reply. Check the chat before sending again: Could not reach the afk server/);
    expect(ta.value).toBe('my long carefully typed prompt');
    expect(ta.disabled).toBe(false);
  });

  it('409 busy: explains, with Retry that resends the kept text', async () => {
    apiFetchMock
      .mockRejectedValueOnce(new ApiError(409, '', { error: 'session_busy', message: 'session sess-1 already has a turn in flight' }))
      .mockResolvedValueOnce({});
    const ta = renderComposer();
    send(ta, 'hello');
    expect((await screen.findByRole('alert')).textContent).toMatch(/still busy/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));
    expect(apiFetchMock.mock.calls[1]![1]).toMatchObject({ body: JSON.stringify({ text: 'hello' }) });
    await waitFor(() => expect(ta.value).toBe(''));
  });

  it('oversized prompt (old 500 shape): readable message, never raw JSON', async () => {
    const body = { error: 'internal', message: 'request body too large' };
    apiFetchMock.mockRejectedValue(new ApiError(500, JSON.stringify(body), body));
    const ta = renderComposer();
    send(ta, 'x'.repeat(50));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/too large to send/);
    expect(alert.textContent).not.toMatch(/[{}]/);
    expect(ta.value).toBe('x'.repeat(50));
  });

  it('a deliberate abort is not reported', async () => {
    apiFetchMock.mockRejectedValue(new DOMException('aborted', 'AbortError'));
    const ta = renderComposer();
    send(ta, 'hi');
    await waitFor(() => expect(ta.disabled).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Composer — interrupt failure', () => {
  it('reports a failed Stop instead of swallowing it', async () => {
    apiFetchMock.mockRejectedValue(new NetworkError(new TypeError('Failed to fetch')));
    const ta = renderComposer({ isBusy: true });
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not stop the turn/);
  });
});

describe('Composer — a slash command that never answers', () => {
  it('releases the composer when the request times out', async () => {
    vi.useFakeTimers();
    const realApi = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
    // Real apiFetch over a fetch that never answers: the timeout must fire.
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/commands') {
        return Promise.resolve(new Response(JSON.stringify({ commands: [{ name: '/rewind', summary: '', kind: 'native', web: 'ok' }] })));
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }));
    apiFetchMock.mockImplementation((...args: Parameters<typeof realApi.apiFetch>) => realApi.apiFetch(...args));
    const ta = renderComposer();
    send(ta, '/rewind ');
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    // Busy, but never disabled: a disabled field would drop keyboard focus.
    expect(ta).toHaveAttribute('aria-busy', 'true');
    expect(ta.disabled).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(realApi.COMMAND_TIMEOUT_MS); });
    expect(ta).toHaveAttribute('aria-busy', 'false');
    expect(ta.value).toBe('/rewind ');
    expect(screen.getByRole('alert').textContent).toMatch(/\/rewind failed: The server did not answer/);
    vi.unstubAllGlobals();
  });
});
