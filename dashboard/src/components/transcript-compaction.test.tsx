import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ledgerRecordToItem } from '@/lib/ledger-adapter';
import { TranscriptView } from './transcript-view';

const text = 'Earlier turns summarized · ~31k tokens freed · 6s';

describe('dashboard compaction notice', () => {
  it.each([true, false])('renders one standalone notice before the next model output (spineMode=%s)', (spineMode) => {
    const notice = ledgerRecordToItem({ kind: 'compaction', outcome: 'summarized', text })!;
    render(<TranscriptView items={[
      { kind: 'user', id: 'question', text: 'Continue' },
      notice,
      { kind: 'tool', id: 'tool', name: 'bash', status: 'ok', inputPreview: 'echo ok' },
      { kind: 'assistant', id: 'answer', text: 'Answer after compaction' },
    ]} spineMode={spineMode} />);
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.getByText(text).compareDocumentPosition(screen.getByText('Answer after compaction'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
