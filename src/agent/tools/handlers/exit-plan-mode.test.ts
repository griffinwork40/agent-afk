/**
 * Tests for the `exit_plan_mode` tool: the elicitation picker → mode-flip +
 * seed-bridge behavior, plus the `AgentSession` half (controls injection and
 * the single-shot seed drain).
 *
 * The load-bearing guarantee (per the plan): an APPROVED exit seeds the same
 * implement-turn as `/plan off` — proven here by asserting the seed contains
 * the plan file path and content hash, and that the plan file exists on disk
 * with the exact content passed in.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createExitPlanModeHandler } from './exit-plan-mode.js';
import { MAX_PLAN_FEEDBACK_CHARS, readPlanFeedback } from './exit-plan-mode.feedback.js';
import { elicitationRouter } from '../../elicitation-router.js';
import { buildPlanExitPrompt } from '../../plan-mode-exit-prompt.js';
import { getProjectPlansDir } from '../../../paths.js';
import { AgentSession } from '../../session/agent-session.js';
import { createMockProvider } from '../../__fixtures__/mock-provider.js';
import type { PlanExitControls } from '../../types/config-types.js';
import type { ModelProvider, ProviderQueryArgs, ProviderQuery } from '../../provider.js';
import type { PermissionMode } from '../../types/sdk-types.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Use a temp dir so plan files don't accumulate in the real project.
const CWD = join(tmpdir(), 'exit-plan-mode-test');

/** Install an elicitation handler that picks `request.choices[idx]` (as the REPL
 *  picker would), or `null` to leave none installed (route → decline). */
function installPicker(idx: number | null): void {
  if (idx === null) {
    elicitationRouter.uninstall();
    return;
  }
  elicitationRouter.install(async (request) => ({
    action: 'accept',
    content: { value: request.choices?.[idx] },
  }));
}

function makeControls(prePlanMode?: PermissionMode): {
  controls: PlanExitControls;
  modeCalls: PermissionMode[];
  seeds: Array<{ message: string; mode: PermissionMode }>;
} {
  const modeCalls: PermissionMode[] = [];
  const seeds: Array<{ message: string; mode: PermissionMode }> = [];
  return {
    modeCalls,
    seeds,
    controls: {
      setPermissionMode: async (mode) => {
        modeCalls.push(mode);
      },
      requestImplementSeed: (message, mode) => {
        seeds.push({ message, mode });
      },
      getPrePlanMode: () => prePlanMode,
    },
  };
}

const SAMPLE_PLAN = '## Approach\n\n1. Step one\n2. Step two\n\nRisks: none.';

afterEach(() => {
  elicitationRouter.uninstall();
});

// ---------------------------------------------------------------------------
// Empty/missing plan parameter
// ---------------------------------------------------------------------------

describe('exit_plan_mode empty plan', () => {
  it('empty string → error with recovery message, no picker, no seed', async () => {
    let pickerShown = false;
    elicitationRouter.install(async () => {
      pickerShown = true;
      return { action: 'accept', content: { value: '' } };
    });
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: '' }, new AbortController().signal, { resolveBase: CWD });

    expect(pickerShown).toBe(false);
    expect(seeds).toEqual([]);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('plan');
    expect(res.content).toContain('exit_plan_mode');
  });

  it('whitespace-only plan → error with recovery message', async () => {
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);
    const res = await handler({ plan: '   \n  ' }, new AbortController().signal, { resolveBase: CWD });
    expect(seeds).toEqual([]);
    expect(res.content).toContain('plan');
  });

  it('missing plan property → error with recovery message', async () => {
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);
    const res = await handler({}, new AbortController().signal, { resolveBase: CWD });
    expect(seeds).toEqual([]);
    expect(res.content).toContain('plan');
  });
});

// ---------------------------------------------------------------------------
// Plan file written to disk
// ---------------------------------------------------------------------------

describe('exit_plan_mode plan file', () => {
  it('plan file is written before picker is shown; path appears in picker message', async () => {
    let pickerMessage = '';
    elicitationRouter.install(async (request) => {
      pickerMessage = request.message;
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    // Picker message must mention a .md file path inside the plans dir
    const plansDir = getProjectPlansDir(CWD);
    expect(pickerMessage).toContain(plansDir);
    expect(pickerMessage).toContain('.md');
  });

  it('plan file exists on disk at the path in the picker message', async () => {
    let planFilePath = '';
    elicitationRouter.install(async (request) => {
      // Extract path from message: `Plan saved to \`<path>\``
      const match = request.message.match(/`([^`]+\.md)`/);
      planFilePath = match?.[1] ?? '';
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(planFilePath).toBeTruthy();
    expect(existsSync(planFilePath)).toBe(true);
  });

  it('plan file content matches the plan parameter exactly', async () => {
    let planFilePath = '';
    elicitationRouter.install(async (request) => {
      const match = request.message.match(/`([^`]+\.md)`/);
      planFilePath = match?.[1] ?? '';
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(readFileSync(planFilePath, 'utf8')).toBe(SAMPLE_PLAN);
  });

  it('picker message includes the full plan content', async () => {
    let pickerMessage = '';
    elicitationRouter.install(async (request) => {
      pickerMessage = request.message;
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(pickerMessage).toContain(SAMPLE_PLAN);
  });

  it('picker message includes the short hash', async () => {
    let pickerMessage = '';
    elicitationRouter.install(async (request) => {
      pickerMessage = request.message;
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    const expectedHash = createHash('sha256').update(SAMPLE_PLAN).digest('hex').slice(0, 8);
    expect(pickerMessage).toContain(expectedHash);
  });
});

// ---------------------------------------------------------------------------
// Revision cycle: each call gets a new unique file
// ---------------------------------------------------------------------------

describe('exit_plan_mode revision cycle', () => {
  it('two calls with different plans produce two distinct files', async () => {
    const filePaths: string[] = [];
    elicitationRouter.install(async (request) => {
      const match = request.message.match(/`([^`]+\.md)`/);
      if (match?.[1]) filePaths.push(match[1]);
      // Decline first, then approve second
      return filePaths.length < 2
        ? { action: 'accept', content: { value: request.choices?.find(c => c.includes('Keep')) } }
        : { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: 'Plan A' }, new AbortController().signal, { resolveBase: CWD });
    await handler({ plan: 'Plan B' }, new AbortController().signal, { resolveBase: CWD });

    expect(filePaths).toHaveLength(2);
    expect(filePaths[0]).not.toBe(filePaths[1]);
    // Both files exist
    expect(existsSync(filePaths[0]!)).toBe(true);
    expect(existsSync(filePaths[1]!)).toBe(true);
    // Each has the right content
    expect(readFileSync(filePaths[0]!, 'utf8')).toBe('Plan A');
    expect(readFileSync(filePaths[1]!, 'utf8')).toBe('Plan B');
  });
});

// ---------------------------------------------------------------------------
// Implement seed: hash bound to exact plan
// ---------------------------------------------------------------------------

describe('exit_plan_mode implement seed', () => {
  it('approved: seed message contains the plan file path', async () => {
    let planFilePath = '';
    elicitationRouter.install(async (request) => {
      const match = request.message.match(/`([^`]+\.md)`/);
      planFilePath = match?.[1] ?? '';
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(seeds).toHaveLength(1);
    expect(seeds[0]!.message).toContain(planFilePath);
  });

  it('approved: seed message contains the content hash prefix', async () => {
    elicitationRouter.install(async (request) => ({
      action: 'accept',
      content: { value: request.choices?.[0] },
    }));
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    const expectedHashPrefix = createHash('sha256').update(SAMPLE_PLAN).digest('hex').slice(0, 8);
    expect(seeds[0]!.message).toContain(expectedHashPrefix);
  });

  it('approved: seed message says to read the plan file, not reconstruct', async () => {
    elicitationRouter.install(async (request) => ({
      action: 'accept',
      content: { value: request.choices?.[0] },
    }));
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(seeds[0]!.message.toLowerCase()).toContain('read');
    expect(seeds[0]!.message.toLowerCase()).toContain('reconstruct');
  });

  it('/plan off fallback (buildPlanExitPrompt with no file): seed says "save the plan"', () => {
    const plansDir = getProjectPlansDir(CWD);
    const seed = buildPlanExitPrompt(plansDir);
    expect(seed).toContain('Save the plan');
    expect(seed).toContain(plansDir);
    // No file path or hash in the /plan off path
    expect(seed).not.toContain('approved content hash');
  });
});

// ---------------------------------------------------------------------------
// Preserved: approval flow, mode flip deferral
// ---------------------------------------------------------------------------

describe('exit_plan_mode handler approval flow', () => {
  it('approve→default: defers mode to seed (no mid-turn flip)', async () => {
    installPicker(0);
    const { controls, modeCalls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(modeCalls).toEqual([]);
    expect(seeds).toHaveLength(1);
    expect(seeds[0]!.mode).toBe('bypassPermissions');
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('mode=bypassPermissions');
  });

  it('approve→bypass: escalation choice lands in bypassPermissions', async () => {
    installPicker(1); // 3-choice layout: restore=plan, bypass, keep
    const { controls, modeCalls, seeds } = makeControls('plan');
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(modeCalls).toEqual([]);
    expect(seeds[0]!.mode).toBe('bypassPermissions');
    expect(res.content).toContain('mode=bypassPermissions');
  });

  it('keep planning: no mode flip, no seed, stays in plan', async () => {
    installPicker(2); // 3-choice layout: restore=plan, bypass, keep
    const { controls, modeCalls, seeds } = makeControls('plan');
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(modeCalls).toEqual([]);
    expect(seeds).toEqual([]);
    expect(res.content.toLowerCase()).toContain('keep planning');
  });

  it('declined (no elicitation handler): no flip, no seed, stays in plan', async () => {
    installPicker(null);
    const { controls, modeCalls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(modeCalls).toEqual([]);
    expect(seeds).toEqual([]);
    expect(res.content.toLowerCase()).toContain('not confirmed');
  });

  it('declined: plan file still exists on disk', async () => {
    let planFilePath = '';
    elicitationRouter.install(async (request) => {
      const match = request.message.match(/`([^`]+\.md)`/);
      planFilePath = match?.[1] ?? '';
      return { action: 'decline' };
    });
    const { controls } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(planFilePath).toBeTruthy();
    expect(existsSync(planFilePath)).toBe(true);
  });

  it('falls back to process.cwd() when no context resolveBase is supplied', async () => {
    installPicker(0);
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, undefined);

    expect(seeds).toHaveLength(1);
    expect(seeds[0]!.message).toContain(getProjectPlansDir(process.cwd()));
  });

  it('approve→restore: primary choice restores captured pre-plan mode (acceptEdits)', async () => {
    let offered: string[] | undefined;
    elicitationRouter.install(async (request) => {
      offered = request.choices;
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls, seeds } = makeControls('acceptEdits');
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(offered).toHaveLength(3);
    expect(offered?.[0]).toContain('restore');
    expect(seeds[0]!.mode).toBe('acceptEdits');
    expect(res.content).toContain('mode=acceptEdits');
  });

  it('approve→escalate: bypass escalation works when pre-plan mode was acceptEdits', async () => {
    installPicker(1);
    const { controls, seeds } = makeControls('acceptEdits');
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(seeds[0]!.mode).toBe('bypassPermissions');
    expect(res.content).toContain('mode=bypassPermissions');
  });

  it('pre-plan mode bypass: picker dedupes (no separate bypass row)', async () => {
    let offered: string[] | undefined;
    elicitationRouter.install(async (request) => {
      offered = request.choices;
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    const { controls, seeds } = makeControls('bypassPermissions');
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(offered).toHaveLength(2);
    expect(seeds[0]!.mode).toBe('bypassPermissions');
    expect(res.content).toContain('mode=bypassPermissions');
  });

  it('pre-plan mode bypass: second choice is "keep planning"', async () => {
    installPicker(1); // 2-choice layout: restore-bypass, keep
    const { controls, modeCalls, seeds } = makeControls('bypassPermissions');
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(modeCalls).toEqual([]);
    expect(seeds).toEqual([]);
    expect(res.content.toLowerCase()).toContain('keep planning');
  });
});

// ---------------------------------------------------------------------------
// Typed-ahead yield (isUserWaiting)
// ---------------------------------------------------------------------------

describe('exit_plan_mode skips picker when user has queued message', () => {
  it('returns early with queue-deferral message when hasPendingUserMessage returns true', async () => {
    installPicker(0);
    const { controls, modeCalls, seeds } = makeControls();
    controls.hasPendingUserMessage = () => true;
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(modeCalls).toEqual([]);
    expect(seeds).toEqual([]);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('queued message');
    expect(res.content).toContain('End your turn');
  });

  it('falls through to the picker when hasPendingUserMessage returns false', async () => {
    installPicker(0);
    const { controls, seeds } = makeControls();
    controls.hasPendingUserMessage = () => false;
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(seeds).toHaveLength(1);
    expect(res.content).toContain('mode=bypassPermissions');
  });

  it('falls through to the picker when hasPendingUserMessage is not set', async () => {
    installPicker(0);
    const { controls, seeds } = makeControls();
    const handler = createExitPlanModeHandler(controls);

    const res = await handler({ plan: SAMPLE_PLAN }, new AbortController().signal, { resolveBase: CWD });

    expect(seeds).toHaveLength(1);
    expect(res.content).toContain('mode=bypassPermissions');
  });
});

// ---------------------------------------------------------------------------
// AgentSession wiring
// ---------------------------------------------------------------------------

describe('AgentSession.setPlanExitQueueCheck', () => {
  it('wires hasPendingUserMessage onto the auto-created planExitControls', async () => {
    const { provider, getControls } = capturingProvider();
    const session = new AgentSession({ model: 'sonnet', apiKey: 'test-key', provider });
    await session.waitForInitialization();

    const controls = getControls();
    expect(controls).toBeDefined();
    expect(controls!.hasPendingUserMessage).toBeUndefined();

    session.setPlanExitQueueCheck(() => true);
    expect(controls!.hasPendingUserMessage?.()).toBe(true);

    await session.close();
  });

  it('no-ops when planExitControls is absent (subagent session)', async () => {
    const base = createMockProvider();
    const session = new AgentSession({
      model: 'sonnet',
      apiKey: 'test-key',
      provider: base,
      parentSessionId: 'parent-1',
    });
    await session.waitForInitialization();

    session.setPlanExitQueueCheck(() => true);

    await session.close();
  });
});

/** Wrap a mock provider to capture the AgentConfig the session passes down. */
function capturingProvider(): { provider: ModelProvider; getControls: () => PlanExitControls | undefined } {
  const base = createMockProvider();
  let captured: PlanExitControls | undefined;
  const provider: ModelProvider = {
    name: 'capture',
    query: (args: ProviderQueryArgs): ProviderQuery => {
      captured = args.config.planExitControls;
      return base.query(args);
    },
  };
  return { provider, getControls: () => captured };
}

// ---------------------------------------------------------------------------
// AgentSession plan-exit seed bridge
// ---------------------------------------------------------------------------

describe('AgentSession plan-exit seed bridge', () => {
  it('top-level session: injects controls; drain applies the deferred mode flip', async () => {
    const { provider, getControls } = capturingProvider();
    const session = new AgentSession({ model: 'sonnet', apiKey: 'test-key', provider });
    await session.waitForInitialization();

    expect(await session.takePendingPlanExitSeed()).toBeUndefined();

    const controls = getControls();
    expect(controls).toBeDefined();
    controls!.requestImplementSeed('SEED-MSG', 'plan');

    expect(await session.takePendingPlanExitSeed()).toEqual({ message: 'SEED-MSG', mode: 'plan' });
    expect(await session.takePendingPlanExitSeed()).toBeUndefined();

    await session.close();
  });

  it('drain drops the seed when the deferred mode flip rejects', async () => {
    const base = createMockProvider();
    let captured: PlanExitControls | undefined;
    const provider: ModelProvider = {
      name: 'reject-flip',
      query: (args: ProviderQueryArgs): ProviderQuery => {
        captured = args.config.planExitControls;
        const q = base.query(args);
        return {
          ...q,
          setPermissionMode: async () => {
            throw new Error('query handle closing');
          },
        };
      },
    };
    const session = new AgentSession({ model: 'sonnet', apiKey: 'test-key', provider });
    await session.waitForInitialization();

    captured!.requestImplementSeed('SEED-MSG', 'bypassPermissions');

    await expect(session.takePendingPlanExitSeed()).resolves.toBeUndefined();
    await expect(session.takePendingPlanExitSeed()).resolves.toBeUndefined();

    await session.close();
  });

  it('captures the pre-plan mode on entering plan, exposed via getPrePlanMode + controls', async () => {
    const { provider, getControls } = capturingProvider();
    const session = new AgentSession({ model: 'sonnet', apiKey: 'test-key', provider });
    await session.waitForInitialization();

    expect(session.getPrePlanMode()).toBeUndefined();

    await session.setPermissionMode('bypassPermissions');
    await session.setPermissionMode('plan');
    expect(session.getPrePlanMode()).toBe('bypassPermissions');
    expect(getControls()?.getPrePlanMode()).toBe('bypassPermissions');

    await session.setPermissionMode('plan');
    expect(session.getPrePlanMode()).toBe('bypassPermissions');

    await session.close();
  });

  it('captures bypassPermissions as a restorable pre-plan mode', async () => {
    const { provider } = capturingProvider();
    const session = new AgentSession({ model: 'sonnet', apiKey: 'test-key', provider });
    await session.waitForInitialization();

    await session.setPermissionMode('bypassPermissions');
    await session.setPermissionMode('plan');
    expect(session.getPrePlanMode()).toBe('bypassPermissions');

    await session.close();
  });

  it('subagent session: does NOT receive plan-exit controls', async () => {
    const { provider, getControls } = capturingProvider();
    const session = new AgentSession({
      model: 'sonnet',
      apiKey: 'test-key',
      provider,
      parentSessionId: 'parent-1',
    });
    await session.waitForInitialization();

    expect(getControls()).toBeUndefined();

    await session.close();
  });
});

// ---------------------------------------------------------------------------
// Free-text revision feedback
// ---------------------------------------------------------------------------

describe('exit_plan_mode free-text revision feedback (allowCustom)', () => {
  function installCustomAnswer(text: string): { requests: Array<{ allowCustom?: boolean }> } {
    const requests: Array<{ allowCustom?: boolean }> = [];
    elicitationRouter.install(async (request) => {
      requests.push(request);
      return { action: 'accept', content: { value: null, custom_value: text } };
    });
    return { requests };
  }

  async function run(controls: PlanExitControls) {
    return createExitPlanModeHandler(controls)(
      { plan: SAMPLE_PLAN },
      new AbortController().signal,
      { resolveBase: CWD },
    );
  }

  it('offers the custom-answer row on the picker request', async () => {
    const { requests } = installCustomAnswer('x');
    await run(makeControls().controls);
    expect(requests[0]?.allowCustom).toBe(true);
  });

  it('typed feedback: no seed, no mode flip, feedback returned to the model', async () => {
    installCustomAnswer('  Split step 3 into a migration and a backfill.  ');
    const { controls, modeCalls, seeds } = makeControls();
    const res = await run(controls);

    expect(seeds).toEqual([]);
    expect(modeCalls).toEqual([]);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('<user_feedback>\nSplit step 3 into a migration and a backfill.\n</user_feedback>');
    expect(res.content).toContain('Stay in plan mode');
    expect(res.content).toContain('Do not implement');
    expect(res.content).not.toContain('Plan approved');
  });

  it('approval trap: feedback containing "unrestricted" or "Keep" never approves', async () => {
    for (const text of ['use unrestricted mode for this', 'Keep it, but also add tests', 'Approve — implement now']) {
      installCustomAnswer(text);
      const { controls, modeCalls, seeds } = makeControls('acceptEdits');
      const res = await run(controls);
      expect(seeds, text).toEqual([]);
      expect(modeCalls, text).toEqual([]);
      expect(res.content, text).toContain('<user_feedback>');
    }
  });

  it('blank custom answer is treated as Keep planning', async () => {
    installCustomAnswer('   \n  ');
    const { controls, seeds } = makeControls();
    const res = await run(controls);
    expect(seeds).toEqual([]);
    expect(res.content).toContain('User chose to keep planning');
  });

  it('caps very long feedback', async () => {
    installCustomAnswer('a'.repeat(MAX_PLAN_FEEDBACK_CHARS + 500));
    const { controls, seeds } = makeControls();
    const res = await run(controls);
    expect(seeds).toEqual([]);
    expect(res.content).toContain('… [truncated]');
  });

  it('picker message tells the user typed text is revision feedback', async () => {
    let message = '';
    elicitationRouter.install(async (request) => {
      message = request.message;
      return { action: 'accept', content: { value: request.choices?.[0] } };
    });
    await run(makeControls().controls);
    expect(message).toContain('revision feedback');
  });
});

// ---------------------------------------------------------------------------
// readPlanFeedback (unchanged contract)
// ---------------------------------------------------------------------------

describe('readPlanFeedback', () => {
  it('ignores non-custom results', () => {
    expect(readPlanFeedback({ value: 'Keep planning' })).toEqual({ kind: 'none' });
    expect(readPlanFeedback(undefined)).toEqual({ kind: 'none' });
  });
});
