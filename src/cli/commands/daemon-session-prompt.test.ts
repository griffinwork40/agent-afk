/**
 * Contract tests for `resolveDaemonTaskPrompt`: the instruction text a daemon
 * task session receives. Real files in a throwaway tree, no mocks of the
 * resolver chain, so the scope, precedence and provenance asserted here are
 * the ones `resolveBaseSystemPrompt()` actually produces.
 *
 * Isolation: every AFK path root (`AFK_HOME`, `AFK_STATE_DIR`,
 * `AFK_FRAMEWORK_DIR`) points into the temp tree, `process.cwd()` is a temp
 * "launch directory", and a dummy `ANTHROPIC_API_KEY` stops the credential
 * walk at its first tier so no keychain or home-directory credential is read.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetConfigCache } from '../config.js';
import { OPERATOR_CONFIG_HEADER, loadBundledSystemPrompt } from '../system-prompt.js';
import { resolveDaemonTaskPrompt } from './daemon-session-prompt.js';
import { getSlotBindings, resetSlotBindings, setSlotBindings } from '../../agent/session/model-slots.js';

const USER_MARK = 'user-scope-rule-7f3a';
const PROJECT_A_MARK = 'project-a-rule-19c2';
const PROJECT_B_MARK = 'project-b-rule-44e8';
const LAUNCH_MARK = 'launch-dir-rule-d0d0';

let root: string;
let home: string;
let launchDir: string;
let projectA: string;
let projectB: string;

function framework(): string {
  const text = loadBundledSystemPrompt();
  if (text === undefined) throw new Error('bundled system-prompt.md not found');
  return text;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afk-daemon-prompt-'));
  home = join(root, 'afk-home');
  launchDir = join(root, 'launch');
  projectA = join(root, 'project-a');
  projectB = join(root, 'project-b');
  for (const dir of [home, launchDir, projectA, projectB]) mkdirSync(dir, { recursive: true });
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_STATE_DIR', join(home, 'state'));
  vi.stubEnv('AFK_FRAMEWORK_DIR', join(home, 'agent-framework'));
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-dummy-key-for-unit-tests');
  vi.spyOn(process, 'cwd').mockReturnValue(launchDir);
  _resetConfigCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetConfigCache();
  rmSync(root, { recursive: true, force: true });
});

describe('resolveDaemonTaskPrompt: composition', () => {
  it('layers framework, then user AFK.md, then the task project AFK.md', () => {
    writeFileSync(join(home, 'AFK.md'), USER_MARK);
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);

    const { session, children } = resolveDaemonTaskPrompt({ cwd: projectA });
    const prompt = session.systemPrompt as string;

    expect(prompt.startsWith(framework())).toBe(true);
    const header = prompt.indexOf(OPERATOR_CONFIG_HEADER);
    const user = prompt.indexOf(USER_MARK);
    const project = prompt.indexOf(PROJECT_A_MARK);
    expect(header).toBeGreaterThanOrEqual(framework().length);
    expect(user).toBeGreaterThan(header);
    expect(project).toBeGreaterThan(user);

    expect(session.systemPromptSource).toBe(
      `framework+afk-md:${join(home, 'AFK.md')}+afk-md:${join(projectA, 'AFK.md')}`,
    );
    // Children inherit the same base; the overlay travels bare (no framework).
    expect(children.systemPrompt).toBe(prompt);
    expect(children.operatorOverlay).toContain(USER_MARK);
    expect(children.operatorOverlay).toContain(PROJECT_A_MARK);
    expect(children.operatorOverlay).not.toContain('# Agent AFK');
  });

  it('gives the framework alone when no overlay exists anywhere', () => {
    const { session, children } = resolveDaemonTaskPrompt({ cwd: projectA });

    expect(session.systemPrompt).toBe(framework());
    expect(session.systemPrompt).not.toContain(OPERATOR_CONFIG_HEADER);
    expect(session.systemPromptSource).toBe('framework');
    expect(children.systemPrompt).toBe(framework());
    expect('operatorOverlay' in children).toBe(false);
  });

  it('applies a user-scope AFK.md when the task project has none', () => {
    writeFileSync(join(home, 'AFK.md'), USER_MARK);

    const { session, children } = resolveDaemonTaskPrompt({ cwd: projectA });

    expect(session.systemPrompt).toBe(`${framework()}\n\n${OPERATOR_CONFIG_HEADER}\n\n${USER_MARK}`);
    expect(session.systemPromptSource).toBe(`framework+afk-md:${join(home, 'AFK.md')}`);
    expect(children.operatorOverlay).toBe(USER_MARK);
  });

  it('treats a whitespace-only AFK.md as absent', () => {
    writeFileSync(join(projectA, 'AFK.md'), '  \n\n');

    const { session } = resolveDaemonTaskPrompt({ cwd: projectA });

    expect(session.systemPrompt).toBe(framework());
    expect(session.systemPromptSource).toBe('framework');
  });
});

describe('resolveDaemonTaskPrompt: project scope', () => {
  it('never applies the AFK.md of the directory the daemon was started in', () => {
    writeFileSync(join(launchDir, 'AFK.md'), LAUNCH_MARK);
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);

    const pinned = resolveDaemonTaskPrompt({ cwd: projectA }, launchDir);
    expect(pinned.session.systemPrompt).toContain(PROJECT_A_MARK);
    expect(pinned.session.systemPrompt).not.toContain(LAUNCH_MARK);
    expect(pinned.children.operatorOverlay).not.toContain(LAUNCH_MARK);
  });

  it('keeps two projects served by one daemon apart, in either order', () => {
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);
    writeFileSync(join(projectB, 'AFK.md'), PROJECT_B_MARK);

    const first = resolveDaemonTaskPrompt({ cwd: projectA }).session.systemPrompt;
    const second = resolveDaemonTaskPrompt({ cwd: projectB }).session.systemPrompt;
    const third = resolveDaemonTaskPrompt({ cwd: projectA }).session.systemPrompt;

    expect(first).toContain(PROJECT_A_MARK);
    expect(first).not.toContain(PROJECT_B_MARK);
    expect(second).toContain(PROJECT_B_MARK);
    expect(second).not.toContain(PROJECT_A_MARK);
    expect(third).toBe(first);
  });

  it('uses the daemon-wide cwd only when the task config carries none', () => {
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);
    writeFileSync(join(projectB, 'AFK.md'), PROJECT_B_MARK);

    expect(resolveDaemonTaskPrompt({}, projectB).session.systemPrompt).toContain(PROJECT_B_MARK);
    const taskWins = resolveDaemonTaskPrompt({ cwd: projectA }, projectB).session.systemPrompt;
    expect(taskWins).toContain(PROJECT_A_MARK);
    expect(taskWins).not.toContain(PROJECT_B_MARK);
  });

  it('reads AFK.md again for each task, so an edit reaches the next run', () => {
    writeFileSync(join(projectA, 'AFK.md'), 'old-rule-allow-push');
    expect(resolveDaemonTaskPrompt({ cwd: projectA }).session.systemPrompt).toContain('old-rule-allow-push');

    writeFileSync(join(projectA, 'AFK.md'), 'new-rule-never-push');
    const next = resolveDaemonTaskPrompt({ cwd: projectA }).session.systemPrompt;
    expect(next).toContain('new-rule-never-push');
    expect(next).not.toContain('old-rule-allow-push');
  });
});

describe('resolveDaemonTaskPrompt: precedence', () => {
  it('AFK_SYSTEM_PROMPT replaces the AFK.md overlay, as on every surface', () => {
    writeFileSync(join(home, 'AFK.md'), USER_MARK);
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);
    vi.stubEnv('AFK_SYSTEM_PROMPT', 'env-tier-rule');
    _resetConfigCache();

    const { session, children } = resolveDaemonTaskPrompt({ cwd: projectA });

    expect(session.systemPrompt).toBe(`${framework()}\n\n${OPERATOR_CONFIG_HEADER}\n\nenv-tier-rule`);
    expect(session.systemPromptSource).toBe('framework+env:AFK_SYSTEM_PROMPT');
    expect(children.operatorOverlay).toBe('env-tier-rule');
  });

  it('afk.config.json systemPrompt outranks AFK.md', () => {
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);
    const configPath = join(home, 'config', 'afk.config.json');
    mkdirSync(join(home, 'config'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ systemPrompt: 'json-tier-rule' }));
    _resetConfigCache();

    const { session } = resolveDaemonTaskPrompt({ cwd: projectA });

    expect(session.systemPrompt).toContain('json-tier-rule');
    expect(session.systemPrompt).not.toContain(PROJECT_A_MARK);
    expect(session.systemPromptSource).toBe(`framework+file:${configPath}`);
  });

  it('AFK_SYSTEM_PROMPT wins over afk.config.json in text and in provenance when both are set', () => {
    mkdirSync(join(home, 'config'), { recursive: true });
    writeFileSync(join(home, 'config', 'afk.config.json'), JSON.stringify({ systemPrompt: 'json-tier-rule' }));
    vi.stubEnv('AFK_SYSTEM_PROMPT', 'env-tier-rule');
    _resetConfigCache();

    const { session, children } = resolveDaemonTaskPrompt({ cwd: projectA });

    expect(session.systemPrompt).toBe(`${framework()}\n\n${OPERATOR_CONFIG_HEADER}\n\nenv-tier-rule`);
    expect(session.systemPromptSource).toBe('framework+env:AFK_SYSTEM_PROMPT');
    expect(children.operatorOverlay).toBe('env-tier-rule');
  });

  it('a launch-directory afk.config.json does not hide the user afk.config.json from a task elsewhere', () => {
    const userConfig = join(home, 'config', 'afk.config.json');
    mkdirSync(join(home, 'config'), { recursive: true });
    writeFileSync(userConfig, JSON.stringify({ systemPrompt: 'user-json-rule' }));
    // Selection is file-level: this file, even empty, is the whole config for
    // the launch directory and would otherwise mask the user file everywhere.
    writeFileSync(join(launchDir, 'afk.config.json'), JSON.stringify({}));
    writeFileSync(join(launchDir, 'AFK.md'), LAUNCH_MARK);
    _resetConfigCache();

    const elsewhere = resolveDaemonTaskPrompt({ cwd: projectA });
    expect(elsewhere.session.systemPrompt).toBe(`${framework()}\n\n${OPERATOR_CONFIG_HEADER}\n\nuser-json-rule`);
    expect(elsewhere.session.systemPromptSource).toBe(`framework+file:${userConfig}`);

    // In the launch directory its own file governs, so the user file stays out.
    const inPlace = resolveDaemonTaskPrompt({ cwd: launchDir });
    expect(inPlace.session.systemPrompt).not.toContain('user-json-rule');
    expect(inPlace.session.systemPrompt).toContain(LAUNCH_MARK);
  });

  it('recognises the launch directory through a symlink', () => {
    const configPath = join(launchDir, 'afk.config.json');
    writeFileSync(configPath, JSON.stringify({ systemPrompt: 'launch-project-json-rule' }));
    const alias = join(root, 'launch-alias');
    symlinkSync(launchDir, alias, 'junction');
    _resetConfigCache();

    expect(resolveDaemonTaskPrompt({ cwd: alias }).session.systemPrompt).toContain('launch-project-json-rule');
  });

  it('skips a project-tier afk.config.json that belongs to the launch directory, not the task', () => {
    writeFileSync(join(launchDir, 'afk.config.json'), JSON.stringify({ systemPrompt: 'launch-project-json-rule' }));
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);
    _resetConfigCache();

    const elsewhere = resolveDaemonTaskPrompt({ cwd: projectA });
    expect(elsewhere.session.systemPrompt).not.toContain('launch-project-json-rule');
    expect(elsewhere.session.systemPrompt).toContain(PROJECT_A_MARK);
    expect(elsewhere.session.systemPromptSource).toBe(`framework+afk-md:${join(projectA, 'AFK.md')}`);
    expect(elsewhere.children.operatorOverlay).toBe(PROJECT_A_MARK);
  });

  it('applies a project-tier afk.config.json to a task that runs in that same directory', () => {
    const configPath = join(launchDir, 'afk.config.json');
    writeFileSync(configPath, JSON.stringify({ systemPrompt: 'launch-project-json-rule' }));
    _resetConfigCache();

    const inPlace = resolveDaemonTaskPrompt({ cwd: launchDir });
    expect(inPlace.session.systemPrompt).toBe(`${framework()}\n\n${OPERATOR_CONFIG_HEADER}\n\nlaunch-project-json-rule`);
    expect(inPlace.session.systemPromptSource).toBe(`framework+file:${configPath}`);
  });

  it('leaves a caller-supplied session prompt alone and resolves nothing', () => {
    writeFileSync(join(home, 'AFK.md'), USER_MARK);
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);

    for (const own of ['task-specific prompt', '']) {
      const resolved = resolveDaemonTaskPrompt({ cwd: projectA, systemPrompt: own });
      expect(resolved.session).toEqual({});
      expect(resolved.children).toEqual({});
    }
  });
});

describe('resolveDaemonTaskPrompt: no global side effects', () => {
  afterEach(() => resetSlotBindings());

  it('does not reinstall the process-wide model-slot bindings', () => {
    const installedAtStartup = { ...getSlotBindings() };
    setSlotBindings(installedAtStartup);

    resolveDaemonTaskPrompt({ cwd: projectA });

    expect(getSlotBindings()).toBe(installedAtStartup);
  });

  it('does not run model validation that could fail a healthy task', () => {
    // loadConfig() throws for a `local-*` default model with no local base URL.
    vi.stubEnv('AFK_MODEL', 'local-unconfigured');
    _resetConfigCache();

    expect(() => resolveDaemonTaskPrompt({ cwd: projectA })).not.toThrow();
  });
});

describe('resolveDaemonTaskPrompt: fail-closed framework override', () => {
  it('throws on an unreadable AFK_FRAMEWORK_PROMPT_FILE instead of running without the framework', () => {
    vi.stubEnv('AFK_FRAMEWORK_PROMPT_FILE', join(root, 'missing-prompt.md'));

    expect(() => resolveDaemonTaskPrompt({ cwd: projectA })).toThrow(/AFK_FRAMEWORK_PROMPT_FILE=".*missing-prompt\.md" is unreadable/);
  });

  it('does not consult the framework at all when the caller owns the prompt', () => {
    vi.stubEnv('AFK_FRAMEWORK_PROMPT_FILE', join(root, 'missing-prompt.md'));

    expect(() => resolveDaemonTaskPrompt({ cwd: projectA, systemPrompt: 'own' })).not.toThrow();
  });

  it('honours a readable override as the framework base', () => {
    const override = join(root, 'alt-framework.md');
    writeFileSync(override, 'alt-framework-base');
    writeFileSync(join(projectA, 'AFK.md'), PROJECT_A_MARK);
    vi.stubEnv('AFK_FRAMEWORK_PROMPT_FILE', override);

    const { session } = resolveDaemonTaskPrompt({ cwd: projectA });

    expect(session.systemPrompt).toBe(`alt-framework-base\n\n${OPERATOR_CONFIG_HEADER}\n\n${PROJECT_A_MARK}`);
  });
});
