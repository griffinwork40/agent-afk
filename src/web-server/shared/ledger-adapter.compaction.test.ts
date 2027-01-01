import { beforeEach, describe, expect, it } from 'vitest';
import { ledgerRecordToItem, ledgerToItems, resetIdCounter } from './ledger-adapter.js';
import type { LedgerRecordLike } from './ledger-adapter.js';

const record = {
  v: 1, ts: 1710000000000, kind: 'compaction', outcome: 'summarized',
  trigger: 'token_threshold', elapsedMs: 6000, tokensFreed: 31_000,
  text: 'Earlier turns summarized · ~31k tokens freed · 6s',
};

beforeEach(() => resetIdCounter());

describe('compaction ledger records', () => {
  it('creates the same notice in the live and historical adapters', () => {
    const notice = { kind: 'notice', noticeKind: 'compaction', id: 'n_1', text: record.text };
    expect(ledgerRecordToItem(record)).toEqual(notice);
    resetIdCounter();
    expect(ledgerToItems([record])).toEqual([notice]);
  });

  it.each([
    null as unknown as LedgerRecordLike,
    { kind: 'unknown_future_kind' },
    { kind: 'compaction' },
    { ...record, text: {} },
    { ...record, text: ' ' },
    { ...record, outcome: 'unexpected' },
    { ...record, outcome: 'cancelled' },
    { ...record, outcome: 'unchanged' },
    {},
  ])('ignores unknown or malformed records: %j', (malformed) => {
    expect(ledgerRecordToItem(malformed)).toBeUndefined();
    expect(ledgerToItems([malformed])).toEqual([]);
  });
});
