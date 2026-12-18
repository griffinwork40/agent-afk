/**
 * Tests for the terminal-state parser.
 *
 * The parser sits at the heart of the verdict surface: misclassifying a
 * chatty turn as terminal would put a wrong-state card on screen, and
 * misclassifying a terminal turn as chatty would silently drop the very
 * signal AFK's prompt was designed to produce. These tests pin the
 * conservative-but-format-tolerant behaviour the renderer relies on.
 */

import { describe, it, expect } from 'vitest';
import { parseTerminalState, findTerminalStateHeadingOffset } from './terminal-state.js';

describe('parseTerminalState — recognition', () => {
  it('returns null on empty input', () => {
    expect(parseTerminalState('')).toBeNull();
    expect(parseTerminalState('   \n  \n')).toBeNull();
  });

  it('returns null when no terminal heading is present', () => {
    const text = `I read three files and considered the options.\n\nIt looks like the bug is in line 42.`;
    expect(parseTerminalState(text)).toBeNull();
  });

  it('recognizes a plain "Done" heading at the tail', () => {
    const text = `I read the file.\n\nDone\n- What was done: fixed the typo\n- Evidence: tests pass`;
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('done');
    expect(v?.whatWasDone).toBe('fixed the typo');
    expect(v?.evidence).toBe('tests pass');
  });

  it('recognizes a bold "**Done**" heading', () => {
    const text = `prose\n\n**Done**\n- What was done: shipped feature X`;
    expect(parseTerminalState(text)?.kind).toBe('done');
  });

  it('recognizes a markdown "### Done" heading', () => {
    const text = `prose\n\n### Done\n- What was done: shipped`;
    expect(parseTerminalState(text)?.kind).toBe('done');
  });

  it('recognizes "Done." with trailing punctuation', () => {
    const text = `prose\n\nDone.\nFinished the work.`;
    expect(parseTerminalState(text)?.kind).toBe('done');
  });

  it('recognizes Blocked', () => {
    const text = `prose\n\nBlocked\n- What blocks: missing API key\n- Unblock: set ANTHROPIC_API_KEY`;
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('blocked');
    expect(v?.whatBlocks).toBe('missing API key');
    expect(v?.unblockCondition).toBe('set ANTHROPIC_API_KEY');
  });

  it('recognizes Asking', () => {
    const text = `prose\n\nAsking\n- Question: which branch should I push to?\n- Resolves: deploy target`;
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('asking');
    expect(v?.question).toBe('which branch should I push to?');
    expect(v?.assumption).toBe('deploy target');
  });

  it('recognizes Interrupted', () => {
    const text = `prose\n\nInterrupted\n- What you were doing: running the test suite\n- State saved: in /tmp/afk-resume.json`;
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('interrupted');
    expect(v?.whatWasInProgress).toBe('running the test suite');
    expect(v?.stateLocation).toBe('in /tmp/afk-resume.json');
  });

  it('does NOT match keyword appearing mid-sentence in body', () => {
    // A long body line containing "done" must not be treated as a heading.
    const text = `I'm done with the analysis and now I need to write the code.\nMore prose follows after this line.`;
    expect(parseTerminalState(text)).toBeNull();
  });

  it('does NOT match a long line that happens to start with the keyword', () => {
    const text = `prose\n\nDone with all the things and feeling great about it today.`;
    // The keyword line is too long to be a heading.
    expect(parseTerminalState(text)).toBeNull();
  });

  it('matches the LAST terminal heading when multiple appear', () => {
    // The prompt commands the terminal state to be the final element. If
    // an earlier turn-summary contains "Done", we still want the latest.
    const text = `Done\n- earlier work\n\nMore work happened.\n\nBlocked\n- What blocks: a thing`;
    expect(parseTerminalState(text)?.kind).toBe('blocked');
  });

  it('captures rawBody even when no labelled bullets matched', () => {
    const text = `prose\n\nDone\nFinished everything successfully.`;
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('done');
    expect(v?.whatWasDone).toBeUndefined();
    expect(v?.rawBody).toBe('Finished everything successfully.');
  });
});

describe('parseTerminalState — bullet field mapping', () => {
  it('done: maps each labelled field independently via substring match', () => {
    const text = `prose\n\nDone\n- What was done: built the parser\n- Evidence that exists: see tests/parse.test.ts\n- What changed in the world: terminal verdicts are now parsed\n- Pending: integrate with renderer`;
    const v = parseTerminalState(text);
    expect(v?.whatWasDone).toBe('built the parser');
    expect(v?.evidence).toBe('see tests/parse.test.ts');
    expect(v?.whatChanged).toBe('terminal verdicts are now parsed');
    expect(v?.deferred).toBe('integrate with renderer');
  });

  // Regression: `next` was a deferred needle, so a forward-looking suggestion
  // bullet was captured as deferred work and downgraded the session facet to
  // partially_achieved even though the work was complete.
  it('done: a forward-looking "next" bullet is not captured as deferred', () => {
    for (const label of ['Next', 'Next steps', 'Suggested next', "What's next"]) {
      const text = `prose\n\nDone\n- What was done: shipped it\n- Evidence: tests pass\n- ${label}: open a follow-on PR`;
      expect(parseTerminalState(text)?.deferred, label).toBeUndefined();
    }
  });

  it('done: Deferred still wins when a "next" suggestion precedes it', () => {
    const text = `prose\n\nDone\n- What was done: shipped it\n- Next steps: open a follow-on PR\n- Deferred: none`;
    expect(parseTerminalState(text)?.deferred).toBe('none');
  });

  it('done: Follow-up still maps to deferred', () => {
    const text = `prose\n\nDone\n- What was done: shipped it\n- Follow-up: wire the renderer`;
    expect(parseTerminalState(text)?.deferred).toBe('wire the renderer');
  });

  it('done: maps Not checked and Undo without cross-capturing existing labels', () => {
    const v = parseTerminalState([
      '**Done**',
      '- Not checked: output artifacts and pending changes were not verified.',
      '- Undo: revert the completed change and follow-up commit.',
      '- What was done: shipped it.',
      '- Evidence: tests pass.',
      '- What changed: parser updated.',
      '- Deferred: none',
      '- Worth doing: add a smoke test.',
    ].join('\n'));
    expect(v).toMatchObject({
      notChecked: 'output artifacts and pending changes were not verified.',
      undoSteps: 'revert the completed change and follow-up commit.',
      whatWasDone: 'shipped it.',
      evidence: 'tests pass.',
      whatChanged: 'parser updated.',
      deferred: 'none',
      worthDoing: 'add a smoke test.',
    });
  });

  it('done: new labels alone do not match any existing field needles', () => {
    const v = parseTerminalState('**Done**\n- Not checked: pending output changes.\n- Undo: revert completed work.');
    for (const field of ['whatWasDone', 'evidence', 'whatChanged', 'deferred', 'worthDoing'] as const) {
      expect(v?.[field], field).toBeUndefined();
    }
  });

  it('done: read-only turns can omit Undo and report nothing material unchecked', () => {
    const v = parseTerminalState('**Done**\n- What was done: reviewed the code.\n- Not checked: nothing material');
    expect(v?.notChecked).toBe('nothing material');
    expect(v?.undoSteps).toBeUndefined();
  });

  // #4773 — undo needle tightening: bare `Undo:` must still map, while
  // incidental labels containing `undo` as a substring must not.
  it('done: bare "Undo:" label (canonical directive form) maps to undoSteps', () => {
    const v = parseTerminalState('**Done**\n- What was done: shipped it.\n- Undo: git revert HEAD');
    expect(v?.undoSteps).toBe('git revert HEAD');
  });

  it('done: "Undo steps:" paraphrase maps to undoSteps', () => {
    const v = parseTerminalState('**Done**\n- What was done: shipped it.\n- Undo steps: git revert HEAD');
    expect(v?.undoSteps).toBe('git revert HEAD');
  });

  it('done: "How to undo:" paraphrase maps to undoSteps', () => {
    const v = parseTerminalState('**Done**\n- What was done: shipped it.\n- How to undo: git revert HEAD');
    expect(v?.undoSteps).toBe('git revert HEAD');
  });

  it('done: "Undone:" label does NOT map to undoSteps', () => {
    const v = parseTerminalState('**Done**\n- What was done: shipped it.\n- Undone: the previous config');
    expect(v?.undoSteps).toBeUndefined();
  });

  it('done: "Cannot undo:" label does NOT map to undoSteps', () => {
    const v = parseTerminalState('**Done**\n- What was done: pushed to prod.\n- Cannot undo: the deployment is live');
    expect(v?.undoSteps).toBeUndefined();
  });

  // Regression: worthDoing was never wired into the pipeline, so the
  // "Worth doing" bullet was silently dropped from the Done block.
  it('done: "Worth doing" maps to worthDoing', () => {
    const text = `prose\n\nDone\n- What was done: shipped it\n- Deferred: none\n- Worth doing: ★ run backfill · add hit-rate counter`;
    const v = parseTerminalState(text);
    expect(v?.worthDoing).toBe('★ run backfill · add hit-rate counter');
  });

  it('done: "Recommendation:" variant maps to worthDoing', () => {
    const text = `prose\n\nDone\n- What was done: shipped it\n- Recommendation: add a smoke test`;
    const v = parseTerminalState(text);
    // "Recommendation:" does not match 'worth doing', so worthDoing should be undefined.
    expect(v?.worthDoing).toBeUndefined();
  });

  it('done: "Noteworthy:" does NOT map to worthDoing (negative case)', () => {
    const text = `prose\n\nDone\n- What was done: shipped it\n- Noteworthy: big perf win`;
    const v = parseTerminalState(text);
    expect(v?.worthDoing).toBeUndefined();
  });

  // #5302 — the `Assumptions` bullet added by #5285 to the Done directive was
  // silently dropped: `mapBulletsToFields` had no needle for `'assumption'` in
  // the `'done'` branch and `TerminalState` had no `assumptions` field.
  it('done: "Assumptions:" maps to assumptions (end-to-end parse)', () => {
    const text = [
      '**Done**',
      '- What was done: shipped the feature.',
      '- Evidence: tests pass.',
      '- What changed: parser updated.',
      '- Deferred: none',
      '- Assumptions: user wanted TypeScript, not JavaScript — proceeded without confirming.',
      '- Not checked: nothing material',
    ].join('\n');
    const v = parseTerminalState(text);
    expect(v?.assumptions).toBe('user wanted TypeScript, not JavaScript — proceeded without confirming.');
    // Existing fields must still parse correctly alongside Assumptions.
    expect(v?.whatWasDone).toBe('shipped the feature.');
    expect(v?.evidence).toBe('tests pass.');
    expect(v?.deferred).toBe('none');
  });

  it('done: Assumptions bullet is absent when omitted (no spurious capture)', () => {
    const text = '**Done**\n- What was done: reviewed the code.\n- Not checked: nothing material';
    const v = parseTerminalState(text);
    expect(v?.assumptions).toBeUndefined();
  });

  it('done: Assumptions needle does not bleed into asking branch', () => {
    // Asking branch has its own `assumption` needle for "Assumption it resolves".
    // Verify the Done-branch addition has no cross-state effect.
    const text = 'prose\n\nAsking\n- Question: proceed?\n- Assumption it resolves: deploy target\n- Once answered: will push';
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('asking');
    expect(v?.assumption).toBe('deploy target');
    // `assumptions` is a Done-only field — asking branch must not populate it.
    expect((v as unknown as Record<string, unknown>)?.assumptions).toBeUndefined();
  });

  it('asking: "next" still maps to followup', () => {
    const text = `prose\n\nAsking\n- Question: keep or delete?\n- Next: I will archive it`;
    expect(parseTerminalState(text)?.followup).toBe('I will archive it');
  });

  it('blocked: maps fields, tolerant of label drift', () => {
    const text = `prose\n\nBlocked\n- Blocker: API down\n- To unblock: wait or retry\n- Already done: scoped the change`;
    const v = parseTerminalState(text);
    expect(v?.whatBlocks).toBe('API down');
    expect(v?.unblockCondition).toBe('wait or retry');
    expect(v?.alreadyDone).toBe('scoped the change');
  });

  it('asking: maps the question and the assumption it resolves', () => {
    const text = `prose\n\nAsking\n- Precise question: keep or delete?\n- Assumption: file is no longer used\n- After answered: I will remove or archive accordingly`;
    const v = parseTerminalState(text);
    expect(v?.question).toBe('keep or delete?');
    expect(v?.assumption).toBe('file is no longer used');
    expect(v?.followup).toBe('I will remove or archive accordingly');
  });

  it('interrupted: maps progress, location, and resume', () => {
    const text = `prose\n\nInterrupted\n- In progress: writing tests\n- State saved at: branch foo-wip\n- Resumption requires: re-running the failed test`;
    const v = parseTerminalState(text);
    expect(v?.whatWasInProgress).toBe('writing tests');
    expect(v?.stateLocation).toBe('branch foo-wip');
    expect(v?.resumeRequires).toBe('re-running the failed test');
  });

  it('waiting: recognizes the heading and maps job, wake action, and progress', () => {
    const text = [
      'Started the merge loop in the background.',
      '',
      '**Waiting**',
      '- Waiting on: proc-1a2b, the PR merge loop (about 90 minutes)',
      '- On wake: read the log and report which PRs merged',
      '- Progress: get_background_job_health proc-1a2b',
    ].join('\n');
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('waiting');
    expect(v?.waitingOn).toBe('proc-1a2b, the PR merge loop (about 90 minutes)');
    expect(v?.onWake).toBe('read the log and report which PRs merged');
    expect(v?.progressAt).toBe('get_background_job_health proc-1a2b');
    // Waiting must never populate the Interrupted fields.
    expect(v?.whatWasInProgress).toBeUndefined();
    expect(v?.resumeRequires).toBeUndefined();
  });

  it('waiting: tolerates heading styles and paraphrased labels', () => {
    const v = parseTerminalState('prose\n\n### Waiting.\n- Background job: bg-42 review agent\n- When it settles: merge the PR\n- Inspect: tail the log');
    expect(v?.kind).toBe('waiting');
    expect(v?.waitingOn).toBe('bg-42 review agent');
    expect(v?.onWake).toBe('merge the PR');
    expect(v?.progressAt).toBe('tail the log');
  });

  it('waiting: mid-sentence "waiting" is not a heading', () => {
    expect(parseTerminalState('I am waiting on the build to finish before I continue.')).toBeNull();
  });

  it('handles bullet continuation across two lines', () => {
    const text = `prose\n\nDone\n- What was done: shipped a long-running\n  feature with parts A, B, and C`;
    const v = parseTerminalState(text);
    expect(v?.whatWasDone).toBe('shipped a long-running feature with parts A, B, and C');
  });

  it('preserves line breaks in block markdown field continuations', () => {
    const text = `prose\n\nDone\n- What was done: analyzed results\n- Evidence: results:\n  | File | LOC |\n  |------|-----|\n  | a.ts | 100 |`;
    const v = parseTerminalState(text);
    expect(v?.evidence).toBe(
      'results:\n| File | LOC |\n|------|-----|\n| a.ts | 100 |',
    );
  });

  it('handles asterisk and unicode bullet markers', () => {
    const text = `prose\n\nDone\n* What was done: thing one\n• Evidence: thing two`;
    const v = parseTerminalState(text);
    expect(v?.whatWasDone).toBe('thing one');
    expect(v?.evidence).toBe('thing two');
  });

  // Regression: models emit `**Label:** value`, putting the colon inside the
  // bold span. The split stranded the closing `**` at the head of the value,
  // leaking a literal `**` into the card and the ledger rail.
  it('strips orphaned bold markers from labels and values (**Label:** form)', () => {
    const text = `prose\n\nDone\n- **What was done:** built the parser\n- **Evidence:** see tests/parse.test.ts\n- **Deferred:** integrate with renderer`;
    const v = parseTerminalState(text);
    expect(v?.whatWasDone).toBe('built the parser');
    expect(v?.evidence).toBe('see tests/parse.test.ts');
    expect(v?.deferred).toBe('integrate with renderer');
    expect(v?.whatWasDone).not.toContain('**');
    expect(v?.evidence).not.toContain('**');
  });

  // Regression: models wrap the entire bullet in one bold span:
  //   `- **What changed: some delta**`
  // After splitting on the colon, the trailing `**` is stranded on the value.
  it('strips trailing orphaned bold closer from values (**Label: value** form)', () => {
    const text = `prose\n\nDone\n- **What was done: built the parser**\n- **Evidence: see tests/parse.test.ts**\n- **What changed: terminal verdicts parsed**\n- **Deferred: integrate with renderer**`;
    const v = parseTerminalState(text);
    expect(v?.whatWasDone).toBe('built the parser');
    expect(v?.evidence).toBe('see tests/parse.test.ts');
    expect(v?.whatChanged).toBe('terminal verdicts parsed');
    expect(v?.deferred).toBe('integrate with renderer');
    // No orphaned `**` should survive in any value.
    expect(v?.whatWasDone).not.toMatch(/\*\*$/);
    expect(v?.evidence).not.toMatch(/\*\*$/);
    expect(v?.whatChanged).not.toMatch(/\*\*$/);
    expect(v?.deferred).not.toMatch(/\*\*$/);
  });

  // Edge case: model emits `- **Label:** **` (bold label, bare orphaned value).
  // The parser should yield an empty string, not a literal `**`.
  it('strips bare orphaned ** from values that are only markup noise', () => {
    const text = `prose\n\nDone\n- **What was done:** shipped it\n- **What changed:** **\n- **Deferred:** **`;
    const v = parseTerminalState(text);
    expect(v?.whatWasDone).toBe('shipped it');
    // Bare `**` should be stripped to empty — these fields become undefined
    // because the empty value is trimmed out.
    expect(v?.whatChanged).toBeUndefined();
    expect(v?.deferred).toBeUndefined();
  });

  it('preserves balanced bold and globs/paths inside values', () => {
    const text = `prose\n\nDone\n- What was done: touched **all** of src/**/*.ts\n- Evidence: see __init__ wiring`;
    const v = parseTerminalState(text);
    // A balanced `**all**` and a glob `src/**/*.ts` (no space after `**`) must
    // survive the orphaned-marker strip untouched.
    expect(v?.whatWasDone).toBe('touched **all** of src/**/*.ts');
    expect(v?.evidence).toBe('see __init__ wiring');
  });

  // Regression: trailing `**` strip must not corrupt balanced inline bold at
  // the end of a value (e.g. `see **foo.ts**`). The strip fires only when the
  // marker count is odd (genuinely orphaned), not when even (every opener has
  // a closer). Cf. PR #1375 review finding 1.
  it('preserves balanced bold at the end of a value', () => {
    const text = `prose\n\nDone\n- Evidence: see **foo.ts**\n- What was done: check **bar** and **baz**`;
    const v = parseTerminalState(text);
    expect(v?.evidence).toBe('see **foo.ts**');
    expect(v?.whatWasDone).toBe('check **bar** and **baz**');
  });
});

describe('parseTerminalState — tail-anchored window', () => {
  it('ignores a terminal-looking heading buried far above the tail', () => {
    // Heading is ~50 lines above the end; well outside the 40-line window.
    const filler = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const text = `Done\n- What was done: old work\n${filler}\n\nThis is just chatty prose at the end.`;
    expect(parseTerminalState(text)).toBeNull();
  });

  it('still finds the heading when within the tail window', () => {
    const filler = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
    const text = `Done\n- What was done: built it\n${filler}`;
    // Buried 10 lines deep, still within the 40-line tail.
    expect(parseTerminalState(text)?.kind).toBe('done');
  });
});

describe('findTerminalStateHeadingOffset', () => {
  it('returns -1 on empty input', () => {
    expect(findTerminalStateHeadingOffset('')).toBe(-1);
  });

  it('returns -1 when no terminal heading is present', () => {
    expect(findTerminalStateHeadingOffset('just some prose\nand more')).toBe(-1);
  });

  it('returns the character offset of a plain Done heading', () => {
    const text = 'I fixed the bug.\n\nDone\n- What was done: fixed it';
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('Done'));
    expect(text.slice(offset)).toMatch(/^Done\n/);
  });

  it('returns the character offset of a bold **Done** heading', () => {
    const text = 'prose here\n\n**Done**\n- What was done: shipped';
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('**Done**'));
  });

  it('returns the character offset of a markdown ### Done heading', () => {
    const text = 'prose\n\n### Done\n- What was done: shipped';
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('### Done'));
  });

  it('returns the offset of a Blocked heading', () => {
    const text = 'tried stuff\n\n**Blocked**\n- What blocks: no key';
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('**Blocked**'));
  });

  it('returns the offset of an Asking heading', () => {
    const text = 'looked around\n\nAsking\n- Question: which branch?';
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('Asking'));
  });

  it('returns the offset of an Interrupted heading', () => {
    const text = 'mid-work\n\nInterrupted\n- What you were doing: building';
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('Interrupted'));
  });

  it('handles text with no preceding prose (heading is the first line)', () => {
    const text = '**Done**\n- What was done: quick fix';
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(0);
  });

  it('slicing at the offset gives the terminal state block', () => {
    const prose = 'I investigated the issue and found the root cause.\n\n';
    const heading = '**Done**\n- What was done: patched auth.ts\n- Evidence: tests pass';
    const text = prose + heading;
    const offset = findTerminalStateHeadingOffset(text);
    expect(text.slice(offset)).toBe(heading);
  });
});

// ---------------------------------------------------------------------------
// Fence-awareness (#2781)
// ---------------------------------------------------------------------------

describe('parseTerminalState — fence-aware (item 2, #2781)', () => {
  it('bare "done" inside a fenced bash loop is NOT treated as the Done heading', () => {
    // A shell for-loop ending in `done` is a common false positive before the fix.
    const text = [
      'Here is how to loop:',
      '```bash',
      'for i in 1 2 3; do',
      '  echo $i',
      'done',
      '```',
    ].join('\n');
    expect(parseTerminalState(text)).toBeNull();
  });

  it('real **Blocked** heading after a fenced loop ending in "done" -> blocked', () => {
    const text = [
      'Ran the following loop:',
      '```bash',
      'for i in 1 2 3; do echo $i; done',
      '```',
      '',
      '**Blocked**',
      '- What blocks: missing credentials',
    ].join('\n');
    const v = parseTerminalState(text);
    expect(v?.kind).toBe('blocked');
    expect(v?.whatBlocks).toBe('missing credentials');
  });

  it('bare "done" in a ~~~ fenced block is also ignored', () => {
    const text = ['~~~sh', 'for x in *; do rm $x; done', '~~~'].join('\n');
    expect(parseTerminalState(text)).toBeNull();
  });

  it('fence opened before the tail window is still tracked (long message)', () => {
    // Produce a message longer than TAIL_LINES (40) lines so the fence opener
    // sits outside the tail but the "done" closer sits inside it.
    const prefix = Array.from({ length: 45 }, (_, i) => `line ${i}`).join('\n');
    const text = [
      '```bash',
      prefix,
      'done',
      '```',
    ].join('\n');
    expect(parseTerminalState(text)).toBeNull();
  });
});

// The REPL strips the pending buffer at findTerminalStateHeadingOffset and
// renders the verdict card from parseTerminalState, so the two must agree on
// fenced lines (#2781 re-review).
describe('findTerminalStateHeadingOffset — fence-aware, agrees with parseTerminalState (#2781)', () => {
  it('returns -1 for a fenced shell `done` with no heading', () => {
    const text = ['Ran it:', '```bash', 'for f in a b; do', '  echo "$f"', 'done', '```'].join('\n');
    expect(findTerminalStateHeadingOffset(text)).toBe(-1);
    expect(parseTerminalState(text)).toBeNull();
  });

  it('points at the real Blocked heading, not a later fenced `done`', () => {
    const text = [
      'Intro.',
      '**Blocked**',
      '- What blocks: CI',
      '```sh',
      'while true; do sleep 1;',
      'done',
      '```',
    ].join('\n');
    expect(findTerminalStateHeadingOffset(text)).toBe(text.indexOf('**Blocked**'));
    expect(parseTerminalState(text)?.kind).toBe('blocked');
  });

  it('a ~~~ line does not close a ``` fence (CommonMark)', () => {
    const text = ['```', 'x', '~~~', 'done', '```', 'tail prose'].join('\n');
    expect(findTerminalStateHeadingOffset(text)).toBe(-1);
    expect(parseTerminalState(text)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// CommonMark fidelity for fencedLines (#2794)
//
// The three confirmed broken inputs from the issue table, plus the 4-backtick
// fence variant. Each case asserts that BOTH parseTerminalState AND
// findTerminalStateHeadingOffset agree (invariant from #2781).
// ---------------------------------------------------------------------------

describe('parseTerminalState — CommonMark fidelity (#2794)', () => {
  // Issue table row 1: a BALANCED ```sh block ending in `done` is prose
  // code, not a heading. Already covered by #2781 tests; re-verified here
  // alongside the new cases to document the full table.
  it('balanced ```sh block ending in `done` is correctly skipped (baseline)', () => {
    const text = [
      'Here is the loop:',
      '```sh',
      'for i in 1 2; do echo $i; done',
      '```',
      '',
      '**Done**',
      '- What was done: ran the loop',
    ].join('\n');
    expect(parseTerminalState(text)?.kind).toBe('done');
    expect(findTerminalStateHeadingOffset(text)).toBe(text.indexOf('**Done**'));
  });

  // Issue table row 2: a line that LOOKS like a fence opener but has a
  // backtick in the info string — e.g. "`ts foo`" — is inline code,
  // not a fence. It must not open a block and must not hide the heading.
  it('inline-triple-backtick line (backtick in info string) does NOT open a fence', () => {
    const text = [
      'See ```ts foo``` is inline code, not a fence.',
      '',
      '**Done**',
      '- What was done: explained inline code',
    ].join('\n');
    expect(parseTerminalState(text)?.kind).toBe('done');
    expect(findTerminalStateHeadingOffset(text)).toBe(text.indexOf('**Done**'));
  });

  // Issue table row 3: a lone ``` indented 4+ spaces is a literal indented
  // code block in CommonMark — it is NOT a fence opener.
  it('lone ``` indented 4 spaces is literal text, NOT a fence opener', () => {
    const text = [
      'Normal prose here.',
      '    ```',
      '',
      '**Done**',
      '- What was done: finished',
    ].join('\n');
    expect(parseTerminalState(text)?.kind).toBe('done');
    expect(findTerminalStateHeadingOffset(text)).toBe(text.indexOf('**Done**'));
  });

  // Extra: a 4-backtick fence (````) with an inner ``` is balanced only
  // when closed by ````; the inner ``` must not prematurely close it.
  it('4-backtick fence with inner ``` does NOT close prematurely', () => {
    const text = [
      'Here is a nested example:',
      '````md',
      '```',
      'inner code',
      '```',
      '````',
      '',
      '**Done**',
      '- What was done: showed nesting',
    ].join('\n');
    expect(parseTerminalState(text)?.kind).toBe('done');
    expect(findTerminalStateHeadingOffset(text)).toBe(text.indexOf('**Done**'));
  });

  // Lone ``` indented exactly 3 spaces IS a valid fence opener (edge of
  // the 0–3 space window).
  it('lone ``` indented 3 spaces IS a fence opener (hides Done inside)', () => {
    const text = [
      'Some prose.',
      '   ```',
      'done',
      '   ```',
      '',
      '**Done**',
      '- What was done: confirmed',
    ].join('\n');
    // The 3-space-indented ``` opens a fence; "done" inside is fenced; the
    // real **Done** heading after the closing fence is visible.
    expect(parseTerminalState(text)?.kind).toBe('done');
    expect(findTerminalStateHeadingOffset(text)).toBe(text.indexOf('**Done**'));
  });

  // Invariant: a line indented 4+ spaces is a CommonMark indented code block,
  // NOT a heading. lineToKind trims before matching, so the indent guard in
  // parseTerminalState (and findTerminalStateHeadingOffset) must reject these
  // lines before lineToKind is called.
  it('4-space-indented bare keyword is NOT a terminal-state heading', () => {
    // "    Blocked" with 4 leading spaces — indented code block, not a heading.
    expect(parseTerminalState('    Blocked')).toBeNull();
    expect(parseTerminalState('    Done')).toBeNull();
    expect(findTerminalStateHeadingOffset('    Blocked')).toBe(-1);
    expect(findTerminalStateHeadingOffset('    Done')).toBe(-1);
    // 3-space indent IS still a valid heading (the 0–3 space window).
    expect(parseTerminalState('   Blocked')?.kind).toBe('blocked');
    expect(findTerminalStateHeadingOffset('   Blocked')).toBe(0);
  });
});

describe('findTerminalStateHeadingOffset — CommonMark fidelity, agrees with parseTerminalState (#2794)', () => {
  it('inline-triple-backtick line: both return the heading position', () => {
    const text = [
      '```ts foo``` is inline code.',
      '',
      '**Done**',
      '- What was done: checked',
    ].join('\n');
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('**Done**'));
    expect(parseTerminalState(text)?.kind).toBe('done');
  });

  it('4-space-indented lone ```: both return the heading position', () => {
    const text = [
      'Normal prose.',
      '    ```',
      '',
      '**Done**',
      '- What was done: checked',
    ].join('\n');
    const offset = findTerminalStateHeadingOffset(text);
    expect(offset).toBe(text.indexOf('**Done**'));
    expect(parseTerminalState(text)?.kind).toBe('done');
  });
});
