import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { ToastProvider, useToast, type ToastOptions, type ToastType } from './toast';

let api: ReturnType<typeof useToast>;
function Capture() { api = useToast(); return null; }
const show = (message: string, type?: ToastType, options?: ToastOptions) => act(() => api.toast(message, type, options));

afterEach(() => vi.useRealTimers());

describe('toast', () => {
  it('keeps the old call signatures and expires info quickly', () => {
    vi.useFakeTimers();
    render(<ToastProvider><Capture /></ToastProvider>);
    show('plain');
    show('done', 'success');
    expect(screen.getByText('plain')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(4000); });
    expect(screen.queryByText('plain')).toBeNull();
    expect(screen.queryByText('done')).toBeNull();
  });

  it('errors stay long enough to read and can be dismissed', () => {
    vi.useFakeTimers();
    render(<ToastProvider><Capture /></ToastProvider>);
    show('Not sent: server down', 'error');
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByRole('alert').textContent).toMatch(/server down/);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.queryByText(/server down/)).toBeNull();
  });

  it('an action runs and dismisses; a repeated message does not stack', () => {
    render(<ToastProvider><Capture /></ToastProvider>);
    const onClick = vi.fn();
    show('Not sent', 'error', { action: { label: 'Retry', onClick } });
    show('Not sent', 'error', { action: { label: 'Retry', onClick } });
    expect(screen.getAllByText('Not sent')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Not sent')).toBeNull();
  });
});
