/**
 * read_witness / search_witness additively expose `sdkSessionId`, derived from
 * the root session's newest `session_id_assigned` event (never from filtered
 * events, never from an in-process child's assignment in the shared trace).
 * Uses the per-file temp AFK_HOME set by the global test setup.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readSessionTrace, searchAcrossSessions } from './witness.query.js';
import { getTraceDir, getWitnessRoot } from '../../../paths.js';

function line(kind: string, seq: number, payload: Record<string, unknown>): string {
  return JSON.stringify({ ts: new Date().toISOString(), seq, kind, payload });
}

async function writeTrace(label: string, lines: string[]): Promise<void> {
  const dir = getTraceDir(label);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'trace.jsonl'), lines.join('\n') + '\n', 'utf-8');
}

const WITH = 'label-with-event';
const WITHOUT = 'label-legacy';
const WITH_CHILD = 'label-with-unchained-child';
const SDK_OLD = 'sdk-old-0001';
const SDK_NEW = 'sdk-new-0002';

beforeEach(async () => {
  await writeTrace(WITH, [
    line('session_phase', 1, { phase: 'session_id_assigned', sessionId: SDK_OLD }),
    line('tool_call', 2, { name: 'bash', phase: 'completed', marker: 'needle' }),
    line('session_phase', 3, { phase: 'session_id_assigned', sessionId: SDK_NEW, priorSessionId: SDK_OLD }),
  ]);
  await writeTrace(WITH_CHILD, [
    line('session_phase', 1, { phase: 'session_id_assigned', sessionId: SDK_OLD }),
    line('subagent_lifecycle', 2, { transition: 'started', subagentId: 'skill-x-1797507080008-1' }),
    line('session_phase', 3, { phase: 'session_id_assigned', sessionId: 'openai-pending-1797507080098-dyjvaf' }),
  ]);
  await writeTrace(WITHOUT, [line('tool_call', 1, { name: 'bash', phase: 'completed', marker: 'needle' })]);
});

afterEach(async () => {
  await rm(getWitnessRoot(), { recursive: true, force: true }).catch(() => undefined);
});

describe('readSessionTrace sdkSessionId', () => {
  it('includes the newest assigned id, even when filtering excludes the event', async () => {
    const res = await readSessionTrace({ session: WITH, toolName: 'bash' });
    expect(res.sessionId).toBe(WITH);
    expect(res.sdkSessionId).toBe(SDK_NEW);
    expect(res.events).toHaveLength(1);
  });

  it('reports the parent id, not an unchained child assignment in the shared trace', async () => {
    const res = await readSessionTrace({ session: WITH_CHILD });
    expect(res.sdkSessionId).toBe(SDK_OLD);
  });

  it('omits the field for a legacy trace', async () => {
    const res = await readSessionTrace({ session: WITHOUT });
    expect(res.sessionId).toBe(WITHOUT);
    expect('sdkSessionId' in res).toBe(false);
  });
});

describe('searchAcrossSessions sdkSessionId', () => {
  it('sets it per match from the whole trace, omitting it when unknown', async () => {
    const res = await searchAcrossSessions({ query: 'needle', kinds: ['tool_call'] });
    const withMatch = res.matches.find((m) => m.sessionId === WITH);
    const withoutMatch = res.matches.find((m) => m.sessionId === WITHOUT);
    expect(withMatch?.sdkSessionId).toBe(SDK_NEW);
    expect(withoutMatch).toBeDefined();
    expect('sdkSessionId' in (withoutMatch ?? {})).toBe(false);
  });
});
