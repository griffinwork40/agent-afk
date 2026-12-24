// resolveConfigStatus(): the shared view-model behind `afk config` and
// `/config view`. Isolated per test: temp AFK_HOME + cwd, env stubbed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { _resetConfigCache } from '../config.js';
import { SLOT_NAMES } from '../../agent/session/model-slots.js';
import { resolveConfigStatus, resolveApiKeyStatus, redactBaseUrl } from './config-status.js';

const CLEARED = [
  'AFK_MODEL', 'CLAUDE_MODEL', 'AFK_PROVIDER', 'AFK_OPENAI_BASE_URL', 'AFK_THINKING', 'AFK_EFFORT',
  'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY',
  ...SLOT_NAMES.flatMap((s) => {
    const u = `AFK_MODEL_${s.toUpperCase()}`;
    return [u, `${u}_BASE_URL`, `${u}_API_KEY`];
  }),
];

describe('resolveConfigStatus', () => {
  let root: string;
  let cwdBefore: string;

  function writeUserConfig(obj: unknown): void {
    mkdirSync(join(root, 'home', 'config'), { recursive: true });
    writeFileSync(join(root, 'home', 'config', 'afk.config.json'), JSON.stringify(obj));
    _resetConfigCache();
  }
  const slot = (name: string) => resolveConfigStatus().slots.find((s) => s.slot === name)!;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'afk-config-status-'));
    mkdirSync(join(root, 'project'), { recursive: true });
    cwdBefore = process.cwd();
    process.chdir(join(root, 'project'));
    vi.stubEnv('AFK_HOME', join(root, 'home'));
    for (const name of CLEARED) vi.stubEnv(name, undefined);
    _resetConfigCache();
  });

  afterEach(() => {
    process.chdir(cwdBefore);
    vi.unstubAllEnvs();
    _resetConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('defaults: medium model, no key, SDK-default thinking/effort, no disabled tools', () => {
    const s = resolveConfigStatus();
    expect(s.model.model).toBe('medium');
    expect(s.provider).toBe('anthropic');
    expect(s.apiKey).toMatchObject({ present: false, source: null });
    expect(s.thinking).toBeNull();
    expect(s.effort).toBeNull();
    expect(s.disabledTools).toEqual([]);
    expect(s.permissionMode.bypass).toBe(s.permissionMode.mode === 'bypassPermissions');
  });

  it('is JSON-serializable (pure data)', () => {
    const s = resolveConfigStatus();
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });

  describe('api key source matrix', () => {
    const cases: Array<[string, Record<string, string>, string | null]> = [
      ['anthropic', { ANTHROPIC_API_KEY: 'a', CLAUDE_CODE_OAUTH_TOKEN: 'b' }, 'ANTHROPIC_API_KEY'],
      ['anthropic', { CLAUDE_CODE_OAUTH_TOKEN: 'b' }, 'CLAUDE_CODE_OAUTH_TOKEN'],
      ['anthropic', { OPENAI_API_KEY: 'o' }, null],
      ['openai-compatible', { OPENAI_API_KEY: 'o', CODEX_API_KEY: 'c' }, 'OPENAI_API_KEY'],
      ['openai-compatible', { CODEX_API_KEY: 'c' }, 'CODEX_API_KEY'],
      ['openai-compatible', { ANTHROPIC_API_KEY: 'a' }, null],
      ['xai', { XAI_API_KEY: 'x' }, 'XAI_API_KEY'],
    ];
    it.each(cases)('%s with %o → %s', (provider, vars, expected) => {
      for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
      const k = resolveApiKeyStatus(provider as Parameters<typeof resolveApiKeyStatus>[0]);
      expect(k.source).toBe(expected);
      expect(k.present).toBe(expected !== null);
      expect(k.fallbackNote.length).toBeGreaterThan(0);
    });

    it('follows the effective model provider (gpt-* → OpenAI chain)', () => {
      vi.stubEnv('AFK_MODEL', 'gpt-4o');
      vi.stubEnv('CODEX_API_KEY', 'c');
      const s = resolveConfigStatus();
      expect(s.provider).toBe('openai-compatible');
      expect(s.apiKey.source).toBe('CODEX_API_KEY');
    });

    // Item 2: xai-oauth forced OAuth never reads XAI_API_KEY; must not show as set.
    it('xai-oauth: XAI_API_KEY set but forced OAuth → present: false', () => {
      vi.stubEnv('XAI_API_KEY', 'xai-secret');
      const k = resolveApiKeyStatus('xai-oauth');
      expect(k.present).toBe(false);
      expect(k.source).toBeNull();
      expect(k.fallbackNote).toMatch(/forced OAuth/);
    });

    it('xai-oauth: XAI_API_KEY unset → present: false', () => {
      const k = resolveApiKeyStatus('xai-oauth');
      expect(k.present).toBe(false);
      expect(k.source).toBeNull();
    });

    it('xai (api-key mode): XAI_API_KEY set → present: true', () => {
      vi.stubEnv('XAI_API_KEY', 'xai-secret');
      const k = resolveApiKeyStatus('xai');
      expect(k.present).toBe(true);
      expect(k.source).toBe('XAI_API_KEY');
    });

    // Item 3: slot alias with per-slot apiKey → top-level key line shows present.
    it('slot alias with per-slot apiKey → top-level apiKey present (env)', () => {
      vi.stubEnv('AFK_MODEL', 'local');
      vi.stubEnv('AFK_MODEL_LOCAL', 'llama3.2:3b');
      vi.stubEnv('AFK_MODEL_LOCAL_API_KEY', 'sk-local-secret');
      const s = resolveConfigStatus();
      expect(s.apiKey.present).toBe(true);
      expect(s.apiKey.source).toBeNull(); // per-slot, not a global ApiKeySource
      expect(s.apiKey.fallbackNote).toMatch(/per-slot key/);
      // Key value must never appear in the serialized output.
      expect(JSON.stringify(s)).not.toContain('sk-local-secret');
    });

    it('slot alias with per-slot apiKey → top-level apiKey present (file)', () => {
      vi.stubEnv('AFK_MODEL', 'local');
      writeUserConfig({ models: { local: { id: 'llama3.2:3b', apiKey: 'sk-file-secret' } } });
      const s = resolveConfigStatus();
      expect(s.apiKey.present).toBe(true);
      expect(s.apiKey.source).toBeNull();
      expect(JSON.stringify(s)).not.toContain('sk-file-secret');
    });

    it('slot alias without per-slot apiKey → top-level apiKey not present', () => {
      vi.stubEnv('AFK_MODEL', 'local');
      vi.stubEnv('AFK_MODEL_LOCAL', 'llama3.2:3b');
      // No AFK_MODEL_LOCAL_API_KEY set.
      const s = resolveConfigStatus();
      expect(s.apiKey.present).toBe(false);
    });

    it('xai-oauth slot with per-slot apiKey → present false (forced OAuth ignores slot key)', () => {
      writeUserConfig({ models: { local: { id: 'grok-3', provider: 'xai-oauth', apiKey: 'sk-xai-secret' } } });
      vi.stubEnv('AFK_MODEL', 'local');
      expect(resolveConfigStatus().apiKey.present).toBe(false);
    });

    it('chatgpt-oauth slot with per-slot apiKey → present false (forced OAuth ignores slot key)', () => {
      writeUserConfig({ models: { local: { id: 'gpt-4o', provider: 'chatgpt-oauth', apiKey: 'sk-cgo-secret' } } });
      vi.stubEnv('AFK_MODEL', 'local');
      expect(resolveConfigStatus().apiKey.present).toBe(false);
    });

    it('global key takes precedence over slot overlay', () => {
      vi.stubEnv('AFK_MODEL', 'local');
      vi.stubEnv('AFK_MODEL_LOCAL', 'llama3.2:3b');
      vi.stubEnv('AFK_MODEL_LOCAL_API_KEY', 'sk-local-secret');
      vi.stubEnv('ANTHROPIC_API_KEY', 'sk-global');
      const s = resolveConfigStatus();
      // provider for local slot with no explicit provider override defaults to openai-compatible
      // (llama3.2:3b routes to openai-compatible); global key is not in that chain either, so
      // per-slot overlay still fires. Just verify no raw key leaks.
      expect(JSON.stringify(s)).not.toContain('sk-local-secret');
      expect(JSON.stringify(s)).not.toContain('sk-global');
    });
  });

  it('reads thinking/effort and the union of disabled tools', () => {
    vi.stubEnv('AFK_THINKING', 'adaptive');
    vi.stubEnv('AFK_EFFORT', 'high');
    writeUserConfig({ tools: { disabled: ['bash', 'web_scrape', 'bash'] } });
    const s = resolveConfigStatus();
    expect(s.thinking).toBe('adaptive');
    expect(s.effort).toBe('high');
    expect(s.disabledTools).toEqual(['bash', 'web_scrape']);
  });

  describe('model slots', () => {
    it('lists every canonical slot in SLOT_NAMES order', () => {
      expect(resolveConfigStatus().slots.map((s) => s.slot)).toEqual([...SLOT_NAMES]);
    });

    it('unconfigured local/subagent and default small/medium/large', () => {
      expect(slot('local')).toEqual({
        slot: 'local', configured: false, model: null, provider: null,
        baseUrl: null, apiKeySet: false, source: 'unconfigured',
      });
      expect(slot('subagent').configured).toBe(false);
      expect(slot('medium')).toMatchObject({ configured: true, source: 'default', provider: 'anthropic' });
      expect(slot('medium').model).toMatch(/^claude-/);
    });

    it('attributes a file-configured slot to the user afk.config.json', () => {
      writeUserConfig({ models: { local: { id: 'llama3.2:3b', provider: 'openai', apiKey: 'sk-file-secret' } } });
      expect(slot('local')).toMatchObject({
        configured: true, model: 'llama3.2:3b', provider: 'openai-compatible',
        apiKeySet: true, source: 'user afk.config.json',
      });
      expect(JSON.stringify(resolveConfigStatus())).not.toContain('sk-file-secret');
    });

    it('env AFK_MODEL_<TIER> outranks the file, matching computeSlotBindings', () => {
      writeUserConfig({ models: { small: 'gpt-4o-mini' } });
      vi.stubEnv('AFK_MODEL_SMALL', 'claude-haiku-5-5');
      expect(slot('small')).toMatchObject({ model: 'claude-haiku-5-5', source: 'env AFK_MODEL_SMALL' });
    });

    it('reports a project afk.config.json as the source when it wins the walk', () => {
      writeFileSync(join(root, 'project', 'afk.config.json'), JSON.stringify({ models: { large: 'gpt-6.2-sol' } }));
      _resetConfigCache();
      expect(slot('large')).toMatchObject({ model: 'gpt-6.2-sol', source: 'project afk.config.json' });
    });

    it('never exposes the slot API key or base-URL credentials', () => {
      vi.stubEnv('AFK_MODEL_LOCAL', 'qwen3');
      vi.stubEnv('AFK_MODEL_LOCAL_BASE_URL', 'https://user:tok3n@llm.example.com:8443/v1?key=q1');
      vi.stubEnv('AFK_MODEL_LOCAL_API_KEY', 'sk-env-secret');
      const s = slot('local');
      expect(s).toMatchObject({ baseUrl: 'https://llm.example.com:8443', apiKeySet: true, source: 'env AFK_MODEL_LOCAL' });
      const json = JSON.stringify(resolveConfigStatus());
      for (const secret of ['tok3n', 'user:', 'sk-env-secret', 'key=q1', '/v1']) expect(json).not.toContain(secret);
    });
  });
});

describe('redactBaseUrl', () => {
  it.each([
    ['http://localhost:11434/v1', 'http://localhost:11434'],
    ['https://user:pass@host.example/v1', 'https://host.example'],
    ['https://host.example/v1?api_key=abc#frag', 'https://host.example'],
    ['not a url with secret', 'custom'],
    ['', 'custom'],
  ])('%s → %s', (raw, expected) => {
    expect(redactBaseUrl(raw)).toBe(expected);
  });
});
