/**
 * Regression tests for #5541: user/project fork-skill results routed through
 * renderForkOutcome instead of raw JSON.stringify.
 *
 * Before the fix, a failed or cancelled user/project SKILL.md with
 * `context: fork` returned `{ content: JSON.stringify(SubagentResult) }` with
 * no `isError`, losing the error message (Error serialises as `{}`) and
 * skipping the size cap. After the fix, failures carry `isError: true` and the
 * real error message, and the partial-output cap applies.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SkillExecutor } from '../skill-executor.js';
import { scanSkillsFromDir } from '../../../skills/user-skills.js';
import { _resetRegistry } from '../../../skills/skill-registry.js';

// ---------------------------------------------------------------------------
// Mocks — mirrors the L3-01 probe setup
// ---------------------------------------------------------------------------

const { runToResult, forkSubagent, teardown } = vi.hoisted(() => {
  const runToResult = vi.fn();
  const teardown = vi.fn().mockResolvedValue(undefined);
  return {
    runToResult,
    teardown,
    forkSubagent: vi.fn().mockResolvedValue({ runToResult, teardown }),
  };
});

vi.mock('../../../agent/subagent.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../agent/subagent.js')>(),
  SubagentManager: class {
    forkSubagent = forkSubagent;
    teardownAll = vi.fn().mockResolvedValue(undefined);
  },
}));

vi.mock('../../routing-telemetry.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../routing-telemetry.js')>(),
  appendRoutingDecision: vi.fn().mockResolvedValue(undefined),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeExecutor(cwd: string): SkillExecutor {
  const signal = new AbortController().signal;
  return new SkillExecutor({
    cwd,
    pluginConfigs: [],
    defaultSubagentModel: 'sonnet',
    parentSession: {
      sessionId: 'test-parent',
      abortSignal: signal,
      getInputStreamRef: () => ({ pushUserMessage: () => {} }),
    },
  });
}

function registerForkSkill(skillsDir: string, name: string): void {
  mkdirSync(join(skillsDir, name), { recursive: true });
  writeFileSync(
    join(skillsDir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Test fork skill\ncontext: fork\n---\nDo the work.\n`,
  );
  scanSkillsFromDir(skillsDir, 'user');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('user fork-skill inline executor path (#5541)', () => {
  let tmpDir: string;
  let skillsDir: string;

  beforeEach(() => {
    _resetRegistry();
    forkSubagent.mockClear();
    runToResult.mockReset();
    teardown.mockReset().mockResolvedValue(undefined);
    // Use a stable temp path based on the test name index; vitest runs in process.
    tmpDir = join(process.env.AFK_HOME ?? '/tmp', 'skill-exec-test');
    skillsDir = join(tmpDir, 'skills');
    mkdirSync(skillsDir, { recursive: true });
  });

  it('failed fork carries isError:true and the real error message, not {} (#5541)', async () => {
    const name = 'test-fail-fork';
    registerForkSkill(skillsDir, name);
    const executor = makeExecutor(tmpDir);
    const signal = new AbortController().signal;

    runToResult.mockResolvedValueOnce({
      id: 'child-1',
      status: 'failed',
      stopReason: 'stream_incomplete',
      error: new Error('Operation timed out after 5ms'),
      partialOutput: 'partial findings here',
    });

    const result = await executor.execute({ id: 'call-1', name: 'skill', input: { name }, signal });

    // Must carry isError:true — the fork failed.
    expect(result.isError).toBe(true);
    // The real error message must be present (not an empty {}).
    expect(result.content).toContain('timed out after 5ms');
    // Partial output is preserved behind the failed-partial marker.
    expect(result.content).toContain('partial findings here');
    // Raw SubagentResult must NOT be JSON.stringified as the content.
    expect(() => JSON.parse(result.content)).toThrow();
  });

  it('cancelled fork preserves partial output behind the cancelled marker (#5541)', async () => {
    const name = 'test-cancel-fork';
    registerForkSkill(skillsDir, name);
    const executor = makeExecutor(tmpDir);
    const signal = new AbortController().signal;

    runToResult.mockResolvedValueOnce({
      id: 'child-2',
      status: 'cancelled',
      stopReason: 'stream_incomplete',
      partialOutput: 'some work before cancel',
    });

    const result = await executor.execute({ id: 'call-2', name: 'skill', input: { name }, signal });

    // Cancelled is NOT an error — it's preserved as partial.
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('some work before cancel');
    // Raw SubagentResult must NOT be JSON.stringified.
    expect(() => JSON.parse(result.content)).toThrow();
  });

  it('succeeded fork passes content through cleanly (#5541)', async () => {
    const name = 'test-success-fork';
    registerForkSkill(skillsDir, name);
    const executor = makeExecutor(tmpDir);
    const signal = new AbortController().signal;

    runToResult.mockResolvedValueOnce({
      id: 'child-3',
      status: 'succeeded',
      stopReason: 'end_turn',
      message: { role: 'assistant', content: 'The work is done.' },
    });

    const result = await executor.execute({ id: 'call-3', name: 'skill', input: { name }, signal });

    expect(result.isError).toBeUndefined();
    expect(result.content).toBe('The work is done.');
  });

  it('oversized partial output from a failed fork is capped (#5541)', async () => {
    const name = 'test-cap-fork';
    registerForkSkill(skillsDir, name);
    const executor = makeExecutor(tmpDir);
    const signal = new AbortController().signal;

    // 200 KB partial — well above the model cap.
    const bigPartial = 'x'.repeat(200_000);

    runToResult.mockResolvedValueOnce({
      id: 'child-4',
      status: 'failed',
      stopReason: 'stream_incomplete',
      error: new Error('timed out'),
      partialOutput: bigPartial,
    });

    const result = await executor.execute({ id: 'call-4', name: 'skill', input: { name }, signal });

    expect(result.isError).toBe(true);
    // Content must be shorter than the raw partial.
    expect(result.content.length).toBeLessThan(bigPartial.length);
    // Truncation marker must be present.
    expect(result.truncated).toBe(true);
  });
});
