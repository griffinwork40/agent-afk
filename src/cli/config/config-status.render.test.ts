// Both surfaces render from the shared view-model: `afk config` (text + JSON)
// and `/config view`. Asserts the slot table, shared wording, secret hygiene,
// and the JSON shape-compat contract (old keys/types kept, additions only).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { stripAnsi } from '../display.js';
import { _resetConfigCache } from '../config.js';
import { SLOT_NAMES } from '../../agent/session/model-slots.js';
import { registerConfigCommand } from '../commands/config-command.js';
import { configDoctorCommands } from '../slash/commands/config-doctor.js';
import type { SlashContext } from '../slash/types.js';

const CLEARED = [
  'AFK_MODEL', 'CLAUDE_MODEL', 'AFK_PROVIDER', 'AFK_OPENAI_BASE_URL', 'AFK_THINKING', 'AFK_EFFORT',
  'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY',
  ...SLOT_NAMES.flatMap((s) => {
    const u = `AFK_MODEL_${s.toUpperCase()}`;
    return [u, `${u}_BASE_URL`, `${u}_API_KEY`];
  }),
];

describe('config status renderers', () => {
  let root: string;
  let cwdBefore: string;
  let logSpy: ReturnType<typeof vi.spyOn>;

  async function cliOutput(...args: string[]): Promise<string> {
    const program = new Command();
    program.exitOverride();
    registerConfigCommand(program);
    await program.parseAsync(['node', 'afk', 'config', ...args]);
    return stripAnsi(logSpy.mock.calls.flat().join('\n'));
  }
  async function slashOutput(stats?: Partial<SlashContext['stats']>): Promise<string> {
    const lines: string[] = [];
    const push = (t = ''): void => { lines.push(t); };
    const ctx = {
      out: { line: push, raw: push, success: push, info: push, warn: push, error: push },
      ...(stats ? { stats } : {}),
    } as unknown as SlashContext;
    await configDoctorCommands.find((c) => c.name === '/config')!.handler(ctx, 'view');
    return stripAnsi(lines.join('\n'));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'afk-config-render-'));
    mkdirSync(join(root, 'project'), { recursive: true });
    mkdirSync(join(root, 'home', 'config'), { recursive: true });
    cwdBefore = process.cwd();
    process.chdir(join(root, 'project'));
    vi.stubEnv('AFK_HOME', join(root, 'home'));
    for (const name of CLEARED) vi.stubEnv(name, undefined);
    _resetConfigCache();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(cwdBefore);
    vi.unstubAllEnvs();
    logSpy.mockRestore();
    _resetConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('afk config text shows the slot table with unconfigured slots', async () => {
    const out = await cliOutput();
    expect(out).toContain('Model Slots:');
    expect(out).toMatch(/local\s+\(unconfigured\)/);
    expect(out).toMatch(/subagent\s+\(unset → medium\)/);
    expect(out).toMatch(/medium\s+claude-\S+\s+anthropic\s+url default\s+key global\s+\(default\)/);
    expect(out).toMatch(/API Key: ⚠ not set \(ANTHROPIC_API_KEY \/ CLAUDE_CODE_OAUTH_TOKEN\)/);
  });

  it('both surfaces agree on wording for the same status', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'tok-secret-1');
    const cli = await cliOutput();
    const slash = await slashOutput();
    for (const text of [cli, slash]) {
      expect(text).toContain('✓ set (CLAUDE_CODE_OAUTH_TOKEN)');
      expect(text).toContain('(unrestricted — path containment off)');
      expect(text).toMatch(/local\s+\(unconfigured\)/);
      expect(text).not.toContain('tok-secret-1');
    }
    expect(slash).toContain('Model slots');
  });

  it('renders a configured slot with redacted URL and no secrets on either surface', async () => {
    writeFileSync(join(root, 'home', 'config', 'afk.config.json'), JSON.stringify({
      models: { local: { id: 'llama3.2:3b', provider: 'openai', baseUrl: 'http://u:pw9@127.0.0.1:11434/v1', apiKey: 'sk-slot-9' } },
    }));
    _resetConfigCache();
    for (const text of [await cliOutput(), await slashOutput()]) {
      expect(text).toMatch(/local\s+llama3\.2:3b\s+openai-compatible\s+url http:\/\/127\.0\.0\.1:11434\s+key set\s+\(user afk\.config\.json\)/);
      for (const secret of ['pw9', 'u:', 'sk-slot-9', '/v1']) expect(text).not.toContain(secret);
    }
  });

  it('--format json keeps every legacy key and type, adds slots + disabledTools', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-zzz');
    vi.stubEnv('AFK_EFFORT', 'high');
    const parsed = JSON.parse(await cliOutput('--format', 'json')) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      model: 'medium',
      model_source: 'default',
      provider: 'anthropic',
      apiKey: { present: true, source: 'ANTHROPIC_API_KEY' },
      thinking: null,
      effort: 'high',
      raw_env: {
        AFK_MODEL: null, AFK_THINKING: null, AFK_EFFORT: 'high',
        ANTHROPIC_API_KEY: 'set', CLAUDE_CODE_OAUTH_TOKEN: 'unset', OPENAI_API_KEY: 'unset', CODEX_API_KEY: 'unset', XAI_API_KEY: 'unset',
      },
    });
    expect(Object.keys(parsed['apiKey'] as object).sort()).toEqual(['present', 'source']);
    expect(typeof parsed['permissionMode']).toBe('string');
    expect(typeof parsed['bypass']).toBe('boolean');
    expect(parsed['disabledTools']).toEqual([]);
    const slots = parsed['slots'] as Array<Record<string, unknown>>;
    expect(slots.map((s) => s['slot'])).toEqual([...SLOT_NAMES]);
    expect(slots[0]).toEqual({
      slot: 'local', configured: false, model: null, provider: null, baseUrl: null, apiKeySet: false, source: 'unconfigured',
    });
    expect(JSON.stringify(parsed)).not.toContain('sk-ant-zzz');
  });

  it('subagent slot shows AFK_DEFAULT_SUBAGENT_MODEL when set', async () => {
    vi.stubEnv('AFK_DEFAULT_SUBAGENT_MODEL', 'gpt-4o');
    const out = await cliOutput();
    expect(out).toMatch(/subagent\s+\(unset → gpt-4o\)/);
  });

  it('subagent slot inherits parent model for openai-compatible parent', async () => {
    vi.stubEnv('AFK_MODEL', 'gpt-4o');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const out = await cliOutput();
    expect(out).toMatch(/subagent\s+\(unset → gpt-4o\)/);
  });

  it('/config view subagent slot inherits an openai-compatible configured model', async () => {
    vi.stubEnv('AFK_MODEL', 'gpt-4o');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const out = await slashOutput();
    expect(out).toMatch(/subagent\s+\(unset → gpt-4o\)/);
  });

  it('/config view subagent slot follows the live session model', async () => {
    const out = await slashOutput({ model: 'gpt-4o' });
    expect(out).toMatch(/subagent\s+\(unset → gpt-4o\)/);
  });

  it('per-slot apiKey renders ✓ set (not ⚠ not set) on both surfaces', async () => {
    vi.stubEnv('AFK_MODEL', 'local');
    vi.stubEnv('AFK_MODEL_LOCAL', 'llama3.2:3b');
    vi.stubEnv('AFK_MODEL_LOCAL_API_KEY', 'sk-local-secret');
    _resetConfigCache();
    for (const text of [await cliOutput(), await slashOutput()]) {
      // The API Key line must show ✓ set, not ⚠ not set.
      const apiKeyLine = text.split('\n').find((l) => /api key/i.test(l));
      expect(apiKeyLine).toBeDefined();
      expect(apiKeyLine).toContain('✓ set');
      expect(apiKeyLine).not.toContain('⚠ not set');
      // Secret value must never appear in output.
      expect(text).not.toContain('sk-local-secret');
    }
  });

  it('/config view subagent slot shows a live /subagent-model override', async () => {
    vi.stubEnv('AFK_MODEL', 'gpt-4o');
    const out = await slashOutput({ model: 'gpt-4o', defaultSubagentModel: 'large' });
    expect(out).toMatch(/subagent\s+\(unset → large\)/);
  });
});
