/**
 * Tests for the Telegram auth matrix.
 *
 * Previously inline in src/telegram.ts's main(), so the only way to exercise
 * "which credential does the bot run on" was to boot a daemon with real
 * secrets. The plan/apply split makes the decision pure and the effect narrow.
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  planTelegramCredential,
  applyTelegramCredentialPlan,
  isOpenAiRoutedProvider,
  isXaiRoutedProvider,
} from './credentials.js';

const OAUTH_TOKEN = 'sk-ant-oat01-example';
const API_KEY = 'sk-ant-api03-example';

const savedOauth = process.env['CLAUDE_CODE_OAUTH_TOKEN']; // audit-env-access: allow — test save/restore
const savedApiKey = process.env['ANTHROPIC_API_KEY']; // audit-env-access: allow — test save/restore

beforeEach(() => {
  delete process.env['CLAUDE_CODE_OAUTH_TOKEN'];
  delete process.env['ANTHROPIC_API_KEY'];
});

afterEach(() => {
  if (savedOauth === undefined) delete process.env['CLAUDE_CODE_OAUTH_TOKEN'];
  else process.env['CLAUDE_CODE_OAUTH_TOKEN'] = savedOauth;
  if (savedApiKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
  else process.env['ANTHROPIC_API_KEY'] = savedApiKey;
});

describe('isOpenAiRoutedProvider', () => {
  it('returns true for the canonical name and accepted legacy aliases', () => {
    expect(isOpenAiRoutedProvider('openai-compatible')).toBe(true);
    expect(isOpenAiRoutedProvider('openai')).toBe(true); // alias via normalizeProviderId
    expect(isOpenAiRoutedProvider('anthropic')).toBe(false);
  });
});

describe('isXaiRoutedProvider', () => {
  it('covers xai and xai-oauth only', () => {
    expect(isXaiRoutedProvider('xai')).toBe(true);
    expect(isXaiRoutedProvider('xai-oauth')).toBe(true);
    expect(isXaiRoutedProvider('openai-compatible')).toBe(false);
    expect(isXaiRoutedProvider('anthropic')).toBe(false);
  });
});

describe('planTelegramCredential — xAI / Grok', () => {
  it('accepts XAI_API_KEY without Anthropic', () => {
    const plan = planTelegramCredential('xai', {
      loadXaiKey: () => 'xai-key',
      hasXaiOAuth: () => false,
      loadAnthropicCredential: () => {
        throw new Error('must not load Anthropic for xai');
      },
    });
    expect(plan).toMatchObject({ kind: 'xai', apiKey: 'xai-key' });
  });

  it('accepts SuperGrok OAuth-only without XAI_API_KEY', () => {
    const plan = planTelegramCredential('xai', {
      loadXaiKey: () => undefined,
      hasXaiOAuth: () => true,
    });
    expect(plan.kind).toBe('xai');
    expect(plan.kind === 'xai' && plan.apiKey).toBeUndefined();
    expect(plan.kind === 'xai' && plan.notices[0]).toMatch(/OAuth/i);
  });

  it('missing when neither key nor OAuth', () => {
    const plan = planTelegramCredential('xai', {
      loadXaiKey: () => undefined,
      hasXaiOAuth: () => false,
    });
    expect(plan.kind).toBe('missing');
  });

  it('xai-oauth requires OAuth store', () => {
    const plan = planTelegramCredential('xai-oauth', {
      loadXaiKey: () => 'xai-key-only',
      hasXaiOAuth: () => false,
    });
    expect(plan.kind).toBe('missing');
  });

  it('apply threads only apiKey for xai, never invents oauth into config', () => {
    const config: { apiKey?: string } = {};
    const plan = planTelegramCredential('xai', {
      loadXaiKey: () => 'xai-metered',
      hasXaiOAuth: () => true,
    });
    expect(applyTelegramCredentialPlan(plan, config, { log: () => {} })).toBe(true);
    expect(config.apiKey).toBe('xai-metered');
  });
});

describe('planTelegramCredential — OpenAI-routed models', () => {
  it('reports the env key when one is set', () => {
    const plan = planTelegramCredential('openai-compatible', { openaiApiKey: 'sk-oai' });
    expect(plan.kind).toBe('openai');
    expect(plan.kind === 'openai' && plan.notices[0]).toContain('OPENAI_API_KEY / CODEX_API_KEY');
  });

  it('falls back to CODEX_API_KEY', () => {
    const plan = planTelegramCredential('openai-compatible', { codexApiKey: 'sk-codex' });
    expect(plan.kind === 'openai' && plan.notices[0]).toContain('OPENAI_API_KEY / CODEX_API_KEY');
  });

  it('surfaces the ~/.codex/auth.json fallback path when neither is set', () => {
    const plan = planTelegramCredential('openai-compatible', {
      openaiApiKey: undefined,
      codexApiKey: undefined,
    });
    expect(plan.kind === 'openai' && plan.notices[0]).toContain('~/.codex/auth.json');
  });

  it('never consults the Anthropic credential loader', () => {
    const loadAnthropicCredential = vi.fn();
    planTelegramCredential('openai-compatible', { openaiApiKey: 'sk', loadAnthropicCredential });
    expect(loadAnthropicCredential).not.toHaveBeenCalled();
  });
});

describe('planTelegramCredential — Claude models', () => {
  it('routes an oauth-shaped token to CLAUDE_CODE_OAUTH_TOKEN', () => {
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => OAUTH_TOKEN,
    });
    expect(plan).toMatchObject({ kind: 'anthropic', envVar: 'CLAUDE_CODE_OAUTH_TOKEN' });
  });

  it('routes an api-key-shaped token to ANTHROPIC_API_KEY', () => {
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => API_KEY,
    });
    expect(plan).toMatchObject({ kind: 'anthropic', envVar: 'ANTHROPIC_API_KEY' });
  });

  it('reports missing when the loader returns undefined', () => {
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => undefined,
    });
    expect(plan.kind).toBe('missing');
    expect(plan.kind === 'missing' && plan.errors.join(' ')).toContain('CLAUDE_CODE_OAUTH_TOKEN');
  });

  it('treats an empty-string credential as missing', () => {
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => '',
    });
    expect(plan.kind).toBe('missing');
  });

  it('uses the refreshed token when the store still reads empty (write-back-failure fallback)', () => {
    // Mirrors the entry.ts seam `() => loadCredential() ?? refreshedToken`: the
    // OAuth exchange succeeded but the write-back to the store failed, so the
    // store still returns undefined — the fresh token must not be discarded.
    const storeRead = () => undefined; // expired / write-back failed
    const refreshedToken = OAUTH_TOKEN;
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => storeRead() ?? refreshedToken,
    });
    expect(plan).toMatchObject({
      kind: 'anthropic',
      credential: OAUTH_TOKEN,
      envVar: 'CLAUDE_CODE_OAUTH_TOKEN',
    });
  });

  it('is pure — writes nothing to process.env', () => {
    planTelegramCredential('anthropic', { loadAnthropicCredential: () => OAUTH_TOKEN });
    expect(process.env['CLAUDE_CODE_OAUTH_TOKEN']).toBeUndefined();
    expect(process.env['ANTHROPIC_API_KEY']).toBeUndefined();
  });
});

describe('applyTelegramCredentialPlan', () => {
  it('stashes an oauth token and threads it onto config.apiKey', () => {
    const config: { apiKey?: string | undefined } = {};
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => OAUTH_TOKEN,
    });
    expect(applyTelegramCredentialPlan(plan, config, { log: () => {} })).toBe(true);
    expect(process.env['CLAUDE_CODE_OAUTH_TOKEN']).toBe(OAUTH_TOKEN);
    expect(process.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(config.apiKey).toBe(OAUTH_TOKEN);
  });

  it('stashes an api-key token under ANTHROPIC_API_KEY', () => {
    const config: { apiKey?: string | undefined } = {};
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => API_KEY,
    });
    applyTelegramCredentialPlan(plan, config, { log: () => {} });
    expect(process.env['ANTHROPIC_API_KEY']).toBe(API_KEY);
    expect(process.env['CLAUDE_CODE_OAUTH_TOKEN']).toBeUndefined();
    expect(config.apiKey).toBe(API_KEY);
  });

  it('returns false and emits errors for a missing credential, without exiting', () => {
    const error = vi.fn();
    const config: { apiKey?: string | undefined } = {};
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => undefined,
    });
    expect(applyTelegramCredentialPlan(plan, config, { error })).toBe(false);
    expect(error).toHaveBeenCalledTimes(2);
    expect(config.apiKey).toBeUndefined();
  });

  it('leaves config.apiKey untouched for OpenAI-routed models', () => {
    const config: { apiKey?: string | undefined } = { apiKey: 'preexisting' };
    const plan = planTelegramCredential('openai-compatible', { openaiApiKey: 'sk-oai' });
    expect(applyTelegramCredentialPlan(plan, config, { log: () => {} })).toBe(true);
    expect(config.apiKey).toBe('preexisting');
  });

  it('emits the plan notices to the log sink', () => {
    const log = vi.fn();
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => OAUTH_TOKEN,
    });
    applyTelegramCredentialPlan(plan, {}, { log });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain('auto-refresh on 401');
  });

  it('never logs the credential itself', () => {
    const log = vi.fn();
    const plan = planTelegramCredential('anthropic', {
      loadAnthropicCredential: () => OAUTH_TOKEN,
    });
    applyTelegramCredentialPlan(plan, {}, { log });
    expect(String(log.mock.calls[0]?.[0])).not.toContain(OAUTH_TOKEN);
  });
});

describe('planTelegramCredential — local server', () => {
  it('reads no Anthropic credential and keeps the key config loading set', () => {
    const load = vi.fn(() => API_KEY);
    const plan = planTelegramCredential('anthropic', { localBaseUrl: 'http://user:pw@127.0.0.1:9', loadAnthropicCredential: load });
    const config = { apiKey: 'local' };
    const lines: string[] = [];
    expect(applyTelegramCredentialPlan(plan, config, { log: (m) => lines.push(m) })).toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(config.apiKey).toBe('local');
    expect(lines.join('\n')).not.toContain('pw'); // a URL can carry a password
  });
});
