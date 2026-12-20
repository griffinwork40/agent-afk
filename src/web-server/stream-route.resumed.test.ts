/**
 * Regression: a session resumed after an earlier `closed` must keep streaming.
 *
 * History: tailLedger ended the stream at the FIRST `closed` record. Resume
 * reuses the stored session id, so its new turns land after that `closed` and
 * were never replayed or streamed: the browser showed nothing it sent after
 * Resume, live or after reload. A `closed` now ends the stream only when it
 * is the last record; a really closed session still gets the end frame.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startWebServer, type WebServerHandle } from './server.js';
import { getSessionsDir } from '../paths.js';
import { parseSseChunk } from './sse-protocol.js';

let tmpDir: string;
let origAfkHome: string | undefined;
let handle: WebServerHandle | undefined;
const SESSION = 'resumed-fixture-session';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-resumed-stream-'));
  origAfkHome = process.env['AFK_HOME'];
  process.env['AFK_HOME'] = tmpDir;
});

afterEach(async () => {
  await handle?.stop();
  handle = undefined;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (origAfkHome === undefined) delete process.env['AFK_HOME'];
  else process.env['AFK_HOME'] = origAfkHome;
});

function append(rec: Record<string, unknown>): void {
  const file = path.join(getSessionsDir(), SESSION, 'events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ v: 1, ts: Date.now(), ...rec })}\n`);
}

interface Read { kinds: string[]; texts: string[]; ended: boolean; endFrame: boolean }

/** Read until `until` holds, EOF, or the deadline; never waits past the deadline. */
async function read(h: WebServerHandle, until: (r: Read) => boolean, onRead?: (r: Read) => void, timeoutMs = 3000): Promise<Read> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const out: Read = { kinds: [], texts: [], ended: false, endFrame: false };
  try {
    const res = await fetch(`http://127.0.0.1:${h.port}/api/sessions/${SESSION}/stream`, {
      headers: { authorization: `Bearer ${h.token}` }, signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!until(out)) {
      const { done, value } = await reader.read();
      if (done) { out.ended = true; break; }
      buffer += decoder.decode(value, { stream: true });
      const { events, remainder } = parseSseChunk(buffer);
      buffer = remainder;
      for (const evt of events) {
        const p = JSON.parse(evt.data) as { end?: boolean; record?: { kind: string; text?: string } };
        if (p.end === true) out.endFrame = true;
        if (p.record) { out.kinds.push(p.record.kind); if (p.record.text) out.texts.push(p.record.text); }
      }
      onRead?.(out);
    }
  } catch { /* deadline */ } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return out;
}

describe('handleStream: a resumed session (records after an earlier closed)', () => {
  it('replays the turns written after the earlier closed and stays open for live ones', async () => {
    append({ kind: 'user', text: 'first' });
    append({ kind: 'done' });
    append({ kind: 'closed', reason: 'close' });
    append({ kind: 'reopened', model: 'haiku' });
    append({ kind: 'user', text: 'after resume' });
    append({ kind: 'assistant', text: 'reply after resume' });
    append({ kind: 'done' });
    handle = await startWebServer({ port: 0 });
    const h = handle;

    // Append the live record once the replay has delivered the resumed turn.
    let appended = false;
    const got = await read(h, (r) => r.texts.includes('live after resume'), (r) => {
      if (!appended && r.texts.includes('reply after resume')) {
        appended = true;
        append({ kind: 'assistant', text: 'live after resume' });
      }
    });

    expect(got.texts).toEqual(['first', 'after resume', 'reply after resume', 'live after resume']);
    expect(got.endFrame).toBe(false);
    expect(got.ended).toBe(false);
  });

  it('still ends with the end frame once the resumed session closes again', async () => {
    append({ kind: 'user', text: 'first' });
    append({ kind: 'closed' });
    append({ kind: 'user', text: 'after resume' });
    append({ kind: 'done' });
    append({ kind: 'closed' });
    handle = await startWebServer({ port: 0 });

    const got = await read(handle, () => false);
    expect(got.texts).toEqual(['first', 'after resume']);
    expect(got.kinds.filter((k) => k === 'closed')).toHaveLength(2);
    expect(got.endFrame).toBe(true);
    expect(got.ended).toBe(true);
  });

  it('a session whose ledger ends in closed still gets the end frame', async () => {
    append({ kind: 'user', text: 'only' });
    append({ kind: 'done' });
    append({ kind: 'closed' });
    handle = await startWebServer({ port: 0 });

    const got = await read(handle, () => false);
    expect(got.endFrame).toBe(true);
    expect(got.ended).toBe(true);
  });
});
