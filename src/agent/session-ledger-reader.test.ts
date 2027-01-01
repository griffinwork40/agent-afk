import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSessionLedgerDir, getSessionLedgerPath } from '../paths.js';
import { ledgerGeneration, tailLedger } from './session-ledger-reader.js';
import type { LedgerRecord } from './session-ledger.js';
import { waitFor } from '../__test-utils__/wait-for.js';

// ---------------------------------------------------------------------------
// Module-level hook for the fsp.open mock (used by the resumed-session test).
// The mock is hoisted by Vitest; the callback lets individual tests inject
// per-fd behaviour without re-mocking.
// ---------------------------------------------------------------------------
// onFdClosed(count) is called after each FileHandle.close() on the ledger
// path, where count is the 1-based index of that fd's open call.
let onFdClosed: ((fdIndex: number) => void) | null = null;

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  let ledgerFdCount = 0;

  const open: typeof real.open = async (...args) => {
    const handle = await real.open(...args);
    // Only instrument handles whose path matches what the test registered.
    // We match on the path arg; if no hook is set, return the handle as-is.
    const pathArg = args[0];
    if (onFdClosed !== null && typeof pathArg === 'string') {
      ledgerFdCount++;
      const capturedIndex = ledgerFdCount;
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        await realClose();
        onFdClosed?.(capturedIndex);
      };
    }
    return handle;
  };

  return { ...real, default: { ...real, open }, open };
});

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
  // Reset the fd counter and hook before each test.
  onFdClosed = null;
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
  // History: #5990 moved heldClosed to outer scope so a `closed` at end of
  // one poll is not flushed as terminal until the next poll confirms nothing
  // follows.  This test exercises that exact path: `closed` ends one poll,
  // `reopened` + a record are appended to the same file (same inode) before
  // the next poll fires.
  //
  // Poll-boundary contract (deterministic, no fixed sleeps):
  //   fsp.open is mocked at module level (vi.mock is hoisted).  Every
  //   FileHandle opened on any path gets its close() wrapped to call the
  //   module-level onFdClosed(index) hook.  This test sets that hook: the
  //   first fd that closes AFTER `closed` has been appended to the file is
  //   the poll that consumed `closed` into heldClosed.  At that moment
  //   `reopened` + `after-resume` are appended synchronously inside close()
  //   — before the event loop yields — so they land in the file before the
  //   next poll's waitForChange resolves.  The next poll yields the held
  //   `closed`, then `reopened`, then `after-resume` without setting sawClosed.
  //   fs.watch may fire wake events, but both appends happen in the same
  //   synchronous callback so no watch event can split them across reads.
  it('holds closed across a poll boundary and keeps the tail alive when reopened follows in the next poll', async () => {
    const ledgerPath = getSessionLedgerPath(id);

    // Resolved inside the hook after reopened + after-resume are appended.
    let resolveAppended!: () => void;
    const appended = new Promise<void>((resolve) => { resolveAppended = resolve; });

    // closedAppended: set true just before the test appends `closed`.
    // The hook fires on the FIRST fd close after closedAppended is true:
    // that is the poll that read `closed` into heldClosed.
    let closedAppended = false;
    let hookFired = false;
    onFdClosed = (_fdIndex) => {
      if (!closedAppended || hookFired) return;
      hookFired = true;
      appendFileSync(
        ledgerPath,
        JSON.stringify({ v: 1, ts: Date.now(), kind: 'reopened' }) + '\n' +
        line('after-resume'),
      );
      resolveAppended();
    };

    writeFileSync(ledgerPath, line('before-close'));
    const abort = new AbortController();
    const seen: LedgerRecord[] = [];
    const reading = (async () => {
      for await (const rec of tailLedger(id, { fromStart: true, signal: abort.signal })) {
        seen.push(rec);
      }
    })();

    try {
      // Wait for fromStart to yield the initial record (fd 1 closes after this).
      await waitFor(() => expect(seen).toHaveLength(1));

      // Append `closed` — same file, same inode. The next poll that closes
      // its fd will be the one that consumed `closed` into heldClosed; the
      // hook then appends reopened + after-resume synchronously.
      closedAppended = true;
      appendFileSync(
        ledgerPath,
        JSON.stringify({ v: 1, ts: Date.now(), kind: 'closed', reason: 'done' }) + '\n',
      );

      // Wait until the hook has fired (the consuming poll's fd closed, reopened appended).
      await appended;

      // Poll 2 reads the new bytes: yields held `closed`, `reopened`, `after-resume`.
      // Expected sequence: before-close, closed, reopened, after-resume.
      await waitFor(() => expect(seen).toHaveLength(4));
      expect(seen.map((r) => r.kind)).toEqual(['assistant', 'closed', 'reopened', 'assistant']);

      // sawClosed must NOT have been set — append one more record and confirm
      // the tail is still alive. Under the pre-#5990 bug (closed terminal
      // immediately), the while-loop would have exited and this waitFor times out.
      appendFileSync(ledgerPath, line('still-alive'));
      await waitFor(() => expect(seen).toHaveLength(5));
      expect(seen[4]).toMatchObject({ kind: 'assistant' });
    } finally {
      onFdClosed = null;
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
