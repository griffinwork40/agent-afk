import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getSessionLedgerDir, getSessionLedgerPath } from '../paths.js';
import { handleStream } from './stream-route.js';
import { parseSseChunk } from './sse-protocol.js';
import { LiveBroker } from './live-broker.js';
import { AttachManager } from './attach-manager.js';
import { startFakeAttachServer, type FakeAttachServer } from '../__test-utils__/fake-attach-server.js';
import { waitFor } from '../__test-utils__/wait-for.js';

const id = 'term-stream';
let server: FakeAttachServer | undefined;
let manager: AttachManager | undefined;

beforeEach(() => {
  vi.stubEnv('AFK_STATE_DIR', mkdtempSync(join(tmpdir(), 'sse-attach-')));
  mkdirSync(getSessionLedgerDir(id), { recursive: true });
});
afterEach(async () => {
  manager?.stop();
  await server?.close();
  server = undefined;
  manager = undefined;
  vi.unstubAllEnvs();
});

describe('handleStream for an attached REPL session', () => {
  it('connects on demand, serves the durable ledger, the mid-turn snapshot and attach_state frames', async () => {
    // seg 0 was sealed by the REPL before we joined: it is already a durable record.
    writeFileSync(getSessionLedgerPath(id), JSON.stringify({ v: 1, ts: Date.now(), kind: 'assistant', seg: 0, text: 'AB' }) + '\n');
    const srv = await startFakeAttachServer(id);
    server = srv;
    srv.welcome = {
      t: 'welcome', v: 1, sessionId: id, state: { turnState: 'busy', queued: ['later'] },
      turn: { seq: 1, events: [
        { type: 'chunk', chunk: { type: 'content', content: 'AB' } },
        { type: 'chunk', chunk: { type: 'tool_use_detail', toolUseId: 't', toolName: 'bash', toolInput: '' } },
        { type: 'chunk', chunk: { type: 'content', content: 'CD' } },
      ] as never },
    };
    const live = new LiveBroker(0);
    const mgr = new AttachManager(live, { listPresence: async () => [{ sessionId: id, attachSocket: srv.socketPath, attachToken: srv.token }], presenceTtlMs: 0 });
    manager = mgr;
    const req = Object.assign(new EventEmitter(), { headers: {} });
    let raw = '';
    const res = { writeHead: vi.fn(), flushHeaders: vi.fn(), write: (chunk: string) => { raw += chunk; }, end: vi.fn() };
    const done = handleStream(req as IncomingMessage, res as unknown as ServerResponse, id, undefined, undefined, live, { manager: mgr, owned: new Set() });
    const frames = () => parseSseChunk(raw).events.map((e) => JSON.parse(e.data) as Record<string, unknown>);
    try {
      await waitFor(() => {
        expect(frames()).toContainEqual({ type: 'live_snapshot', turn: 1, seg: 1, part: 'text', text: 'CD' });
        expect(frames()).toContainEqual({ type: 'attach_state', connected: true, turnState: 'busy', queued: ['later'] });
      });
      // The sealed segment never gets a live draft (the ledger record covers it).
      expect(frames().some((f) => f['type'] === 'live_snapshot' && f['seg'] === 0)).toBe(false);
      srv.broadcast({ t: 'state', state: { turnState: 'idle', queued: [] } });
      await waitFor(() => expect(frames().at(-1)).toEqual({ type: 'attach_state', connected: true, turnState: 'idle', queued: [] }));
    } finally {
      req.emit('close');
      await done;
      live.cancelAll();
    }
  });
});
