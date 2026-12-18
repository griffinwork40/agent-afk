import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getSessionLedgerDir, getSessionLedgerPath } from '../paths.js';
import { handleStream } from './stream-route.js';
import { parseSseChunk } from './sse-protocol.js';
import { ChoiceBroker } from './choice-broker.js';
import { renameWithRetrySync } from '../utils/atomic-write.js';
import { waitFor } from '../__test-utils__/wait-for.js';

// NTFS model: 64-bit file IDs carry the sequence number in the high bits, so
// they exceed 2^53, and filesystem tunneling hands a re-created name the old
// creation time. Each distinct real file gets ino 2^54+n and one shared birth
// time; number stats round every such ino to 2^54 (the Windows CI flake).
const ntfs = vi.hoisted(() => ({ on: false, ids: new Map<string, bigint>() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const fake = async (handle: import('node:fs/promises').FileHandle, opts?: { bigint?: boolean }) => {
    const exact = await handle.stat({ bigint: true });
    const key = `${exact.dev}-${exact.ino}-${exact.birthtimeNs}`;
    if (!ntfs.ids.has(key)) ntfs.ids.set(key, (1n << 54n) + BigInt(ntfs.ids.size));
    const ino = ntfs.ids.get(key)!;
    const stat = await handle.stat(opts?.bigint ? { bigint: true } : undefined);
    return Object.assign(stat, opts?.bigint
      ? { ino, birthtimeMs: 1_700_000_000_000n }
      : { ino: Number(ino), birthtimeMs: 1_700_000_000_000.5 });
  };
  const open: typeof real.open = async (...args) => {
    const handle = await real.open(...args);
    if (!ntfs.on) return handle;
    return new Proxy(handle, {
      get(target, prop) {
        if (prop === 'stat') return (opts?: { bigint?: boolean }) => fake(target, opts);
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  return { ...real, default: { ...real, open }, open };
});

const id = 'reset-stream';
const record = (text: string) => JSON.stringify({ v: 1, ts: Date.now(), kind: 'assistant', text }) + '\n';
function replace(text: string) {
  const file = getSessionLedgerPath(id);
  writeFileSync(`${file}.next`, record(text));
  renameWithRetrySync(`${file}.next`, file);
}
function connect(lastEventId?: string, choices?: ChoiceBroker) {
  const req = Object.assign(new EventEmitter(), { headers: { ...(lastEventId ? { 'last-event-id': lastEventId } : {}) } });
  let raw = '';
  const res = { writeHead: vi.fn(), flushHeaders: vi.fn(), write: (chunk: string) => { raw += chunk; }, end: vi.fn() };
  const done = handleStream(req as IncomingMessage, res as unknown as ServerResponse, id, undefined, choices);
  return {
    res, done,
    frames: () => parseSseChunk(raw).events.map((e) => ({ id: e.id, data: JSON.parse(e.data) })),
    disconnect: () => req.emit('close'),
  };
}
beforeEach(() => {
  vi.stubEnv('AFK_STATE_DIR', mkdtempSync(join(tmpdir(), 'sse-reset-')));
  mkdirSync(getSessionLedgerDir(id), { recursive: true });
});
afterEach(() => { vi.unstubAllEnvs(); ntfs.on = false; ntfs.ids.clear(); });

describe('stream clear generations (real disk tailers)', () => {
  it('keeps two existing clients alive across reset seals, emits resets before new data on repeated clears', async () => {
    writeFileSync(getSessionLedgerPath(id), record('old'));
    const tabs = [connect(), connect()];
    try {
      await waitFor(() => tabs.forEach((tab) => expect(tab.frames()).toHaveLength(1)));
      appendFileSync(getSessionLedgerPath(id), JSON.stringify({ v: 1, ts: Date.now(), kind: 'closed', reason: 'reset' }) + '\n');
      await new Promise((resolve) => setTimeout(resolve, 300));
      tabs.forEach((tab) => expect(tab.res.end).not.toHaveBeenCalled());
      replace('new'.repeat(1000));
      await waitFor(() => tabs.forEach((tab) => expect(tab.frames()).toHaveLength(3)));
      replace('final');
      await waitFor(() => tabs.forEach((tab) => expect(tab.frames()).toHaveLength(5)));
      for (const tab of tabs) {
        const frames = tab.frames();
        expect(frames.map((f) => f.data.reset ?? f.data.record.text)).toEqual(['old', true, 'new'.repeat(1000), true, 'final']);
        expect(new Set(frames.filter((f) => f.id).map((f) => f.id)).size).toBe(3);
        expect(frames.some((f) => f.data.end)).toBe(false);
      }
    } finally { tabs.forEach((tab) => tab.disconnect()); await Promise.all(tabs.map((tab) => tab.done)); }
  });

  it('keeps generation ids distinct when NTFS file ids exceed 2^53 and birth times tunnel', async () => {
    ntfs.on = true;
    writeFileSync(getSessionLedgerPath(id), record('old'));
    const tab = connect();
    try {
      await waitFor(() => expect(tab.frames()).toHaveLength(1));
      replace('new');
      await waitFor(() => expect(tab.frames()).toHaveLength(3));
      replace('final');
      await waitFor(() => expect(tab.frames()).toHaveLength(5));
      const frames = tab.frames();
      expect(frames.map((f) => f.data.reset ?? f.data.record.text)).toEqual(['old', true, 'new', true, 'final']);
      expect(frames.filter((f) => f.id).map((f) => f.id)).toEqual([
        expect.stringMatching(/-18014398509481984-1700000000000:1$/),
        expect.stringMatching(/-18014398509481985-1700000000000:1$/),
        expect.stringMatching(/-18014398509481986-1700000000000:1$/),
      ]);
    } finally { tab.disconnect(); await tab.done; }
  });

  it('restores the active choice after a stale-cursor reset, keeping it answerable', async () => {
    writeFileSync(getSessionLedgerPath(id), record('old'));
    const first = connect();
    await waitFor(() => expect(first.frames()).toHaveLength(1));
    const oldCursor = first.frames()[0]!.id!;
    first.disconnect(); await first.done;
    replace('new');
    const choices = new ChoiceBroker();
    const request = { corrId: 'active', title: 'Pick', options: [{ value: 'yes', label: 'Yes' }], cancellable: true };
    const answer = choices.choose(id, request);
    const tab = connect(oldCursor, choices);
    try {
      await waitFor(() => expect(tab.frames().some((f) => f.data.record?.text === 'new')).toBe(true));
      // Model the browser reset reducer, not just the existence of a request:
      // a pre-reset snapshot must not be the only copy of an active choice.
      const visible = new Map<string, unknown>();
      for (const { data } of tab.frames()) {
        if (data.reset) visible.clear();
        if (data.type === 'choice_request') visible.set(data.request.corrId, data.request);
      }
      expect(visible.get(request.corrId)).toEqual(request);
      const resetIndex = tab.frames().findIndex((f) => f.data.reset);
      expect(tab.frames().slice(resetIndex + 1).some((f) => f.data.type === 'choice_request' && !f.id)).toBe(true);
      expect(choices.answer(id, request.corrId, 'yes')).toBe('answered');
      expect(await answer).toBe('yes');
      expect(tab.frames().at(-1)?.data).toEqual({ type: 'choice_settled', corrId: request.corrId });
    } finally { tab.disconnect(); await tab.done; choices.cancelAll(); }
  });

  it('rebases an old-generation reconnect cursor, then resumes the new generation without duplicates', async () => {
    writeFileSync(getSessionLedgerPath(id), record('old'));
    const first = connect();
    await waitFor(() => expect(first.frames()).toHaveLength(1));
    const oldCursor = first.frames()[0]!.id!;
    first.disconnect(); await first.done;
    replace('new');
    const second = connect(oldCursor);
    try {
      await waitFor(() => expect(second.frames()).toHaveLength(2));
      expect(second.frames()[0]?.data).toEqual({ reset: true });
      expect(second.frames()[1]?.data).toMatchObject({ record: { text: 'new' }, replay: true });
      const newCursor = second.frames()[1]!.id!;
      second.disconnect(); await second.done;
      appendFileSync(getSessionLedgerPath(id), record('next'));
      const third = connect(newCursor);
      try {
        await waitFor(() => expect(third.frames()).toHaveLength(1));
        expect(third.frames()[0]?.data.record.text).toBe('next');
      } finally { third.disconnect(); await third.done; }
    } finally { second.disconnect(); await second.done; }
  });
});
