import type { LedgerRecordLike, TranscriptItem } from './ledger-adapter.js';
import { nextId } from './ledger-adapter.counter.js';

/** Show only valid display text for a reportable outcome. Ledger JSON is untrusted. */
export function compactionItem(record: LedgerRecordLike): TranscriptItem | undefined {
  const { outcome, text } = record;
  if (outcome !== 'summarized' && outcome !== 'tool-results-cleared' && outcome !== 'failed') return undefined;
  if (typeof text !== 'string' || !text.trim()) return undefined;
  return { kind: 'notice', id: nextId('n'), noticeKind: 'compaction', text };
}
