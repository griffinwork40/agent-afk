import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getSessionLedgerDir, getSessionLedgerPath } from '../paths.js';
import { handleStream } from './stream-route.js';
import { parseSseChunk } from './sse-protocol.js';
import { LiveBroker } from './live-broker.js';
import type { OutputEvent } from '../agent/types/session-types.js';
import { SessionLedgerWriter } from '../agent/session-ledger.js';
import { ledgerRecordToItem } from './shared/ledger-adapter.js';
import { waitFor } from '../__test-utils__/wait-for.js';

const id = 'live-stream';
const record = (text: string) => JSON.stringify({ v: 1, ts: Date.now(), kind: 'assistant', text }) + '\n';
const text = (content: string): OutputEvent => ({ type: 'chunk', chunk: { type: 'content', content } });

function connect(live: LiveBroker, lastEventId?: string) {
  const req = Object.assign(new EventEmitter(), { headers: { ...(lastEventId ? { 'last-event-id': lastEventId } : {}) } });
  let raw = '';
  const res = { writeHead: vi.fn(), flushHeaders: vi.fn(), write: (chunk: string) => { raw += chunk; }, end: vi.fn() };
  const done = handleStream(req as IncomingMessage, res as unknown as ServerResponse, id, undefined, undefined, live);
  return {
    done,
    frames: () => parseSseChunk(raw).events.map((e) => ({ id: e.id, data: JSON.parse(e.data) })),
    disconnect: () => req.emit('close'),
  };
}

beforeEach(() => {
  vi.stubEnv('AFK_STATE_DIR', mkdtempSync(join(tmpdir(), 'sse-live-')));
  mkdirSync(getSessionLedgerDir(id), { recursive: true });
});
afterEach(() => vi.unstubAllEnvs());

describe('handleStream live frames', () => {
  it('writes the open-segment snapshot after replay, then id-less deltas that never move the cursor', async () => {
    writeFileSync(getSessionLedgerPath(id), record('old answer'));
    const live = new LiveBroker(0);
    live.beginTurn(id);
    live.observe(id, text('Hel'));
    const tab = connect(live);
    try {
      await waitFor(() => expect(tab.frames().some((f) => f.data.type === 'live_snapshot')).toBe(true));
      const frames = tab.frames();
      expect(frames[0]!.data.record.text).toBe('old answer');
      expect(frames[1]).toEqual({ id: undefined, data: { type: 'live_snapshot', turn: 1, seg: 0, part: 'text', text: 'Hel' } });
      live.observe(id, text('lo'));
      await waitFor(() => expect(tab.frames().some((f) => f.data.type === 'live_delta')).toBe(true));
      const delta = tab.frames().find((f) => f.data.type === 'live_delta')!;
      expect(delta).toEqual({ id: undefined, data: { type: 'live_delta', turn: 1, seg: 0, part: 'text', offset: 3, text: 'lo' } });
      // The durable cursor is still the ledger frame's id.
      appendFileSync(getSessionLedgerPath(id), record('next'));
      await waitFor(() => expect(tab.frames().filter((f) => f.id).length).toBe(2));
      const ids = tab.frames().filter((f) => f.id).map((f) => f.id!);
      expect(ids[1]!.split(':')[0]).toBe(ids[0]!.split(':')[0]);
    } finally { tab.disconnect(); await tab.done; live.cancelAll(); }
  });

  it('tails and replays the same persisted compaction notice in turn order', async () => {
    const writer = new SessionLedgerWriter(id);
    writer.recordUser('Continue');
    const live = new LiveBroker(0);
    live.beginTurn(id);
    live.observe(id, text('Draft'));
    const tab = connect(live);
    const notice = 'Earlier turns summarized · ~31k tokens freed · 6s';
    try {
      // Snapshot is sent only once the replay has drained and the tail is live.
      await waitFor(() => expect(tab.frames().some((f) => f.data.type === 'live_snapshot')).toBe(true));
      writer.recordEvent({
        type: 'notice', kind: 'compaction', text: 'Compacting earlier turns…',
        compaction: { phase: 'started', trigger: 'token_threshold', startedAt: 1 },
      });
      writer.recordEvent({
        type: 'notice', kind: 'compaction', text: notice,
        compaction: { phase: 'ended', trigger: 'token_threshold', elapsedMs: 6000, outcome: 'summarized', tokensFreed: 31_000 },
      });
      writer.record({ kind: 'assistant', text: 'Answer' });
      await writer.close();
      await tab.done;
      const records = tab.frames().filter((f) => f.data.record);
      expect(records.map((f) => f.data.record.kind)).toEqual(['user', 'compaction', 'assistant', 'closed']);
      const ended = records[1]!;
      expect(ended.data.replay).toBe(false);
      expect(ledgerRecordToItem(ended.data.record)).toMatchObject({ kind: 'notice', noticeKind: 'compaction', text: notice });

      const reopened = connect(new LiveBroker(0));
      try {
        await reopened.done;
        const replayed = reopened.frames().find((f) => f.data.record?.kind === 'compaction');
        expect(replayed).toEqual({ id: ended.id, data: { record: ended.data.record, replay: true } });
      } finally { reopened.disconnect(); }
    } finally { tab.disconnect(); await tab.done; await writer.close(); live.cancelAll(); }
  });

  it('replays the snapshot after a ledger reset', async () => {
    writeFileSync(getSessionLedgerPath(id), record('old'));
    const live = new LiveBroker(0);
    const tab = connect(live);
    try {
      await waitFor(() => expect(tab.frames()).toHaveLength(1));
      live.beginTurn(id);
      live.observe(id, text('streaming'));
      const file = getSessionLedgerPath(id);
      writeFileSync(`${file}.next`, record('new'));
      renameSync(`${file}.next`, file);
      await waitFor(() => {
        const frames = tab.frames();
        const reset = frames.findIndex((f) => f.data.reset);
        expect(reset).toBeGreaterThan(0);
        expect(frames.slice(reset + 1).some((f) => f.data.type === 'live_snapshot' && f.data.text === 'streaming')).toBe(true);
      });
    } finally { tab.disconnect(); await tab.done; live.cancelAll(); }
  });
});
