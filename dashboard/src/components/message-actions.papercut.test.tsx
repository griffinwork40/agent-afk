/**
 * Papercut tests for message-actions: aria-label on icon buttons (D8).
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MessageActions } from './message-actions';

// clipboard is not available in jsdom by default.
Object.defineProperty(navigator, 'clipboard', {
  value: { writeText: vi.fn().mockResolvedValue(undefined) },
  configurable: true,
});

describe('MessageActions aria-label (D8)', () => {
  it('Copy button has an accessible name via aria-label', () => {
    render(<MessageActions kind="user" text="hello" />);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
  });

  it('Edit button has an accessible name via aria-label', () => {
    render(<MessageActions kind="user" text="hello" onEdit={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Edit and resend' })).toBeInTheDocument();
  });

  it('Retry button has an accessible name via aria-label', () => {
    render(<MessageActions kind="assistant" text="hi" onRetry={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('disabled Edit button still has accessible name', () => {
    render(<MessageActions kind="user" text="hello" onEdit={vi.fn()} isBusy />);
    expect(screen.getByRole('button', { name: 'Stop the turn before editing' })).toBeInTheDocument();
  });
});
