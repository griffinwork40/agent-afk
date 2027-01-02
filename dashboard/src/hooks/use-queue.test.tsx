import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { ApiError } from '@/lib/api';
import { QUEUE_RETRY_DELAYS_MS, useQueue } from './use-queue';

const busy = () => new ApiError(409, '', { error: 'session_busy', message: 'busy' });

afterEach(() => { vi.useRealTimers(); sessionStorage.clear(); });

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

  it('an aborted send (/clear) leaves no error behind', async () => {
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
      counts: new Map(), sendable: new Set<string>(), reconcile: vi.fn(),
    };
    render(<QueuePanel queue={queue} />);
    expect(screen.getByRole('alert').textContent).toMatch(/provider exploded/);
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(retry).toHaveBeenCalled();
  });
});

describe('one lane per chat', () => {
  const mount = (submit: (text: string, id: string) => Promise<void>) => renderHook(
    ({ sessionId }) => useQueue({ submit, isLive: true, sessionId }), { initialProps: { sessionId: 'a' } });

  it('keeps queued messages through a chat switch and sends each to its own chat', async () => {
    const submit = vi.fn<(text: string, id: string) => Promise<void>>().mockResolvedValue(undefined);
    const { result, rerender } = mount(submit);
    act(() => { result.current.enqueue('one'); result.current.enqueue('two'); });
    rerender({ sessionId: 'b' });
    expect(result.current.entries).toEqual([]);
    expect(result.current.counts.get('a')).toBe(2);
    await act(async () => { await result.current.flush(); }); // b finished a turn: nothing of a's moves
    expect(submit).not.toHaveBeenCalled();
    await act(async () => { result.current.reconcile('a'); });
    expect(submit).toHaveBeenCalledExactlyOnceWith('one', 'a');
    rerender({ sessionId: 'a' });
    expect(result.current.entries.map((e) => e.text)).toEqual(['two']);
  });

  it('reconcile treats "still busy" as "ask again later", not as a failure', async () => {
    const submit = vi.fn<(text: string, id: string) => Promise<void>>().mockRejectedValue(busy());
    const { result } = mount(submit);
    act(() => result.current.enqueue('later'));
    await act(async () => { result.current.reconcile('a'); await Promise.resolve(); });
    expect(result.current.entries).toEqual([{ id: 0, text: 'later' }]);
  });

  it('never sends one message twice while the first request is open', async () => {
    let accept!: () => void;
    const submit = vi.fn(() => new Promise<void>((resolve) => { accept = resolve; }));
    const { result, rerender } = mount(submit);
    act(() => result.current.enqueue('once'));
    await act(async () => { await result.current.flush(); result.current.reconcile('a'); });
    rerender({ sessionId: 'b' });
    await act(async () => { result.current.reconcile('a'); });
    await act(async () => { accept(); });
    await act(async () => { result.current.reconcile('a'); });
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

describe('a queue the user changes while it is being sent', () => {
  it('a reordered head loses its scheduled retry instead of handing it to another message', async () => {
    vi.useFakeTimers();
    const submit = vi.fn<(text: string) => Promise<void>>().mockRejectedValueOnce(busy()).mockResolvedValue(undefined);
    const { result } = renderHook(() => useQueue({ submit, isLive: true }));
    act(() => { result.current.enqueue('one'); result.current.enqueue('two'); });
    await act(async () => { await result.current.flush(); });
    expect(result.current.entries[0]).toMatchObject({ text: 'one', retrying: true });
    act(() => result.current.moveItemDown(0));
    expect(result.current.entries.map((e) => [e.text, e.retrying, e.error])).toEqual([['two', undefined, undefined], ['one', false, undefined]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('keeps words edited while the old ones were on their way', async () => {
    let accept!: () => void;
    const submit = vi.fn(() => new Promise<void>((resolve) => { accept = resolve; }));
    const { result } = renderHook(() => useQueue({ submit, isLive: true }));
    act(() => result.current.enqueue('old'));
    await act(async () => { await result.current.flush(); });
    act(() => result.current.editItem(0, 'new'));
    await act(async () => { accept(); });
    expect(result.current.entries.map((e) => e.text)).toEqual(['new']);
  });
});

describe('never runs the same message twice', () => {
  const lost = () => new TypeError('Failed to fetch');

  it('holds a message whose request got no answer, through every automatic trigger', async () => {
    const submit = vi.fn<(text: string, id: string) => Promise<void>>().mockRejectedValueOnce(lost()).mockResolvedValue(undefined);
    const { result } = renderHook(() => useQueue({ submit, isLive: true, sessionId: 'a' }));
    act(() => result.current.enqueue('run the job'));
    await act(async () => { await result.current.flush(); });
    expect(result.current.entries[0]).toMatchObject({ held: 'unconfirmed' });
    expect(result.current.sendable.has('a')).toBe(false);
    await act(async () => { await result.current.flush(); result.current.reconcile('a'); });
    expect(submit).toHaveBeenCalledTimes(1);
    await act(async () => { result.current.retry(); });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(result.current.entries).toEqual([]);
  });

  it('restores the queue after a reload without sending, and sends only after a click', async () => {
    const submit = vi.fn<(text: string, id: string) => Promise<void>>().mockResolvedValue(undefined);
    const mount = () => renderHook(() => useQueue({ submit, isLive: true, sessionId: 'a' }));
    const before = mount();
    act(() => { before.result.current.enqueue('one'); before.result.current.enqueue('two'); });
    before.unmount();

    const { result } = mount();
    expect(result.current.entries.map((e) => [e.text, e.held])).toEqual([['one', 'reloaded'], ['two', 'reloaded']]);
    await act(async () => { await result.current.flush(); result.current.reconcile('a'); });
    expect(submit).not.toHaveBeenCalled();
    await act(async () => { result.current.retry(); });
    await act(async () => { await result.current.flush(); });
    expect(submit.mock.calls).toEqual([['one', 'a']]); // one click, one message
    await act(async () => { result.current.retry(); });
    expect(submit.mock.calls).toEqual([['one', 'a'], ['two', 'a']]);
    expect(sessionStorage.getItem('afk:queue')).toBeNull();
  });

  it('a message that was on its way during the reload needs its own click', async () => {
    const submit = vi.fn<(text: string, id: string) => Promise<void>>().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(undefined);
    const mount = () => renderHook(() => useQueue({ submit, isLive: true, sessionId: 'a' }));
    const before = mount();
    act(() => { before.result.current.enqueue('maybe sent'); before.result.current.enqueue('next'); });
    await act(async () => { await before.result.current.flush(); });
    before.unmount();

    const { result } = mount();
    expect(result.current.entries.map((e) => e.held)).toEqual(['unconfirmed', 'reloaded']);
    act(() => result.current.moveItemDown(0));
    await act(async () => { result.current.retry(); });
    await act(async () => { await result.current.flush(); });
    expect(submit.mock.calls.map(([text]) => text)).toEqual(['maybe sent', 'next']); // the first is from before the reload
    expect(result.current.entries.map((e) => [e.text, e.held])).toEqual([['maybe sent', 'unconfirmed']]);
  });

  it('treats a proxy error as "may have been sent", but a coded refusal as not sent', async () => {
    const failure = (status: number, body?: { error: string }) => Object.assign(new Error('failed'), { status, body });
    for (const [err, held] of [[failure(502), 'unconfirmed'], [failure(500, { error: 'internal' }), undefined], [failure(400, { error: 'bad_request' }), undefined]] as const) {
      const submit = vi.fn<(text: string, id: string) => Promise<void>>().mockRejectedValue(err);
      const { result, unmount } = renderHook(() => useQueue({ submit, isLive: true, sessionId: 'a' }));
      act(() => result.current.enqueue('job'));
      await act(async () => { await result.current.flush(); });
      expect(result.current.entries[0]?.held).toBe(held);
      unmount();
      sessionStorage.clear();
    }
  });

  it('schedules no retry for a message that was moved, or a page that closed, before the refusal', async () => {
    vi.useFakeTimers();
    let refuse!: (e: unknown) => void;
    const submit = vi.fn(() => new Promise<void>((_, reject) => { refuse = reject; }));
    const { result, unmount } = renderHook(() => useQueue({ submit, isLive: true, sessionId: 'a' }));
    act(() => { result.current.enqueue('one'); result.current.enqueue('two'); });
    await act(async () => { await result.current.flush(); });
    act(() => result.current.moveItemDown(0));
    await act(async () => { refuse(busy()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(result.current.entries.some((e) => e.retrying)).toBe(false);
    await act(async () => { await result.current.flush(); });
    unmount();
    refuse(busy());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('keeps no outdated copy when storage is full', () => {
    const { result } = renderHook(() => useQueue({ submit: vi.fn(), isLive: true, sessionId: 'a' }));
    act(() => result.current.enqueue('one'));
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    act(() => result.current.enqueue('two'));
    full.mockRestore();
    expect(sessionStorage.getItem('afk:queue')).toBeNull();
    expect(result.current.entries).toHaveLength(2);
  });

  it('ignores damaged storage', () => {
    for (const bad of ['{', '{"a":1}', '[["a"],["b",[null,{"text":5}]],7]']) {
      sessionStorage.setItem('afk:queue', bad);
      const { result } = renderHook(() => useQueue({ submit: vi.fn(), isLive: true, sessionId: 'a' }));
      expect(result.current.counts.size).toBe(0);
    }
  });
});
