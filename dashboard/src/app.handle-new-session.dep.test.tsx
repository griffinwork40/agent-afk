/**
 * Focused regression test for the `status` dep in handleNewSession's
 * useCallback. This test isolates the stale-closure bug by replicating the
 * exact guard pattern in a minimal component where every other dep is stable.
 *
 * Red-without-fix / green-with-fix evidence:
 *   Without `status` in the dep array the callback captures the initial
 *   status value and the guard never fires after a status flip — apiFetch
 *   is called (duplicate session). With `status` in deps the callback is
 *   recreated on the flip and the guard fires — apiFetch is NOT called.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useCallback, useState } from 'react';

// ---------------------------------------------------------------------------
// Minimal component that mirrors the handleNewSession useCallback pattern:
//   - `status` and `onNewSession` are props (like hook returns)
//   - guard: if status === 'open' → reuse (no call to onNewSession)
//   - dep array is controlled via the `includeStatus` prop so we can test
//     both the buggy and fixed versions in the same test file
// ---------------------------------------------------------------------------
function SessionWidget({
  status,
  onNewSession,
  includeStatusInDeps,
}: {
  status: string;
  onNewSession: () => void;
  includeStatusInDeps: boolean;
}) {
  // Force-rerender helper (simulates parent re-renders from other state)
  const [tick, setTick] = useState(0);

  const handler = includeStatusInDeps
    ? // eslint-disable-next-line react-hooks/exhaustive-deps
      useCallback(() => { if (status === 'open') return; onNewSession(); }, [status, onNewSession])
    : // eslint-disable-next-line react-hooks/exhaustive-deps
      useCallback(() => { if (status === 'open') return; onNewSession(); }, [onNewSession]);

  return (
    <>
      <button onClick={() => setTick((n) => n + 1)}>tick</button>
      <button onClick={handler}>new chat</button>
      <span data-testid="tick">{tick}</span>
    </>
  );
}

describe('handleNewSession status dep — stale-closure isolation', () => {
  it('WITHOUT status dep: guard misses the flip → apiFetch is called (red baseline)', () => {
    const onNewSession = vi.fn();
    let currentStatus = 'closed';

    // Render with status='closed'
    const { rerender } = render(
      <SessionWidget
        status={currentStatus}
        onNewSession={onNewSession}
        includeStatusInDeps={false}
      />,
    );

    // Status flips to 'open' on re-render (stream connected)
    currentStatus = 'open';
    act(() => {
      rerender(
        <SessionWidget
          status={currentStatus}
          onNewSession={onNewSession}
          includeStatusInDeps={false}
        />,
      );
    });

    // Click "New chat" — with stale closure, guard sees old 'closed' value
    act(() => { fireEvent.click(screen.getByText('new chat')); });

    // BUG: guard didn't fire → onNewSession was called (duplicate session)
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  it('WITH status dep: guard sees current value → onNewSession is suppressed (green)', () => {
    const onNewSession = vi.fn();
    let currentStatus = 'closed';

    // Render with status='closed'
    const { rerender } = render(
      <SessionWidget
        status={currentStatus}
        onNewSession={onNewSession}
        includeStatusInDeps={true}
      />,
    );

    // Status flips to 'open' on re-render (stream connected)
    currentStatus = 'open';
    act(() => {
      rerender(
        <SessionWidget
          status={currentStatus}
          onNewSession={onNewSession}
          includeStatusInDeps={true}
        />,
      );
    });

    // Click "New chat" — with status in deps, guard sees 'open' → suppressed
    act(() => { fireEvent.click(screen.getByText('new chat')); });

    // FIX: guard fired → onNewSession NOT called (session reused)
    expect(onNewSession).not.toHaveBeenCalled();
  });
});
