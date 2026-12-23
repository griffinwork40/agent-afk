/**
 * End-to-end coverage for #5934: a subagent that settles `succeeded` but
 * reported Blocked must reach the web transcript as blocked. Drives the real
 * emission source (the fork terminal hook) through the ledger projection and
 * the web adapter, so a gap in any layer fails here.
 */
import { describe, it, expect, vi } from 'vitest';
import type { AbortGraph } from '../../agent/abort-graph.js';
import type { OutputEvent } from '../../agent/types/session-types.js';
import { makeForkTerminalHook } from '../../agent/subagent/fork-terminal-hook.js';
import type { SubagentHandleImpl } from '../../agent/subagent/handle.js';
import { createEmptyTrace } from '../../agent/subagent/result.js';
import { projectOutputEvent } from '../../agent/session-ledger-project.js';
import { ledgerRecordToItem, type TranscriptItem } from './ledger-adapter.js';

const BLOCKED_REPORT = [
  'I looked at the repo.',
  '',
  '**Blocked**',
  '- What blocks: I have no `skill` tool on this surface',
  '- What must change to unblock: dispatch a general-purpose agent',
].join('\n');

function terminalEvent(status: 'succeeded' | 'failed', lastMessage: string): OutputEvent {
  const events: OutputEvent[] = [];
  const handle = {
    _currentStatus: status,
    _currentTrace: createEmptyTrace(),
    _lastDurationMs: 5,
    _lastStopReason: 'end_turn',
    _lastMessage: lastMessage,
  } as SubagentHandleImpl<unknown>;
  const hook = makeForkTerminalHook(
    {
      id: 'child-blocked',
      stopOccupancyHeartbeat: vi.fn(),
      getOutputEventSink: () => (e) => events.push(e),
      activeMap: new Map(),
      abortGraph: { dispose: vi.fn() } as unknown as AbortGraph,
      logWriter: undefined,
      completedCache: { recordHandle: vi.fn() },
    },
    { current: handle },
  );
  hook();
  expect(events).toHaveLength(1);
  return events[0]!;
}

function toItem(event: OutputEvent): TranscriptItem | undefined {
  const payload = projectOutputEvent(event);
  expect(payload).not.toBeNull();
  return ledgerRecordToItem(payload as Record<string, unknown> & { kind: string });
}

describe('blocked subagent: OutputEvent → projectOutputEvent → ledgerRecordToItem', () => {
  it('surfaces blocked and blockedReason on the web transcript item', () => {
    const item = toItem(terminalEvent('succeeded', BLOCKED_REPORT));
    expect(item?.kind).toBe('subagent');
    if (item?.kind !== 'subagent') return;
    expect(item.status).toBe('succeeded');
    expect(item.blocked).toBe(true);
    expect(item.blockedReason).toMatch(/^terminal_state: .*no `skill` tool/);
  });

  it('leaves an ordinary success unflagged', () => {
    const item = toItem(terminalEvent('succeeded', 'All done. Findings attached.'));
    expect(item?.kind).toBe('subagent');
    if (item?.kind !== 'subagent') return;
    expect(item.blocked).toBeUndefined();
    expect(item.blockedReason).toBeUndefined();
  });

  it('does not stamp blocked on a failed child even if its text says Blocked', () => {
    const item = toItem(terminalEvent('failed', BLOCKED_REPORT));
    expect(item?.kind).toBe('subagent');
    if (item?.kind !== 'subagent') return;
    expect(item.status).toBe('failed');
    expect(item.blocked).toBeUndefined();
  });
});
