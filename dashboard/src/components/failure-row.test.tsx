import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TranscriptView } from './transcript-view';
import { groupIntoSpineSlots } from './transcript-spine';
import { ledgerToItems, type TranscriptItem } from '@/lib/ledger-adapter';
import { isAttentionNotice } from '@/lib/notice-classifier';
import { FAILURE_COPY } from '@/lib/failure-copy';
import { foldFailures } from '@/lib/fold-failures';

const user = { kind: 'user', text: 'hi' };
const fatalDone = { kind: 'done', stopReason: 'error', durationMs: 1200 };
const RAW_404 = '404 model: grok-4.5 (request_id: req_1, path: /v1/messages, type: not_found_error)';

const failures: Array<[string, Record<string, unknown>, keyof typeof FAILURE_COPY]> = [
  ['model', { status: 404, errorType: 'not_found_error', errorName: 'NotFoundError' }, 'model'],
  ['auth', { status: 401, errorType: 'authentication_error', errorName: 'AuthenticationError' }, 'auth'],
  ['rate limit', { status: 429, errorType: 'rate_limit_error', errorName: 'RateLimitError' }, 'rate_limit'],
  ['overloaded', { status: 529, errorType: 'overloaded_error', errorName: 'InternalServerError' }, 'overloaded'],
  ['context', { status: 400, errorCode: 'context_length_exceeded', errorName: 'BadRequestError' }, 'context'],
  ['usage limit', { status: 429, errorName: 'UsageLimitError' }, 'usage_limit'],
  ['budget', { errorName: 'BudgetExceededError' }, 'budget'],
  ['network', { errorName: 'Error', errorCode: 'ECONNREFUSED' }, 'network'],
  ['timeout', { errorName: 'TimeoutError' }, 'timeout'],
  ['stalled', { errorName: 'IdleWatchdogError' }, 'stalled'],
  ['unknown', { errorName: 'Error' }, 'unknown'],
];

function renderLedger(records: Record<string, unknown>[], onRetry = vi.fn()) {
  const items = ledgerToItems(records);
  render(<TranscriptView items={items} onRetry={onRetry} />);
  return { items, onRetry };
}

describe('failed turn rows', () => {
  it.each(failures)('%s: title, hint, raw text behind a disclosure, and Retry', (_l, facts, cls) => {
    const { onRetry } = renderLedger([user, { kind: 'error', message: RAW_404, ...facts }, fatalDone]);
    const row = screen.getByTestId('failure-row');
    expect(within(row).getByText(FAILURE_COPY[cls].title)).toBeTruthy();
    expect(row.textContent).toContain(FAILURE_COPY[cls].hint);
    const details = row.querySelector('details');
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain(RAW_404);
    fireEvent.click(within(row).getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows one failure once: the fatal done folds into the error row', () => {
    renderLedger([user, { kind: 'error', message: RAW_404, status: 404, errorType: 'not_found_error', errorName: 'NotFoundError' }, fatalDone]);
    expect(screen.getAllByTestId('failure-row')).toHaveLength(1);
    expect(screen.queryByText(/turn failed/)).toBeNull();
    expect(screen.queryByTestId('attention-notice')).toBeNull();
  });

  it('a fatal done with no error row (budget ceiling, stall) is the failure row', () => {
    renderLedger([user, { kind: 'done', stopReason: 'budget_ceiling', durationMs: 500 }]);
    const row = screen.getByTestId('failure-row');
    expect(row.textContent).toContain(FAILURE_COPY.budget.title);
    expect(within(row).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('an OLD message-only error record renders its raw message (now with Retry), shown once', () => {
    renderLedger([user, { kind: 'error', message: RAW_404 }, fatalDone]);
    expect(screen.getByText(RAW_404)).toBeTruthy();
    expect(screen.queryByTestId('failure-row')).toBeNull();
    expect(screen.queryByText(/turn failed/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('two errors in one turn: Retry on the newest (last) error row, not the older one', () => {
    const error1 = { kind: 'error', message: 'first error', status: 429, errorType: 'rate_limit_error', errorName: 'RateLimitError' };
    const error2 = { kind: 'error', message: 'second error', status: 500, errorName: 'Error' };
    renderLedger([user, error1, error2, fatalDone]);
    const rows = screen.getAllByTestId('failure-row');
    expect(rows).toHaveLength(2);
    // Only the newest (last) error row gets Retry
    expect(within(rows[0]!).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(within(rows[1]!).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('only the newest turn offers Retry', () => {
    renderLedger([
      user, { kind: 'error', message: 'old', errorName: 'Error' }, fatalDone,
      user, { kind: 'error', message: 'new', errorName: 'Error' }, fatalDone,
    ]);
    const rows = screen.getAllByTestId('failure-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(within(rows[1]!).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('rate limit in progress', () => {
  it('reads as waiting while the turn is still going, then resolves when the retry gets through', () => {
    const waiting = ledgerToItems([user, { kind: 'rate_limit', retryAfterMs: 5000 }]);
    const { rerender } = render(<TranscriptView items={waiting} turnActive />);
    let row = screen.getByTestId('rate-limit-row');
    expect(row.dataset['state']).toBe('pending');
    expect(row.textContent).toContain('waiting, retrying in 5s');
    expect(row.textContent).not.toMatch(/fail/i);

    const resolved = [...waiting, ...ledgerToItems([{ kind: 'assistant', text: 'hello' }, { kind: 'done', stopReason: 'end_turn' }])];
    rerender(<TranscriptView items={resolved} />);
    row = screen.getByTestId('rate-limit-row');
    expect(row.dataset['state']).toBe('resolved');
    expect(row.textContent).toContain('retried and continued');
  });

  it('marks the wait failed when the turn then fails', () => {
    const items = ledgerToItems([user, { kind: 'rate_limit' }, { kind: 'error', message: '429', status: 429, errorName: 'RateLimitError' }, fatalDone]);
    expect(foldFailures(items).rateLimits.get(items[1]!.id)).toBe('failed');
  });

  it('marks the wait failed when the turn ends with a stopped item (no retry succeeded)', () => {
    const items = ledgerToItems([user, { kind: 'rate_limit', retryAfterMs: 3000 }, { kind: 'done', stopReason: 'interrupted' }]);
    expect(foldFailures(items).rateLimits.get(items[1]!.id)).toBe('failed');
  });
});

describe('structural notice classification', () => {
  it('identifies the attention kinds by noticeKind, not by wording', () => {
    const reworded: TranscriptItem[] = [
      { kind: 'notice', id: 'a', text: 'something else entirely', noticeKind: 'turn-failed' },
      { kind: 'notice', id: 'b', text: 'backoff', noticeKind: 'rate-limit' },
      { kind: 'notice', id: 'c', text: 'limit hit', noticeKind: 'paused' },
      { kind: 'notice', id: 'e', text: 'no isolation', noticeKind: 'sandbox-unavailable' },
    ];
    for (const item of reworded) expect(isAttentionNotice(item)).toBe(true);
    // Old wording without the discriminant is routine.
    expect(isAttentionNotice({ kind: 'notice', id: 'd', text: 'turn failed · error' })).toBe(false);
  });

  it('keeps routine notices hidden and attention notices visible', () => {
    const items = ledgerToItems([{ kind: 'done', stopReason: 'end_turn' }, { kind: 'resumed' }, { kind: 'paused' }]);
    const slots = groupIntoSpineSlots(items);
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({ kind: 'text', item: { noticeKind: 'paused' } });
  });
});
