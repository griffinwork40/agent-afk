/**
 * Integration tests for read_journal subagent-handle and caller-alias
 * resolution against the per-file temp AFK_HOME set by the global test setup.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveJournalSessionId } from './journal.resolve.js';
import { readJournalHandler } from './journal.js';
import { getSessionJournalPath, getSessionsDir, getSubagentJournalPath, getWitnessRoot } from '../../../paths.js';
import type { ToolHandlerContext } from '../types.js';

afterEach(async () => {
  await rm(getSessionsDir(), { recursive: true, force: true }).catch(() => undefined);
  await rm(getWitnessRoot(), { recursive: true, force: true }).catch(() => undefined);
});

const ROOT = '9aee7531-1111-4222-8333-000000000001';
const ROOT2 = '7bcd0000-1111-4222-8333-000000000002';
const HANDLE = 'issue--5104-1795104924763-2';
const SIBLING = 'critic--paranoid-1797524441035-5';
const signal = new AbortController().signal;

function textRec(text: string, index: number, ts = index + 1): string {
  return JSON.stringify({ v: 1, ts, kind: 'append', index, message: { role: 'user', content: [{ type: 'text', text }] } });
}

function resultRec(toolUseId: string, text: string, index: number, ts: number): string {
  return JSON.stringify({
    v: 1, ts, kind: 'append', index,
    message: { role: 'user', content: [{ type: 'tool_result', toolUseId, content: [{ type: 'text', text }] }] },
  });
}

async function writeLines(path: string, lines: string[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.join('\n') + '\n', 'utf-8');
}

const rootJournal = (id: string, lines: string[] = [textRec('root msg', 0)]) => writeLines(getSessionJournalPath(id), lines);
const childJournal = (root: string, handle: string, lines: string[]) => writeLines(getSubagentJournalPath(root, handle), lines);

async function writeSidecar(id: string, name: string): Promise<void> {
  await mkdir(getSessionsDir(), { recursive: true });
  await writeFile(join(getSessionsDir(), `${id}.json`), JSON.stringify({ sessionId: id, name, savedAt: 1 }), 'utf-8');
}

function errorOf(res: Awaited<ReturnType<typeof resolveJournalSessionId>>): string {
  if (!('error' in res)) throw new Error(`expected an error, got ${JSON.stringify(res)}`);
  return res.error;
}

async function call(input: Record<string, unknown>, ctx?: ToolHandlerContext): Promise<Record<string, unknown>> {
  const res = await readJournalHandler(input, signal, ctx);
  if (res.isError) throw new Error(String(res.content));
  return JSON.parse(res.content as string) as Record<string, unknown>;
}

describe('read_journal — subagent handles', () => {
  it('resolves a handle to root + subagent and returns only the child conversation', async () => {
    await rootJournal(ROOT);
    await childJournal(ROOT, HANDLE, [textRec('child msg', 0)]);
    expect(await resolveJournalSessionId(HANDLE)).toEqual({ sessionId: ROOT, subagentId: HANDLE });
    const out = await call({ session: HANDLE });
    expect(out['sessionId']).toBe(ROOT);
    expect(out['subagent_id']).toBe(HANDLE);
    expect(JSON.stringify(out['messages'])).toContain('child msg');
    expect(JSON.stringify(out['messages'])).not.toContain('root msg');
  });

  it('tool_use_id under a handle reads only that child; root lookup still scans every journal', async () => {
    await rootJournal(ROOT);
    await childJournal(ROOT, HANDLE, [resultRec('tu_1', 'from child', 0, 10)]);
    await childJournal(ROOT, SIBLING, [resultRec('tu_1', 'from sibling', 0, 99)]);
    const child = await call({ session: HANDLE, tool_use_id: 'tu_1' });
    expect(child).toMatchObject({ sessionId: ROOT, subagent_id: HANDLE, result: 'from child' });
    const root = await call({ session: ROOT, tool_use_id: 'tu_1' });
    expect(root).toMatchObject({ sessionId: ROOT, subagent_id: SIBLING, result: 'from sibling' });
  });

  it('tool_use_id present only in a sibling is not found under the handle', async () => {
    await rootJournal(ROOT);
    await childJournal(ROOT, HANDLE, [textRec('x', 0)]);
    await childJournal(ROOT, SIBLING, [resultRec('tu_2', 'sibling only', 0, 5)]);
    const out = await call({ session: HANDLE, tool_use_id: 'tu_2' });
    expect(out['result']).toBeNull();
    expect(out['subagent_id']).toBe(HANDLE);
  });

  it('a handle under two roots is ambiguous; <root>/<handle> disambiguates', async () => {
    await childJournal(ROOT, HANDLE, [textRec('a', 0)]);
    await childJournal(ROOT2, HANDLE, [textRec('b', 0)]);
    expect(errorOf(await resolveJournalSessionId(HANDLE))).toBe(
      `Subagent handle "${HANDLE}" is ambiguous: 2 root sessions have a journal for it ` +
        `(${ROOT2}, ${ROOT}). Pass "<rootSessionId>/${HANDLE}" to pick one.`,
    );
    expect(await resolveJournalSessionId(`${ROOT}/${HANDLE}`)).toEqual({ sessionId: ROOT, subagentId: HANDLE });
  });

  it('prefers the caller root when the handle exists under several roots', async () => {
    await childJournal(ROOT, HANDLE, [textRec('a', 0)]);
    await childJournal(ROOT2, HANDLE, [textRec('b', 0)]);
    expect(await resolveJournalSessionId(HANDLE, { sessionId: ROOT2 })).toEqual({ sessionId: ROOT2, subagentId: HANDLE });
  });

  it('handle-shaped input with no journal file is not found', async () => {
    await rootJournal(ROOT);
    expect(errorOf(await resolveJournalSessionId(HANDLE))).toMatch(/^No message journal found for session "issue--5104-/);
    expect(errorOf(await resolveJournalSessionId(`${ROOT}/${HANDLE}`))).toBe(
      `No subagent journal "${HANDLE}" found under session "${ROOT}".`,
    );
  });
});

describe('read_journal — current / self / parent', () => {
  it('"current" and "self" resolve to the top-level caller', async () => {
    await rootJournal(ROOT);
    await rootJournal(ROOT2);
    expect(await resolveJournalSessionId('current', { sessionId: ROOT })).toEqual({ sessionId: ROOT });
    expect((await call({ session: 'self' }, { sessionId: ROOT }))['sessionId']).toBe(ROOT);
  });

  it('"current" inside a subagent resolves to its own child journal', async () => {
    await rootJournal(ROOT);
    await childJournal(ROOT, HANDLE, [textRec('mine', 0)]);
    const ctx = { sessionId: ROOT, rootSessionId: ROOT, subagentId: HANDLE, parentSessionId: ROOT };
    expect(await resolveJournalSessionId('current', ctx)).toEqual({ sessionId: ROOT, subagentId: HANDLE });
    expect(JSON.stringify((await call({ session: 'self' }, ctx))['messages'])).toContain('mine');
  });

  it('"current" without caller identity errors and never falls back to latest or a name prefix', async () => {
    await rootJournal(ROOT);
    await writeSidecar(ROOT, 'current-goal-thing');
    expect(errorOf(await resolveJournalSessionId('current'))).toMatch(/^Cannot resolve "current": this tool call carries no caller session identity/);
    const res = await readJournalHandler({ session: 'current' }, signal);
    expect(res.isError).toBe(true);
  });

  it('"parent" resolves to the root at depth 1 and to the dispatching child deeper', async () => {
    await rootJournal(ROOT);
    await childJournal(ROOT, HANDLE, [textRec('p', 0)]);
    await childJournal(ROOT, SIBLING, [textRec('c', 0)]);
    expect(await resolveJournalSessionId('parent', { sessionId: ROOT, rootSessionId: ROOT, subagentId: HANDLE, parentSessionId: ROOT }))
      .toEqual({ sessionId: ROOT });
    expect(await resolveJournalSessionId('parent', { sessionId: ROOT, rootSessionId: ROOT, subagentId: SIBLING, parentSessionId: HANDLE }))
      .toEqual({ sessionId: ROOT, subagentId: HANDLE });
  });

  it('"parent" errors at top level and without identity (no name-prefix fallback)', async () => {
    await rootJournal(ROOT);
    await writeSidecar(ROOT, 'parent-session-of-something');
    expect(errorOf(await resolveJournalSessionId('parent', { sessionId: ROOT }))).toMatch(/top-level session/);
    expect(errorOf(await resolveJournalSessionId('parent'))).toMatch(/^Cannot resolve "parent"/);
  });
});

describe('read_journal — exact session names only', () => {
  it('an exact name resolves; a name prefix does not', async () => {
    await rootJournal(ROOT);
    await writeSidecar(ROOT, 'current-goal-thing');
    expect(await resolveJournalSessionId('current-goal-thing')).toEqual({ sessionId: ROOT });
    expect(errorOf(await resolveJournalSessionId('current-goal'))).toMatch(/session-name prefixes are not matched/);
  });
});
