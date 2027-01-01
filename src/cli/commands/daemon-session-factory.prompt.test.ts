/**
 * End-to-end prompt construction for a scheduled daemon task.
 *
 * Drives the real chain a cron tick uses, stopping before any model call:
 *   schedule entry -> buildSpawnOptions() -> spawnDaemonSession()
 *   -> buildDaemonSessionFactory() -> AgentSession config + executors.
 * No message is ever sent, so no task command runs and nothing external fires.
 *
 * Isolation: all AFK path roots live in a temp tree, `process.cwd()` is a temp
 * "launch directory", tracing is off, and a dummy key keeps the credential
 * walk away from any keychain.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDaemonSessionFactory, type DaemonSessionFactory } from './daemon-session-factory.js';
import { _resetConfigCache } from '../config.js';
import { OPERATOR_CONFIG_HEADER, loadBundledSystemPrompt } from '../system-prompt.js';
import { spawnDaemonSession, _resetDaemonDefaultCwdCache } from '../../agent/daemon/session-spawn.js';
import { buildSpawnOptions } from '../../agent/daemon/scheduler.spawn-options.js';
import type { ScheduledTask } from '../../agent/daemon/triggers.js';
import type { AgentConfig } from '../../agent/types.js';
import { AnthropicDirectProvider } from '../../agent/providers/anthropic-direct/index.js';
import type { ToolPermissionConfig } from '../../agent/tools/permissions.js';
import { closeStore } from '../../agent/goals/goal-store.js';

const TEST_API_KEY = 'sk-ant-test-dummy-key-for-unit-tests';
const USER_MARK = 'user-scope-rule-7f3a';
const PROJECT_A_MARK = 'project-a-rule-19c2';
const PROJECT_B_MARK = 'project-b-rule-44e8';
const LAUNCH_MARK = 'launch-dir-rule-d0d0';

let root: string;
let home: string;
let launchDir: string;
let projectA: string;
let projectB: string;
let factory: DaemonSessionFactory;
const cleanups: Array<() => Promise<void> | void> = [];

type Spawned = Awaited<ReturnType<typeof spawnDaemonSession>>;

/** Spawn the session a schedule entry would get, exactly as a cron tick does. */
async function spawnScheduled(task: ScheduledTask, sessionConfig: Partial<AgentConfig> = {}): Promise<Spawned> {
  const spawned = await spawnDaemonSession(
    task.taskId,
    buildSpawnOptions(
      { sessionConfig: { model: 'sonnet', apiKey: TEST_API_KEY, ...sessionConfig }, sessionFactory: factory },
      task,
      'cron',
    ),
  );
  cleanups.push(async () => {
    await Promise.resolve(spawned.session.close()).catch(() => undefined);
    spawned.dispose();
    spawned.memoryStore.close();
    spawned.stateStore.close();
  });
  return spawned;
}

function configOf(spawned: Spawned): AgentConfig {
  const config = (spawned.session as unknown as { config?: AgentConfig }).config;
  if (config === undefined) throw new Error('session has no config');
  return config;
}

interface ExecutorView {
  agent: { systemPrompt?: unknown; operatorOverlay?: unknown };
  composePrompt: unknown;
  allowedTools: readonly string[] | undefined;
}

function executorsOf(spawned: Spawned): ExecutorView {
  const provider = configOf(spawned).provider as AnthropicDirectProvider;
  expect(provider).toBeInstanceOf(AnthropicDirectProvider);
  const internals = provider as unknown as {
    permissions?: ToolPermissionConfig;
    subagentExecutor?: { ctx?: { defaultConfig?: { systemPrompt?: unknown; operatorOverlay?: unknown } } };
    composeExecutor?: { ctx?: { systemPrompt?: unknown } };
  };
  return {
    agent: internals.subagentExecutor?.ctx?.defaultConfig ?? {},
    composePrompt: internals.composeExecutor?.ctx?.systemPrompt,
    allowedTools: internals.permissions?.allowedTools,
  };
}

function task(taskId: string, cwd?: string): ScheduledTask {
  return { taskId, command: 'Report the current branch name.', trigger: 'cron', cronExpression: '0 3 * * *', ...(cwd !== undefined ? { cwd } : {}) };
}

function framework(): string {
  const text = loadBundledSystemPrompt();
  if (text === undefined) throw new Error('bundled system-prompt.md not found');
  return text;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afk-daemon-sched-'));
  home = join(root, 'afk-home');
  launchDir = join(root, 'launch');
  projectA = join(root, 'project-a');
  projectB = join(root, 'project-b');
  for (const dir of [home, launchDir, projectA, projectB]) mkdirSync(dir, { recursive: true });
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_STATE_DIR', join(home, 'state'));
  vi.stubEnv('AFK_FRAMEWORK_DIR', join(home, 'agent-framework'));
  vi.stubEnv('AFK_TRACE_DISABLED', '1');
  vi.stubEnv('ANTHROPIC_API_KEY', TEST_API_KEY);
  vi.spyOn(process, 'cwd').mockReturnValue(launchDir);
  _resetConfigCache();
  _resetDaemonDefaultCwdCache();

  writeFileSync(join(home, 'AFK.md'), USER_MARK);
  writeFileSync(join(launchDir, 'AFK.md'), LAUNCH_MARK);
  writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);
  writeFileSync(join(projectB, 'AFK.md'), PROJECT_B_MARK);
  // One factory for the whole "daemon", started in launchDir, as in production.
  factory = buildDaemonSessionFactory({ model: 'sonnet', apiKey: TEST_API_KEY, cwd: launchDir });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  factory.dispose();
  closeStore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetConfigCache();
  _resetDaemonDefaultCwdCache();
  rmSync(root, { recursive: true, force: true });
});

describe('scheduled daemon task: session prompt', () => {
  it('a task pinned to a project gets framework + user AFK.md + that project AFK.md', async () => {
    const config = configOf(await spawnScheduled(task('nightly-a', projectA)));
    const prompt = config.systemPrompt as string;

    expect(prompt.startsWith(framework())).toBe(true);
    expect(prompt.indexOf(OPERATOR_CONFIG_HEADER)).toBeGreaterThan(0);
    expect(prompt.indexOf(USER_MARK)).toBeGreaterThan(prompt.indexOf(OPERATOR_CONFIG_HEADER));
    expect(prompt.indexOf(PROJECT_A_MARK)).toBeGreaterThan(prompt.indexOf(USER_MARK));
    expect(prompt).not.toContain(PROJECT_B_MARK);
    expect(prompt).not.toContain(LAUNCH_MARK);
    expect(config.systemPromptSource).toBe(
      `framework+afk-md:${join(home, 'AFK.md')}+afk-md:${join(projectA, 'AFK.md')}`,
    );
    expect(config.cwd).toBe(projectA);
  });

  it('two tasks in one daemon each get only their own project instructions', async () => {
    const a = configOf(await spawnScheduled(task('nightly-a', projectA))).systemPrompt as string;
    const b = configOf(await spawnScheduled(task('nightly-b', projectB))).systemPrompt as string;

    expect(a).toContain(PROJECT_A_MARK);
    expect(a).not.toContain(PROJECT_B_MARK);
    expect(b).toContain(PROJECT_B_MARK);
    expect(b).not.toContain(PROJECT_A_MARK);
    for (const prompt of [a, b]) {
      expect(prompt).toContain(USER_MARK);
      expect(prompt).not.toContain(LAUNCH_MARK);
    }
  });

  it('a systemPrompt in the launch directory afk.config.json does not reach a task pinned elsewhere', async () => {
    writeFileSync(join(launchDir, 'afk.config.json'), JSON.stringify({ systemPrompt: 'launch-project-json-rule' }));
    _resetConfigCache();

    const config = configOf(await spawnScheduled(task('nightly-a', projectA)));

    expect(config.systemPrompt).not.toContain('launch-project-json-rule');
    expect(config.systemPrompt).toContain(PROJECT_A_MARK);
    expect(config.systemPromptSource).toBe(
      `framework+afk-md:${join(home, 'AFK.md')}+afk-md:${join(projectA, 'AFK.md')}`,
    );
  });

  it('a task with no cwd runs in the daemon state dir and gets user scope only', async () => {
    const config = configOf(await spawnScheduled(task('unpinned')));

    expect(config.cwd).not.toBe(launchDir);
    expect(config.systemPrompt).toBe(`${framework()}\n\n${OPERATOR_CONFIG_HEADER}\n\n${USER_MARK}`);
    expect(config.systemPromptSource).toBe(`framework+afk-md:${join(home, 'AFK.md')}`);
  });

  it('a task gets the framework alone when neither AFK.md exists', async () => {
    rmSync(join(home, 'AFK.md'));
    rmSync(join(projectA, 'AFK.md'));

    const spawned = await spawnScheduled(task('bare', projectA));

    expect(configOf(spawned).systemPrompt).toBe(framework());
    expect(configOf(spawned).systemPromptSource).toBe('framework');
    expect(executorsOf(spawned).agent.operatorOverlay).toBeUndefined();
  });

  it('an AFK.md edit between two runs of the same task reaches the second run', async () => {
    const before = configOf(await spawnScheduled(task('nightly-a', projectA))).systemPrompt;
    writeFileSync(join(projectA, 'AFK.md'), 'edited-rule-never-push');
    const after = configOf(await spawnScheduled(task('nightly-a', projectA))).systemPrompt;

    expect(before).toContain(PROJECT_A_MARK);
    expect(after).toContain('edited-rule-never-push');
    expect(after).not.toContain(PROJECT_A_MARK);
  });
});

describe('scheduled daemon task: children', () => {
  it('forked agents and compose nodes inherit the same base and the bare overlay', async () => {
    const spawned = await spawnScheduled(task('nightly-a', projectA));
    const { agent, composePrompt } = executorsOf(spawned);
    const sessionPrompt = configOf(spawned).systemPrompt;

    expect(agent.systemPrompt).toBe(sessionPrompt);
    expect(composePrompt).toBe(sessionPrompt);
    expect(agent.operatorOverlay).toContain(USER_MARK);
    expect(agent.operatorOverlay).toContain(PROJECT_A_MARK);
    expect(agent.operatorOverlay).not.toContain(LAUNCH_MARK);
    expect(agent.operatorOverlay).not.toContain('# Agent AFK');
  });
});

describe('scheduled daemon task: what the prompt must not change', () => {
  it('an explicit sessionConfig.systemPrompt wins unchanged, and children get no overlay', async () => {
    const spawned = await spawnScheduled(task('custom', projectA), { systemPrompt: 'task-specific prompt' });

    expect(configOf(spawned).systemPrompt).toBe('task-specific prompt');
    expect(configOf(spawned).systemPromptSource).toBeUndefined();
    const { agent, composePrompt } = executorsOf(spawned);
    expect(agent.systemPrompt).toBeUndefined();
    expect(agent.operatorOverlay).toBeUndefined();
    expect(composePrompt).toBe('');
  });

  it('permission mode, surface, limits and the tool allowlist are the same with or without the resolved prompt', async () => {
    const resolved = await spawnScheduled(task('nightly-a', projectA));
    const control = await spawnScheduled(task('control', projectA), { systemPrompt: 'task-specific prompt' });

    for (const key of ['permissionMode', 'surface', 'isNonInteractive', 'maxToolUseIterations', 'maxBudgetUsd', 'cwd'] as const) {
      expect(configOf(resolved)[key], key).toEqual(configOf(control)[key]);
    }
    expect(configOf(resolved).permissionMode).toBe('bypassPermissions');
    expect(configOf(resolved).surface).toBe('daemon');
    const allowed = executorsOf(resolved).allowedTools;
    expect(allowed).toEqual(expect.arrayContaining(['agent', 'skill', 'compose']));
    expect(allowed).toEqual(executorsOf(control).allowedTools);
  });

  it('a task-level permissionMode override survives', async () => {
    const spawned = await spawnScheduled(task('planned', projectA), { permissionMode: 'plan' });

    expect(configOf(spawned).permissionMode).toBe('plan');
    expect(configOf(spawned).systemPrompt).toContain(PROJECT_A_MARK);
  });

  it('a bad AFK_FRAMEWORK_PROMPT_FILE fails the spawn instead of running without the framework', async () => {
    vi.stubEnv('AFK_FRAMEWORK_PROMPT_FILE', join(root, 'missing-prompt.md'));

    await expect(spawnScheduled(task('nightly-a', projectA))).rejects.toThrow(/AFK_FRAMEWORK_PROMPT_FILE/);
  });
});
