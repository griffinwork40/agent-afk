import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CodeBlock } from './code-block';
import { FullToolOutput } from './full-tool-output';
import { TopologyNode } from './topology-node';
import { TopologySpine } from './topology-spine';
import { groupIntoSpineSlots } from './transcript-spine';
import { ToolCallCard } from './tool-call-card';
import { ToolSummaryCwd } from '@/lib/tool-summary-context';
import type { SpineNode } from '@/lib/topology-types';
import type { TranscriptItem } from '@/lib/ledger-adapter';
import { ledgerRecordToItem, resetIdCounter } from '@/lib/ledger-adapter';
import { TranscriptView } from './transcript-view';

// highlight is stubbed globally in src/__test-utils__/setup.ts
const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
const node: SpineNode = { id: '1', kind: 'tool', label: 'read_file', category: 'read', status: 'ok', preview: '/repo/a.ts', children: [], isActive: false, seq: 0 };

describe('transcript density', () => {
  it('collapses code after 25 lines but copies everything', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const { container } = render(<CodeBlock code={lines} />);
    expect(container.querySelector('pre')?.textContent).not.toContain('line 40');
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenCalledWith(lines);
    fireEvent.click(screen.getByRole('button', { name: 'Show 15 more lines' }));
    expect(container.querySelector('pre')?.textContent).toContain('line 40');
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(container.querySelector('pre')?.textContent).not.toContain('line 40');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy());
  });
  it('collapses and expands tool output', () => {
    const { container } = render(<FullToolOutput preview={lines} />);
    expect(container.querySelector('pre')?.textContent).not.toContain('line 40');
    fireEvent.click(screen.getByRole('button', { name: 'Show 15 more lines' }));
    expect(container.querySelector('pre')?.textContent).toContain('line 40');
  });
  it('omits notice-only execution blocks', () => {
    const { container } = render(<TopologySpine nodes={[]} />);
    expect(container.textContent).toBe('');
    // Routine notices (turn complete, tool wave complete, etc.) are still suppressed.
    expect(groupIntoSpineSlots([{ kind: 'notice', id: 'notice', text: 'Done' }])).toEqual([]);
    expect(groupIntoSpineSlots([{ kind: 'notice', id: 'n1', text: 'turn complete · $0.0012 · 1.3s' }])).toEqual([]);
    expect(groupIntoSpineSlots([{ kind: 'notice', id: 'n2', text: 'tool wave complete' }])).toEqual([]);
    expect(groupIntoSpineSlots([{ kind: 'notice', id: 'n3', text: 'resumed' }])).toEqual([]);
  });
  it('surfaces attention notices as text slots even with no adjacent tool call', () => {
    const failed: TranscriptItem = { kind: 'notice', id: 'n-fail', text: 'turn failed · error · $0.0010 · 2.1s', noticeKind: 'turn-failed', stopReason: 'error' };
    const rateLimit: TranscriptItem = { kind: 'notice', id: 'n-rate', text: 'Rate limited (retrying in 5s)', noticeKind: 'rate-limit', retryAfterMs: 5000 };
    const paused: TranscriptItem = { kind: 'notice', id: 'n-pause', text: 'paused — usage limit', noticeKind: 'paused' };
    // budget_ceiling and stalled are fatal stopReasons — build via the adapter's
    // doneRecordToItem path so the test proves the mapping end to end.
    resetIdCounter();
    const budget = ledgerRecordToItem({ kind: 'done', stopReason: 'budget_ceiling', costUsd: 0.05, durationMs: 60000 }) as TranscriptItem;
    resetIdCounter();
    const stalled = ledgerRecordToItem({ kind: 'done', stopReason: 'stalled', costUsd: 0.002, durationMs: 10000 }) as TranscriptItem;

    expect(groupIntoSpineSlots([failed])).toEqual([{ kind: 'text', item: failed }]);
    expect(groupIntoSpineSlots([rateLimit])).toEqual([{ kind: 'text', item: rateLimit }]);
    expect(groupIntoSpineSlots([paused])).toEqual([{ kind: 'text', item: paused }]);
    expect(groupIntoSpineSlots([budget])).toEqual([{ kind: 'text', item: budget }]);
    expect(groupIntoSpineSlots([stalled])).toEqual([{ kind: 'text', item: stalled }]);
  });
  it('ejects attention notices from an execution run, keeping other notices inside', () => {
    const tool: TranscriptItem = { kind: 'tool', id: 't1', name: 'bash', inputPreview: 'echo hi', status: 'ok' };
    const activity: TranscriptItem = { kind: 'notice', id: 'n-act', text: 'Running 1 tool in parallel' };
    const failed: TranscriptItem = { kind: 'notice', id: 'n-fail', text: 'turn failed · error', noticeKind: 'turn-failed', stopReason: 'error' };

    // Activity notice stays inside the run (does not break execution grouping).
    // Failed notice is ejected as a text slot.
    const slots = groupIntoSpineSlots([tool, activity, failed]);
    expect(slots).toHaveLength(2);
    expect(slots[0]!.kind).toBe('execution');
    expect(slots[1]).toEqual({ kind: 'text', item: failed });
  });
  it('shows distinct relative paths and explicit success/error labels in both renderers', () => {
    render(<ToolSummaryCwd.Provider value="/repo"><TopologyNode node={node} /><TopologyNode node={{ ...node, id: '2', status: 'error', preview: '/repo/b.ts' }} /><ToolCallCard name="bash" inputPreview={'echo first\necho second'} status="ok" /></ToolSummaryCwd.Provider>);
    expect(screen.getByText('a.ts')).toBeTruthy();
    expect(screen.getByText('b.ts')).toBeTruthy();
    expect(screen.getByText('✓ Done')).toBeTruthy();
    expect(screen.getByText('! Error')).toBeTruthy();
    expect(screen.getByText('echo first')).toBeTruthy();
  });
  it('expands a nested agent with Enter and Space', () => {
    render(<TopologyNode node={{ ...node, kind: 'agent', children: [{ ...node, id: 'child', preview: '/repo/child.ts' }] }} />);
    const button = screen.getByRole('button');
    fireEvent.keyDown(button, { key: 'Enter' });
    expect(button).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(button, { key: ' ' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });
  it('renders attention notices in the transcript even with no adjacent tool call', () => {
    const items: TranscriptItem[] = [
      { kind: 'notice', id: 'n-fail', text: 'turn failed · error · $0.0010 · 2.1s', noticeKind: 'turn-failed', stopReason: 'error' },
      { kind: 'notice', id: 'n-pause', text: 'paused — usage limit', noticeKind: 'paused' },
      // Newest: a rate limit still being waited out.
      { kind: 'notice', id: 'n-rate', text: 'Rate limited (retrying in 5s)', noticeKind: 'rate-limit', retryAfterMs: 5000 },
    ];
    render(<TranscriptView items={items} />);
    // Each kind is visible: the failed turn as a failure row, the rate limit as
    // a waiting row, the pause as an attention notice.
    expect(screen.getByTestId('failure-row').textContent).toContain('The turn failed');
    expect(screen.getByTestId('rate-limit-row').textContent).toContain('retrying in 5s');
    expect(screen.getByTestId('attention-notice').textContent).toBe('paused — usage limit');
  });
  it('keeps routine notices hidden when they are the only items in a spine block', () => {
    const items: TranscriptItem[] = [
      { kind: 'notice', id: 'n-tc', text: 'turn complete · $0.0005 · 0.8s' },
      { kind: 'notice', id: 'n-twc', text: 'tool wave complete' },
    ];
    const { container } = render(<TranscriptView items={items} />);
    // No attention-notice testids, and the routine text must not appear.
    expect(screen.queryByTestId('attention-notice')).toBeNull();
    expect(container.textContent).not.toContain('turn complete');
    expect(container.textContent).not.toContain('tool wave complete');
  });
});

it('a failed command shows its command and the first line of its error, which opens in full', () => {
  const failed = { id: 'f', kind: 'tool', label: 'bash', category: 'shell', status: 'error', preview: 'pnpm test', output: '\nboom\nmore detail', isActive: false, children: [] } as unknown as React.ComponentProps<typeof TopologyNode>['node'];
  render(<TopologyNode node={failed} />);
  const row = screen.getByRole('button');
  expect(row).toHaveTextContent('! Error');
  expect(row).toHaveTextContent('pnpm test');
  expect(row).toHaveTextContent('boom');
  expect(row).not.toHaveTextContent('more detail');
  fireEvent.click(row);
  expect(screen.getByText(/more detail/)).toBeInTheDocument();
});

it('a failed agent call with children opens its children and its full error together', () => {
  const child = { id: 'c', kind: 'agent', label: 'scout', category: 'agent', status: 'error', isActive: false, children: [] };
  const agent = { id: 'a', kind: 'agent', label: 'agent', category: 'agent', status: 'error', preview: 'look around', output: 'timed out\nafter 45 minutes', isActive: false, children: [child] } as unknown as React.ComponentProps<typeof TopologyNode>['node'];
  render(<TopologyNode node={agent} />);
  const row = screen.getByRole('button');
  fireEvent.click(row);
  expect(screen.getByText('scout')).toBeInTheDocument();
  expect(screen.getByText(/after 45 minutes/)).toBeInTheDocument();
  fireEvent.click(row);
  expect(screen.queryByText('scout')).toBeNull();
  expect(screen.queryByText(/after 45 minutes/)).toBeNull();
});
