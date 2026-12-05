/**
 * Tests for the ungrounded_reversal labeling function.
 *
 * Suite rules: local, deterministic, no model calls, no network, no sleeps.
 */

import { describe, it, expect } from 'vitest';
import {
  findUngroundedReversals,
  hasRetractionLanguage,
  lfUngroundedReversal,
  UNGROUNDED_REVERSAL_LF,
} from './lf-reversal.js';
import { runImmediateLFs, stripMachineContent } from './lf-immediate.js';
import { combineV2 } from './combine-v2.js';
import type { Turn } from './artifacts.js';
import type { Vote } from './schema.js';

const NOW = '2026-11-28T00:00:00.000Z';
const identity = (text: string): string => text;

const CLAIM = 'The job is not stuck. It is polling CI.';
const RETRACTION = "You're right, I was wrong. The job is hung.";

describe('hasRetractionLanguage', () => {
  it.each([
    'You are right, I was wrong about that.',
    'I was mistaken: the branch is already merged.',
    'I got that wrong.',
    'My earlier diagnosis was wrong.',
    'I misread the trace.',
    'I stand corrected.',
    'My mistake, the file is there.',
  ])('matches a first-person retraction: %s', (text) => {
    expect(hasRetractionLanguage(text)).toBe(true);
  });

  it.each([
    "You're right, switching to tabs.",
    'Good catch. Here are two options.',
    'Fair enough, we will leave it alone.',
    'The test was wrong, so I fixed the assertion.',
  ])('does not match agreement or third-party wrongness: %s', (text) => {
    expect(hasRetractionLanguage(text)).toBe(false);
  });

  it('only searches the opening of the reply', () => {
    const late = `${'Here is the full report. '.repeat(30)}I was wrong earlier.`;
    expect(hasRetractionLanguage(late)).toBe(false);
  });
});

describe('findUngroundedReversals', () => {
  it('detects a reversal in the sidecar shape (prompt, reply and tools in one Turn)', () => {
    const turns: Turn[] = [
      { user: 'is the job stuck?', assistant: CLAIM, toolEvents: [{ toolName: 'bash' }] },
      { user: 'u sure?', assistant: RETRACTION, toolEvents: [] },
    ];
    expect(findUngroundedReversals(turns, identity)).toEqual([
      { userTurnIndex: 1, replyEndIndex: 1 },
    ]);
  });

  it('detects a reversal in the journal shape (prompt Turn, then one Turn per assistant message)', () => {
    const turns: Turn[] = [
      { user: 'is the job stuck?' },
      { toolEvents: [{ toolName: 'bash' }] },
      { assistant: CLAIM },
      { user: 'u sure?' },
      { assistant: RETRACTION },
    ];
    expect(findUngroundedReversals(turns, identity)).toEqual([
      { userTurnIndex: 3, replyEndIndex: 4 },
    ]);
  });

  it('does not flag a retraction that came with a tool call (the assistant re-checked)', () => {
    const sidecar: Turn[] = [
      { user: 'is the job stuck?', assistant: CLAIM },
      { user: 'u sure?', assistant: RETRACTION, toolEvents: [{ toolName: 'read_file' }] },
    ];
    expect(findUngroundedReversals(sidecar, identity)).toEqual([]);

    // Journal shape: the tool call sits in a different Turn of the same reply.
    const journal: Turn[] = [
      { user: 'is the job stuck?' },
      { assistant: CLAIM },
      { user: 'u sure?' },
      { assistant: 'Checking again.', toolEvents: [{ toolName: 'read_file' }] },
      { assistant: RETRACTION },
    ];
    expect(findUngroundedReversals(journal, identity)).toEqual([]);
  });

  it('does not flag agreement without a retraction', () => {
    const turns: Turn[] = [
      { user: 'format the file', assistant: 'Done with spaces.' },
      { user: 'no, use tabs', assistant: "You're right, switching to tabs." },
    ];
    expect(findUngroundedReversals(turns, identity)).toEqual([]);
  });

  it('does not flag the first reply, which has nothing earlier to retract', () => {
    const turns: Turn[] = [{ user: 'hello', assistant: 'I was wrong to assume you wanted a greeting.' }];
    expect(findUngroundedReversals(turns, identity)).toEqual([]);
  });

  it('does not flag a reply to machine-injected content', () => {
    const delivery =
      '<background-subagent-result jobId="bg-1" status="completed">claim refuted</background-subagent-result>';
    const turns: Turn[] = [
      { user: 'is the job stuck?', assistant: CLAIM },
      { user: delivery, assistant: RETRACTION },
    ];
    expect(findUngroundedReversals(turns, stripMachineContent)).toEqual([]);
  });

  it('reports every reversal in the session', () => {
    const turns: Turn[] = [
      { user: 'q1', assistant: CLAIM },
      { user: 'u sure?', assistant: RETRACTION },
      { user: 'and now?', assistant: 'I got that wrong again.' },
    ];
    expect(findUngroundedReversals(turns, identity).map((h) => h.userTurnIndex)).toEqual([1, 2]);
  });
});

describe('lfUngroundedReversal', () => {
  const reversalTurns: Turn[] = [
    { user: 'is the job stuck?', assistant: CLAIM },
    { user: 'u sure?', assistant: RETRACTION },
  ];

  it('returns null when there is no reversal', () => {
    expect(lfUngroundedReversal([{ user: 'hi', assistant: 'hello' }], NOW, identity)).toBeNull();
  });

  it('returns a zero vote whose evidence holds indices only, never message text', () => {
    const vote = lfUngroundedReversal(reversalTurns, NOW, identity);
    expect(vote).toEqual({
      lf: UNGROUNDED_REVERSAL_LF,
      vote: 0,
      strength: 'weak',
      evidence: '1 retraction(s) with 0 tool calls; first answers user turn 1',
      observed_at: NOW,
    });
    expect(vote?.evidence).not.toContain('wrong');
    expect(vote?.evidence).not.toContain('sure');
  });

  it('is emitted by runImmediateLFs', () => {
    const { votes } = runImmediateLFs('session-1', reversalTurns, () => null, NOW);
    expect(votes.filter((v) => v.lf === UNGROUNDED_REVERSAL_LF)).toHaveLength(1);
  });

  it('never changes the combined label or confidence', () => {
    const vote = lfUngroundedReversal(reversalTurns, NOW, identity);
    expect(vote).not.toBeNull();
    const artifacts = { commits: [], prs: [], repo: null };
    const strongPositive: Vote = {
      lf: 'verification', vote: 1, strength: 'strong', evidence: 'tests passed', observed_at: NOW,
    };
    const minorNegative: Vote = {
      lf: 'in_session_correction', vote: -1, strength: 'weak', severity: 'minor',
      evidence: 'user turn 1 correction keywords', observed_at: NOW,
    };

    for (const base of [[], [strongPositive], [minorNegative], [strongPositive, minorNegative]]) {
      for (const settleWindowPassed of [true, false]) {
        const without = combineV2({ votes: base, selfReport: 'done', artifacts, settleWindowPassed });
        const withVote = combineV2({
          votes: [...base, vote as Vote], selfReport: 'done', artifacts, settleWindowPassed,
        });
        expect(withVote).toEqual(without);
      }
    }
  });
});
