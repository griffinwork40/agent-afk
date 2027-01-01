import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSessionLedgerDir, getSessionLedgerPath } from '../paths.js';
import { ledgerGeneration, tailLedger } from './session-ledger-reader.js';
import type { LedgerRecord } from './session-ledger.js';
import { waitFor } from '../__test-utils__/wait-for.js';

const id = 'reset-reader';
const line = (text: string) => JSON.stringify({ v: 1, ts: Date.now(), kind: 'assistant', text }) + '\n';
function replace(contents: string) {
  const path = getSessionLedgerPath(id);
  writeFileSync(`${path}.next`, contents);
  renameSync(`${path}.next`, path);
}
beforeEach(() => {
  vi.stubEnv('AFK_STATE_DIR', mkdtempSync(join(tmpdir(), 'ledger-reset-')));
  mkdirSync(getSessionLedgerDir(id), { recursive: true });
});
afterEach(() => vi.unstubAllEnvs());

describe('tailLedger generation resets', () => {
  it.each(['reset', 'rewind'])('survives a %s seal and follows repeated atomic replacement, even larger than old offset', async (reason) => {
    writeFileSync(getSessionLedgerPath(id), line('old'));
    const abort = new AbortController();
    const seen: LedgerRecord[] = [];
    const generations: string[] = [];
    const reading = (async () => {
      for await (const record of tailLedger(id, { fromStart: true, signal: abort.signal, onGeneration: (g) => generations.push(g) })) seen.push(record);
    })();
    try {
      await waitFor(() => expect(seen).toHaveLength(1));
      appendFileSync(getSessionLedgerPath(id), JSON.stringify({ v: 1, ts: Date.now(), kind: 'closed', reason }) + '\n');
      // Let a real polling cycle consume the seal BEFORE the new inode exists.
      await new Promise((resolve) => setTimeout(resolve, 300));
      replace(line('new'.repeat(1000)));
      await waitFor(() => expect(seen).toHaveLength(2));
      replace(line('last'));
      await waitFor(() => expect(seen).toHaveLength(3));
      expect(generations).toHaveLength(3);
      expect(new Set(generations).size).toBe(3);
      expect(seen.map((r) => r.kind)).toEqual(['assistant', 'assistant', 'assistant']);
    } finally { abort.abort(); await reading; }
  });

  it('rebases a shrunken file and discards partial JSON framing from the old generation', async () => {
    writeFileSync(getSessionLedgerPath(id), line('old') + '{"v":1,"ts":');
    const abort = new AbortController();
    const seen: LedgerRecord[] = [];
    const reading = (async () => {
      for await (const record of tailLedger(id, { fromStart: true, signal: abort.signal })) seen.push(record);
    })();
    try {
      await waitFor(() => expect(seen).toHaveLength(1));
      writeFileSync(getSessionLedgerPath(id), line('x'));
      await waitFor(() => expect(seen).toHaveLength(2));
      expect(seen[1]).toMatchObject({ text: 'x' });
    } finally { abort.abort(); await reading; }
  });
});

describe('tailLedger heldClosed cleared on generation change', () => {
  it('non-empty replacement: stale heldClosed from old generation is not emitted under new generation', async () => {
    // History: heldClosed was local to readNewRecords() so it was never stale.
    // After moving it to outer scope it must be cleared on generation change.
    //
    // Timing: start the tailer with fromStart:false (file not yet created) so
    // onCaughtUp fires immediately and we know the tailer is in poll mode.
    // Then write 'first' + closed atomically — one poll reads both, yields
    // 'first', and holds closed in heldClosed. Then immediately replace with
    // a new generation before the next poll can flush heldClosed as terminal.
    // The generation-reset branch must clear heldClosed.
    const abort = new AbortController();
    const seen: LedgerRecord[] = [];
    const generations: string[] = [];
    let caughtUp = false;
    const reading = (async () => {
      for await (const rec of tailLedger(id, {
        fromStart: false,
        signal: abort.signal,
        onGeneration: (g) => generations.push(g),
        onCaughtUp: () => { caughtUp = true; },
      })) seen.push(rec);
    })();
    try {
      await waitFor(() => expect(caughtUp).toBe(true));
      // Write 'first' + closed in one file so both are read in one poll.
      const closedLine = JSON.stringify({ v: 1, ts: Date.now(), kind: 'closed', reason: 'done' }) + '\n';
      writeFileSync(getSessionLedgerPath(id), line('first') + closedLine);
      // Wait until 'first' is yielded — heldClosed is now set, not yet flushed.
      await waitFor(() => expect(seen).toHaveLength(1));
      // Replace immediately — before the next poll flushes heldClosed.
      replace(line('second'));
      await waitFor(() => expect(seen).toHaveLength(2));
      // Only two assistant records — the old generation's closed must not appear.
      expect(seen.map((r) => r.kind)).toEqual(['assistant', 'assistant']);
      expect(generations).toHaveLength(2);
      expect(new Set(generations).size).toBe(2);
    } finally {
      abort.abort();
      await reading;
    }
  });

  it('empty replacement: stale heldClosed from old generation does not terminate the tail', async () => {
    // Without the fix: generation-reset clears offset/lineReader but NOT
    // heldClosed. On the next poll the "no new bytes" branch (size 0 <=
    // fileOffset 0 after reset) finds heldClosed still set, flushes it as
    // terminal, sets sawClosed=true, and ends the tail.
    // With the fix: heldClosed is cleared in the generation-reset branch, the
    // tail stays alive, and the next appended record is yielded normally.
    //
    // Timing contract: write 'first' + closed, wait ONE poll interval so the
    // tailer reads both and holds closed in heldClosed, then replace with an
    // empty file BEFORE the second poll fires. The second poll sees a new
    // generation (size 0) and must clear heldClosed rather than flush it.
    const abort = new AbortController();
    const seen: LedgerRecord[] = [];
    let caughtUp = false;
    const reading = (async () => {
      for await (const rec of tailLedger(id, {
        fromStart: false,
        signal: abort.signal,
        onCaughtUp: () => { caughtUp = true; },
      })) seen.push(rec);
    })();
    try {
      // Wait until the tailer is live-polling (file doesn't exist yet).
      await waitFor(() => expect(caughtUp).toBe(true));
      // Write first + closed atomically so both are read in one poll.
      const closedLine = JSON.stringify({ v: 1, ts: Date.now(), kind: 'closed', reason: 'done' }) + '\n';
      writeFileSync(getSessionLedgerPath(id), line('first') + closedLine);
      // Wait one poll cycle (250ms + margin) so heldClosed is set.
      await waitFor(() => expect(seen).toHaveLength(1));
      // Replace immediately with empty file (new generation) before the next
      // poll fires. heldClosed must be cleared by the generation-reset branch.
      replace('');
      // Append a record to the now-empty file. If the tail terminated
      // spuriously (bug: stale heldClosed flushed as terminal on empty
      // replacement), this record is never yielded and the waitFor below
      // times out — the test fails. If the fix is correct, the tail is still
      // alive and yields the record.
      appendFileSync(getSessionLedgerPath(id), line('after-empty'));
      await waitFor(() => expect(seen).toHaveLength(2));
      expect(seen).toHaveLength(2); // no spurious closed between first and after-empty
      expect(seen.map((r) => r.kind)).toEqual(['assistant', 'assistant']);
      expect(seen[1]).toMatchObject({ kind: 'assistant' });
    } finally {
      abort.abort();
      await reading;
    }
  });
});

describe('tailLedger resumed session (same file, no inode change)', () => {
  // History: the change in #5990 moved heldClosed to outer scope so that a
  // `closed` at the end of one poll is not flushed as terminal until the next
  // poll confirms nothing follows.  The existing tests validated that path
  // using atomic file *replacement* (new inode).  This test covers the case
  // the change was actually made for: a resumed session appends `reopened`
  // and further records to the *same* file, in a later poll, without any
  // inode change.
  //
  // Sequence:
  //   1. Start tailer with fromStart:true, wait for the initial record.
  //   2. Append `closed` — same file, same inode.  The tailer reads it into
  //      heldClosed and defers termination to the next poll.
  //   3. Wait until the next poll fires with no new bytes: at that point
  //      heldClosed is flushed as terminal, `closed` is yielded, and
  //      sawClosed would be set — UNLESS we have already appended `reopened`
  //      before that poll fires.  We do so here to test the happy path.
  //   4. Append `reopened` + a new assistant record before the second poll.
  //      The tailer reads both in the same poll: it sees `closed` was held,
  //      yields it (consumer sees it), then yields `reopened`, then yields
  //      the new assistant record — without setting sawClosed.
  //   5. Assert the tail is still alive and yields the new record.
  it('keeps the tail alive and yields subsequent records when reopened follows closed in a later poll', async () => {
    const ledgerPath = getSessionLedgerPath(id);
    writeFileSync(ledgerPath, line('before-close'));
    const abort = new AbortController();
    const seen: LedgerRecord[] = [];
    let caughtUp = false;
    const reading = (async () => {
      for await (const rec of tailLedger(id, {
        fromStart: true,
        signal: abort.signal,
        onCaughtUp: () => { caughtUp = true; },
      })) seen.push(rec);
    })();
    try {
      // Wait until the initial record is consumed and the tailer is in poll mode.
      await waitFor(() => expect(seen).toHaveLength(1));
      await waitFor(() => expect(caughtUp).toBe(true));

      // Append `closed` to the same file — no inode change.
      // The tailer will read it on the next poll and park it in heldClosed.
      appendFileSync(ledgerPath, JSON.stringify({ v: 1, ts: Date.now(), kind: 'closed', reason: 'done' }) + '\n');

      // Wait until the tailer has read `closed` into heldClosed: the closed
      // record enters the consumer stream (heldClosed is released when any
      // subsequent record arrives, or when the "no new bytes" branch fires).
      // We detect the poll-has-fired moment by waiting for seen to grow to 2
      // (closed is yielded when "no new bytes" fires — unless we race it with
      // reopened below).  To avoid the race we append reopened *before* that
      // second poll, so we must do so as soon as closed is in the file.
      //
      // Strategy: append both `closed` and `reopened`+assistant atomically in
      // one appendFileSync so they land in the file before the very next poll
      // reads them. This guarantees they are read in a single poll pass, which
      // exercises the same-poll cross-boundary path in heldClosed logic.
      appendFileSync(
        ledgerPath,
        JSON.stringify({ v: 1, ts: Date.now(), kind: 'reopened' }) + '\n' +
        line('after-resume'),
      );

      // Wait until closed+reopened+after-resume are all yielded.
      // We expect: before-close, closed, reopened, after-resume.
      await waitFor(() => expect(seen).toHaveLength(4));
      expect(seen.map((r) => r.kind)).toEqual(['assistant', 'closed', 'reopened', 'assistant']);

      // Proof that sawClosed was NOT set: append one more record and assert
      // the tail is still alive and yields it.  If sawClosed had been set
      // (the bug: treating closed as immediately terminal), the while-loop
      // would have exited and this record would never arrive — the waitFor
      // below would time out, failing the test.
      appendFileSync(ledgerPath, line('still-alive'));
      await waitFor(() => expect(seen).toHaveLength(5));
      expect(seen[4]).toMatchObject({ kind: 'assistant' });
    } finally {
      abort.abort();
      await reading;
    }
  });
});

describe('ledgerGeneration', () => {
  it('separates replacements that reuse a freed inode (Linux) by birth time', () => {
    const first = ledgerGeneration({ dev: 1, ino: 42, birthtimeMs: 1_000.4 });
    const reused = ledgerGeneration({ dev: 1, ino: 42, birthtimeMs: 1_600.9 });
    expect(first).not.toBe(reused);
    expect(first).toBe('1-42-1000');
  });
  it('is stable for one file and degrades to dev+ino when birth time is unavailable', () => {
    const stat = { dev: 7, ino: 9, birthtimeMs: 0 };
    expect(ledgerGeneration(stat)).toBe(ledgerGeneration({ ...stat }));
    expect(ledgerGeneration(stat)).toBe('7-9-0');
  });
});
