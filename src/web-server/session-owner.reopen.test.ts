import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markLedgerReopened } from './session-owner.reopen.js';
import { getSessionLedgerPath } from '../paths.js';

let tmp: string;
let orig: string | undefined;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-reopen-'));
  orig = process.env['AFK_HOME'];
  process.env['AFK_HOME'] = tmp;
});
afterEach(() => {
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
});
