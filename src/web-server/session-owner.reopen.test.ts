import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markLedgerReopened } from './session-owner.reopen.js';
import { getSessionLedgerPath } from '../paths.js';

// Allow selective mocking of node:fs named exports (ESM namespace mock).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual };
});

let tmp: string;
let orig: string | undefined;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-reopen-'));
  orig = process.env['AFK_HOME'];
  process.env['AFK_HOME'] = tmp;
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
  if (orig === undefined) delete process.env['AFK_HOME'];
  else process.env['AFK_HOME'] = orig;
});

describe('markLedgerReopened', () => {
  it('appends a reopened record carrying the model after the existing closed', () => {
    const file = getSessionLedgerPath('sess-1');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ v: 1, ts: 1, kind: 'closed' })}\n`);
    expect(markLedgerReopened('sess-1', 'opus')).toBe(true);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; model?: string });
    expect(lines.map((l) => l.kind)).toEqual(['closed', 'reopened']);
    expect(lines[1]?.model).toBe('opus');
  });

  it('creates nothing when the session has no ledger, and rejects unsafe ids', () => {
    expect(markLedgerReopened('no-ledger', 'opus')).toBe(false);
    expect(fs.existsSync(getSessionLedgerPath('no-ledger'))).toBe(false);
    expect(markLedgerReopened('../escape', 'opus')).toBe(false);
  });

  it('returns false when openSync throws ENOENT (deletion race between check and open)', () => {
    // The old appendFileSync code used O_CREAT which would have silently created
    // a new file holding only the reopened record. The new openSync without
    // O_CREAT must return false when ENOENT is thrown at open time — the file
    // could have been deleted between our ledgerExists check and the actual open.
    // We use vi.mock + vi.spyOn to inject ENOENT at the open call while the file
    // still exists on disk, distinguishing this from the no-ledger case above.
    const file = getSessionLedgerPath('sess-race');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ v: 1, ts: 1, kind: 'closed' })}\n`);
    const enoent = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    vi.spyOn(fs, 'openSync').mockImplementationOnce(() => { throw enoent; });
    expect(markLedgerReopened('sess-race', 'opus')).toBe(false);
    // File is untouched — the mock only prevented the open, not an actual delete.
    expect(fs.existsSync(file)).toBe(true);
  });

  it('appends without model field when model is undefined', () => {
    const file = getSessionLedgerPath('sess-nomodel');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ v: 1, ts: 1, kind: 'closed' })}\n`);
    expect(markLedgerReopened('sess-nomodel', undefined)).toBe(true);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; model?: string });
    expect(lines.map((l) => l.kind)).toEqual(['closed', 'reopened']);
    expect('model' in (lines[1] ?? {})).toBe(false);
  });
});
