// `afk config` must show the EFFECTIVE default model (same resolver as
// getModel()) and name its source — it used to print `sonnet (default)` even
// when afk.config.json set `model`.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { registerConfigCommand } from './config-command.js';
import { getModel } from '../shared-helpers.js';

describe('afk config — effective model + source', () => {
  let root: string;
  let cwdBefore: string;
  let logSpy: ReturnType<typeof vi.spyOn>;

  function run(...args: string[]): Promise<unknown> {
    const program = new Command();
    program.exitOverride();
    registerConfigCommand(program);
    return program.parseAsync(['node', 'afk', 'config', ...args]);
  }
  function output(): string {
    return logSpy.mock.calls.flat().join('\n');
  }
  function writeUserModel(model: string): void {
    mkdirSync(join(root, 'home', 'config'), { recursive: true });
    writeFileSync(join(root, 'home', 'config', 'afk.config.json'), JSON.stringify({ model }));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'afk-config-model-'));
    mkdirSync(join(root, 'project'), { recursive: true });
    cwdBefore = process.cwd();
    process.chdir(join(root, 'project'));
    vi.stubEnv('AFK_HOME', join(root, 'home'));
    vi.stubEnv('AFK_MODEL', undefined);
    vi.stubEnv('CLAUDE_MODEL', undefined);
    vi.stubEnv('AFK_PROVIDER', undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(cwdBefore);
    vi.unstubAllEnvs();
    logSpy.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  it('labels the unconfigured default as medium', async () => {
    await run();
    expect(output()).toMatch(/Model: .*medium.*\(default\)/);
    // Scoped to the Model line: the slot table legitimately lists the medium
    // tier's concrete id (claude-sonnet-*).
    const modelLine = output().split('\n').find((l) => l.includes('Model:')) ?? '';
    expect(modelLine).not.toContain('sonnet');
  });

  it('shows the user afk.config.json model and its source; getModel agrees', async () => {
    writeUserModel('opus');
    await run();
    expect(output()).toMatch(/Model: .*opus.*\(user afk\.config\.json\)/);
    expect(getModel()).toBe('opus');
  });

  it('shows env as the source and warns when it shadows the JSON model', async () => {
    writeUserModel('opus');
    vi.stubEnv('AFK_MODEL', 'haiku');
    await run();
    expect(output()).toMatch(/Model: .*haiku.*\(env AFK_MODEL\)/);
    expect(output()).toContain('AFK_MODEL overrides "opus"');
    expect(getModel()).toBe('haiku');
  });

  it('--format json reports the effective model plus model_source (additive)', async () => {
    writeUserModel('opus');
    await run('--format', 'json');
    const parsed = JSON.parse(output()) as Record<string, unknown>;
    expect(parsed['model']).toBe('opus');
    expect(parsed['model_source']).toBe('user afk.config.json');
    expect(parsed['provider']).toBe('anthropic-direct');
    for (const k of ['apiKey', 'thinking', 'effort', 'permissionMode', 'bypass', 'raw_env']) {
      expect(parsed).toHaveProperty(k);
    }
    expect(parsed).not.toHaveProperty('model_shadowed_value');
  });

  it('--format json reports the shadowed JSON value when env wins', async () => {
    writeUserModel('opus');
    vi.stubEnv('AFK_MODEL', 'haiku');
    await run('--format', 'json');
    const parsed = JSON.parse(output()) as Record<string, unknown>;
    expect(parsed['model']).toBe('haiku');
    expect(parsed['model_source']).toBe('env AFK_MODEL');
    expect(parsed['model_shadowed_value']).toBe('opus');
  });
});
