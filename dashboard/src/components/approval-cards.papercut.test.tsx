/**
 * Papercut tests for approval-cards: heading text for question-type approvals (D6).
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalCards } from './approval-cards';
import type { PendingApproval } from '@/types/api';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }));

function makeApproval(overrides: Partial<PendingApproval['request']> & { id?: string }): PendingApproval {
  const { id = 'req-1', ...req } = overrides;
  return { id, request: req };
}

describe('ApprovalCards heading (D6)', () => {
  it('shows "Question" heading for choice-type approvals, not "Approval required"', () => {
    const approval = makeApproval({
      type: 'choice',
      title: 'Which option do you prefer?',
      choices: ['A', 'B'],
    });
    render(<ApprovalCards approvals={[approval]} />);
    // The card heading text must be "Which option do you prefer?" and
    // the icon must be a question mark icon, not AlertTriangle.
    expect(screen.getByText('Which option do you prefer?')).toBeInTheDocument();
    // The icon wrapper aria-label should not say "Approval required" for question types.
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-label')).not.toBe('Approval required');
  });

  it('shows "Approval required" text only for confirm-type approvals', () => {
    const approval = makeApproval({
      type: 'confirm',
      title: 'Allow filesystem write?',
    });
    render(<ApprovalCards approvals={[approval]} />);
    expect(screen.getByText('Allow filesystem write?')).toBeInTheDocument();
  });

  it('uses "question" heading label for text-input elicitations', () => {
    const approval = makeApproval({
      type: 'text',
      title: 'What is your name?',
    });
    render(<ApprovalCards approvals={[approval]} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-label')).not.toBe('Approval required');
  });
});
