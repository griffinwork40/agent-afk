/**
 * Integration tests for read_journal session resolution against the per-file
 * temp AFK_HOME set by the global test setup: witness labels, hex prefixes,
 * and the not-found error texts.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveJournalSessionId } from './journal.resolve.js';
import { readJournalHandler } from './journal.js';
import { assignedSessionIdsFromContent, traceAssignedSessionIds } from '../../trace/assigned-session-ids.js';
import { getSessionJournalPath, getSessionsDir, getTraceDir, getWitnessRoot } from '../../../paths.js';

afterEach(async () => {
  await rm(getSessionsDir(), { recursive: true, force: true }).catch(() => undefined);
  await rm(getWitnessRoot(), { recursive: true, force: true }).catch(() => undefined);
});

async function writeJournal(sessionId: string): Promise<void> {
  const journalPath = getSessionJournalPath(sessionId);
  await mkdir(dirname(journalPath), { recursive: true });
  await writeFile(journalPath, '', 'utf-8');
}

async function writeSessionDirWithoutJournal(sessionId: string): Promise<void> {
  await mkdir(join(getSessionsDir(), sessionId), { recursive: true });
}

function assignedLine(seq: number, sessionId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ts: new Date().toISOString(),
    seq,
    kind: 'session_phase',
    payload: { phase: 'session_id_assigned', sessionId, ...extra },
  });
}

/** Production shape of a child's `subagent_lifecycle.started` in the parent trace. */
function childStartedLine(seq: number, subagentId: string): string {
  return JSON.stringify({ ts: 'x', seq, kind: 'subagent_lifecycle', payload: { transition: 'started', subagentId } });
}

async function writeTrace(label: string, lines: string[]): Promise<string> {
  const dir = getTraceDir(label);
  await mkdir(dir, { recursive: true });
  const tracePath = join(dir, 'trace.jsonl');
  await writeFile(tracePath, lines.join('\n') + '\n', 'utf-8');
  return tracePath;
}

const LABEL = '5c3eec02-38b1-43dc-9396-d01b0c3fe166';
const SDK_OLD = '11111111-aaaa-4bbb-8ccc-000000000001';
const SDK_NEW = '22222222-aaaa-4bbb-8ccc-000000000002';
const otherLine = JSON.stringify({ ts: 'x', seq: 0, kind: 'tool_call', payload: { name: 'bash' } });

function errorOf(res: Awaited<ReturnType<typeof resolveJournalSessionId>>): string {
  if (!('error' in res)) throw new Error(`expected an error, got ${res.sessionId}`);
  return res.error;
}

describe('resolveJournalSessionId — witness label', () => {
  it('resolves a witness trace label to its assigned SDK id', async () => {
    await writeJournal(SDK_OLD);
    await writeTrace(LABEL, [otherLine, assignedLine(1, SDK_OLD)]);
    expect(await resolveJournalSessionId(LABEL)).toEqual({ sessionId: SDK_OLD });
  });

  it('picks the newest assigned id that has a journal (legacy chained resume)', async () => {
    await writeJournal(SDK_OLD);
    await writeJournal(SDK_NEW);
    await writeTrace(LABEL, [assignedLine(1, SDK_OLD), assignedLine(2, SDK_NEW, { priorSessionId: SDK_OLD })]);
    expect(await resolveJournalSessionId(LABEL)).toEqual({ sessionId: SDK_NEW });
  });

  it('skips a newer assigned id without a journal', async () => {
    await writeJournal(SDK_OLD);
    await writeTrace(LABEL, [assignedLine(1, SDK_OLD), assignedLine(2, SDK_NEW, { priorSessionId: SDK_OLD })]);
    expect(await resolveJournalSessionId(LABEL)).toEqual({ sessionId: SDK_OLD });
  });

  it('legacy trace without the event falls through to the not-found error', async () => {
    await writeTrace(LABEL, [otherLine]);
    const err = errorOf(await resolveJournalSessionId(LABEL));
    expect(err).toMatch(/^No message journal found for session "5c3eec02-/);
    expect(err).toMatch(/exact session name, witness trace label, subagent handle, and session id prefix/);
  });

  it('names the assigned ids when none of them has a journal', async () => {
    await writeTrace(LABEL, [assignedLine(1, SDK_OLD)]);
    expect(errorOf(await resolveJournalSessionId(LABEL))).toMatch(
      /witness trace label for session\(s\) 11111111-aaaa-4bbb-8ccc-000000000001, but none/,
    );
  });

  it('rejects an unsafe id carried in the event', async () => {
    await writeTrace(LABEL, [assignedLine(1, '../../etc/passwd')]);
    expect(errorOf(await resolveJournalSessionId(LABEL))).not.toMatch(/passwd/);
    expect(assignedSessionIdsFromContent(assignedLine(1, '../x'))).toEqual([]);
  });

  it('ignores an attributed child assignment (payload.subagentId)', async () => {
    await writeJournal(SDK_OLD);
    await writeJournal(SDK_NEW);
    const lines = [
      assignedLine(1, SDK_OLD, { actor: 'main' }),
      childStartedLine(2, 'skill-ground-state-1797507080008-1'),
      assignedLine(3, SDK_NEW, { actor: 'subagent', subagentId: 'skill-ground-state-1797507080008-1' }),
    ];
    const tracePath = await writeTrace(LABEL, lines);
    expect(await resolveJournalSessionId(LABEL)).toEqual({ sessionId: SDK_OLD });
    expect(await traceAssignedSessionIds(tracePath, { content: lines.join('\n'), truncated: false })).toEqual([SDK_OLD]);
  });

  it('legacy: an unchained child assignment after a fork does not displace the parent', async () => {
    await writeJournal(SDK_OLD);
    await writeJournal(SDK_NEW); // the child's own id may even have a journal
    const lines = [assignedLine(1, SDK_OLD), childStartedLine(2, 'subagent-1-0'), assignedLine(3, SDK_NEW)];
    const tracePath = await writeTrace(LABEL, lines);
    expect(await traceAssignedSessionIds(tracePath, { content: lines.join('\n'), truncated: false })).toEqual([SDK_OLD]);
    expect(await resolveJournalSessionId(LABEL)).toEqual({ sessionId: SDK_OLD });
    const res = await readJournalHandler({ session: LABEL }, new AbortController().signal);
    expect(JSON.parse(res.content as string).sessionId).toBe(SDK_OLD);
  });

  it('legacy: a repeat of the root id after child assignments still counts as the root', async () => {
    const lines = [assignedLine(1, SDK_OLD), assignedLine(2, SDK_NEW), assignedLine(3, SDK_OLD)];
    const tracePath = await writeTrace(LABEL, lines);
    expect(await traceAssignedSessionIds(tracePath, { content: lines.join('\n'), truncated: false })).toEqual([SDK_OLD]);
  });

  it('reads the head of a truncated trace for the initial assignment', async () => {
    const tracePath = await writeTrace(LABEL, [assignedLine(1, SDK_OLD), otherLine]);
    const tail = [assignedLine(5, SDK_NEW, { priorSessionId: SDK_OLD }), assignedLine(6, 'child-fresh-0003')].join('\n');
    const ids = await traceAssignedSessionIds(tracePath, { content: tail, truncated: true });
    expect(ids).toEqual([SDK_NEW, SDK_OLD]);
  });

  it('truncated: head/tail overlap does not let a tail event re-anchor the chain', async () => {
    // The head already holds seq 1-2; the overlapping tail repeats seq 2 and adds an unchained child.
    const head = [assignedLine(1, SDK_OLD), assignedLine(2, SDK_NEW, { priorSessionId: SDK_OLD })];
    const tracePath = await writeTrace(LABEL, head);
    const tail = [head[1]!, assignedLine(3, 'child-fresh-0003')].join('\n');
    expect(await traceAssignedSessionIds(tracePath, { content: tail, truncated: true })).toEqual([SDK_NEW, SDK_OLD]);
  });
});

describe('resolveJournalSessionId — hex prefix', () => {
  const A = '4e416a24-b6e8-4000-8000-000000000001';
  const B = '4e416a99-b6e8-4000-8000-000000000002';

  it('resolves a unique prefix', async () => {
    await writeJournal(A);
    await writeJournal(B);
    expect(await resolveJournalSessionId('4e416a24')).toEqual({ sessionId: A });
  });

  it('errors on an ambiguous prefix and lists candidates', async () => {
    await writeJournal(A);
    await writeJournal(B);
    expect(errorOf(await resolveJournalSessionId('4e416a'))).toBe(
      `Session prefix "4e416a" is ambiguous: it matches 2 sessions with journals (${A}, ${B}). ` +
        'Pass a longer prefix or the full session id.',
    );
  });

  it('does not match a session dir without a journal', async () => {
    await writeSessionDirWithoutJournal(A);
    expect(errorOf(await resolveJournalSessionId('4e416a24'))).toMatch(
      /^No message journal found for session "4e416a24"/,
    );
  });

  it('does not prefix-match non-hex or too-short input', async () => {
    await writeJournal('sess-abcdef-1');
    await writeJournal(A);
    expect(errorOf(await resolveJournalSessionId('sess-ab'))).toMatch(/No message journal found/);
    expect(errorOf(await resolveJournalSessionId('4e416'))).toMatch(/No message journal found/);
  });

  it('exact id still resolves directly', async () => {
    await writeJournal(A);
    expect(await resolveJournalSessionId(A)).toEqual({ sessionId: A });
  });

  it('invalid identifier names everything that was tried', async () => {
    expect(errorOf(await resolveJournalSessionId('../../etc/passwd'))).toBe(
      'Invalid or unresolvable session identifier: "../../etc/passwd". ' +
        'Tried it as a session id, exact session name, witness trace label, subagent handle, and session id ' +
        'prefix (session-name prefixes are not matched).',
    );
  });
});

describe('readJournalHandler — end to end with a witness label', () => {
  it('returns the resolved SDK id', async () => {
    await writeJournal(SDK_OLD);
    await writeTrace(LABEL, [assignedLine(1, SDK_OLD)]);
    const res = await readJournalHandler({ session: LABEL }, new AbortController().signal);
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content as string).sessionId).toBe(SDK_OLD);
  });
});
