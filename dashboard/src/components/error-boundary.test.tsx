import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ErrorBoundary } from './error-boundary';

function Boom({ explode }: { explode: boolean }) {
  if (explode) throw new Error('render failed');
  return <p>view content</p>;
}

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => errorSpy.mockRestore());

describe('ErrorBoundary', () => {
  it('shows a notice with Reload instead of a blank page', () => {
    render(<ErrorBoundary><Boom explode /></ErrorBoundary>);
    expect(screen.getByRole('alert').textContent).toMatch(/Something went wrong/);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  it('a pane boundary keeps the sidebar alive', () => {
    render(
      <div>
        <nav>sidebar</nav>
        <ErrorBoundary variant="pane" label="this view"><Boom explode /></ErrorBoundary>
      </div>,
    );
    expect(screen.getByText('sidebar')).toBeTruthy();
    expect(screen.getByText(/Something went wrong in this view/)).toBeTruthy();
  });

  it('a new resetKey (navigation) clears the error', () => {
    const { rerender } = render(<ErrorBoundary variant="pane" resetKey="a"><Boom explode /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toBeTruthy();
    rerender(<ErrorBoundary variant="pane" resetKey="b"><Boom explode={false} /></ErrorBoundary>);
    expect(screen.getByText('view content')).toBeTruthy();
  });

  it('Try again re-renders the children in a pane', () => {
    let explode = true;
    function Flaky() { return <Boom explode={explode} />; }
    render(<ErrorBoundary variant="pane"><Flaky /></ErrorBoundary>);
    explode = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('view content')).toBeTruthy();
  });
});
