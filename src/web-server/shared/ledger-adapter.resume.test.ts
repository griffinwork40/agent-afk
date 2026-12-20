import { describe, expect, it } from 'vitest';
import { ledgerToItems } from './ledger-adapter.js';

describe('ledger adapter: resume marker', () => {
  it('renders the reopened marker naming the model and the cold cache', () => {
    const items = ledgerToItems([{ kind: 'reopened', model: 'claude-opus-4-1' }]);
    expect(items).toHaveLength(1);
    // Standalone row (not folded into a collapsed execution block).
    expect(items[0]).toMatchObject({ kind: 'notice', noticeKind: 'model-fallback' });
    expect((items[0] as { text: string }).text).toMatch(/claude-opus-4-1.*cold/);
  });

  it('renders a marker without a model', () => {
    const items = ledgerToItems([{ kind: 'reopened' }]);
    expect((items[0] as { text: string }).text).toMatch(/^Resumed\./);
  });
});
