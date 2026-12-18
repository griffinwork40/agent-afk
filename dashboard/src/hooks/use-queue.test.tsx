import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { ApiError } from '@/lib/api';
import { QUEUE_RETRY_DELAYS_MS, useQueue } from './use-queue';

const busy = () => new ApiError(409, '', { error: 'session_busy', message: 'busy' });

afterEach(() => vi.useRealTimers());

describe('useQueue flush failures', () => {
  it('retries a session_busy refusal with backoff and then sends', async () => {
    vi.useFakeTimers();
    const submit = vi.fn<(text: string) => Promise<void>>()
      .mockRejectedValueOnce(busy())
      .mockRejectedValueOnce(busy())
      .mockResolvedValue(undefined);
    const { result } = renderHook(() => useQueue({ submit, isLive: true }));
    act(() => result.current.enqueue('queued prompt'));

    await act(async () => { await result.current.flush(); });
    expect(result.current.entries[0]).toMatchObject({ text: 'queued prompt', retrying: true });

    await act(async () => { await vi.advanceTimersByTimeAsync(QUEUE_RETRY_DELAYS_MS[0]); });
    await act(async () => { await vi.advanceTimersByTimeAsync(QUEUE_RETRY_DELAYS_MS[1]); });
    expect(submit).toHaveBeenCalledTimes(3);
    expect(result.current.entries).toEqual([]);
  });

  it('after the retries run out the entry stays with a visible reason', async () => {
    vi.useFakeTimers();
    const submit = vi.fn<(text: string) => Promise<void>>().mockRejectedValue(busy());
    const { result } = renderHook(() => useQueue({ submit, isLive: true }));
    act(() => result.current.enqueue('keep me'));
    await act(async () => { await result.current.flush(); });
    for (const delay of QUEUE_RETRY_DELAYS_MS) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
    }
    expect(submit).toHaveBeenCalledTimes(QUEUE_RETRY_DELAYS_MS.length + 1);
    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]!.text).toBe('keep me');
    expect(result.current.entries[0]!.retrying).toBe(false);
    expect(result.current.entries[0]!.error).toMatch(/^Not sent: .*busy/);
  });

  it('a non-retryable failure is shown at once and retry() sends again', async () => {
    const submit = vi.fn<(text: string) => Promise<void>>()
      .mockRejectedValueOnce(new ApiError(500, '', { error: 'internal', message: 'provider exploded' }))
      .mockResolvedValue(undefined);
    const { result } = renderHook(() => useQueue({ submit, isLive: true }));
    act(() => result.current.enqueue('again'));
    await act(async () => { await result.current.flush(); await Promise.resolve(); });
    expect(result.current.entries[0]!.error).toBe('Not sent: provider exploded');
    expect(submit).toHaveBeenCalledTimes(1);

    await act(async () => { result.current.retry(); await Promise.resolve(); });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(result.current.entries).toEqual([]);
  });

  it('an aborted send (session switch) leaves no error behind', async () => {
    const submit = vi.fn<(text: string) => Promise<void>>()
      .mockRejectedValue(new DOMException('aborted', 'AbortError'));
    const { result } = renderHook(() => useQueue({ submit, isLive: true }));
    act(() => result.current.enqueue('x'));
    await act(async () => { await result.current.flush(); await Promise.resolve(); });
    expect(result.current.entries[0]!.error).toBeUndefined();
  });

  it('editing an entry clears its error', async () => {
    const submit = vi.fn<(text: string) => Promise<void>>()
      .mockRejectedValue(new ApiError(413, '', { error: 'payload_too_large', message: 'too big' }));
    const { result } = renderHook(() => useQueue({ submit, isLive: true }));
    act(() => result.current.enqueue('long'));
    await act(async () => { await result.current.flush(); await Promise.resolve(); });
    expect(result.current.entries[0]!.error).toMatch(/too large/);
    act(() => result.current.editItem(0, 'short'));
    expect(result.current.entries[0]).toMatchObject({ text: 'short', error: undefined });
  });
});

describe('QueuePanel shows the reason', () => {
  it('renders the error under the entry with a Send now button', async () => {
    const { render, screen, fireEvent } = await import('@testing-library/react');
    const { QueuePanel } = await import('@/components/queue-panel');
    const retry = vi.fn();
    const queue = {
      entries: [{ id: 1, text: 'queued', error: 'Not sent: provider exploded' }],
      enqueue: vi.fn(), moveItemUp: vi.fn(), moveItemDown: vi.fn(), removeItem: vi.fn(),
      editItem: vi.fn(), clear: vi.fn(), retry, flush: vi.fn(),
    };
    render(<QueuePanel queue={queue} />);
    expect(screen.getByRole('alert').textContent).toMatch(/provider exploded/);
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(retry).toHaveBeenCalled();
  });
});
