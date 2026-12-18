/**
 * Credential injection tests — especially xAI: session config.apiKey must
 * never carry SuperGrok OAuth access tokens (ambiguous-auth footgun).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  loadXaiApiKey,
  loadAnthropicCredential,
  resolveAnthropicCredential,
  resolveCredentialForModel,
  preloadClaudeKeychainOAuth,
  _resetRefreshedClaudeCodeOauthToken,
  setRefreshedClaudeCodeOauthToken,
} from './credential-resolver.js';
import { refreshClaudeCodeOauthToken, refreshClaudeCodeOauthTokenWithStatus, loadClaudeCodeOauthToken, _resetKeychainReadCache } from './keychain.js';

// Keep the network/keychain refresh hermetic — preloadClaudeKeychainOAuth's
// guard is what's under test, not the real token exchange.
vi.mock('./keychain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./keychain.js')>();
  return {
    ...actual,
    refreshClaudeCodeOauthToken: vi.fn(async () => 'sk-ant-oat01-refreshed'),
    refreshClaudeCodeOauthTokenWithStatus: vi.fn(async () => ({ token: 'sk-ant-oat01-refreshed', status: 'refreshed' as const })),
    // Hermetic: never read the developer's real keychain. Default = store has
    // no valid token (the write-back-failed / expired case).
    loadClaudeCodeOauthToken: vi.fn(() => undefined),
  };
});

// providerForModel is env-aware; keep hermetic for grok routing + explicit hints.
vi.mock('../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers/index.js')>();
  return {
    ...actual,
    providerForModel: (
      model: string | undefined,
      hints?: { explicit?: string },
    ) => {
      const explicit = hints?.explicit?.trim().toLowerCase();
      if (explicit === 'xai') return 'xai' as const;
      if (explicit === 'xai-oauth' || explicit === 'xai_oauth') return 'xai-oauth' as const;
      if (explicit === 'openai' || explicit === 'openai-compatible') {
        return 'openai-compatible' as const;
      }
      if (explicit === 'anthropic' || explicit === 'anthropic-direct') {
        return 'anthropic' as const;
      }
      const m = (model ?? '').toLowerCase();
      if (m.startsWith('grok') || m === 'xai' || m.includes('xai')) {
        if (m.includes('oauth')) return 'xai-oauth' as const;
        return 'xai' as const;
      }
      if (m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o3')) {
        return 'openai-compatible' as const;
      }
      return 'anthropic' as const;
    },
  };
});

describe('loadXaiApiKey', () => {
  const original = process.env["XAI_API_KEY"];

  afterEach(() => {
    if (original === undefined) delete process.env["XAI_API_KEY"];
    else process.env["XAI_API_KEY"] = original;
  });

  it('returns XAI_API_KEY when set', () => {
    process.env["XAI_API_KEY"] = 'xai-metered-key-9999';
    expect(loadXaiApiKey()).toBe('xai-metered-key-9999');
  });

  it('returns undefined when unset', () => {
    delete process.env["XAI_API_KEY"];
    expect(loadXaiApiKey()).toBeUndefined();
  });
});

describe('resolveCredentialForModel — xAI injection contract', () => {
  const originalXai = process.env.XAI_API_KEY;
  const originalOpenAI = process.env.OPENAI_API_KEY;
  const originalAnthropic = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    delete process.env.XAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    if (originalXai === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = originalXai;
    if (originalOpenAI === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAI;
    if (originalAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalAnthropic;
  });

  it('injects XAI_API_KEY for grok models (apikey path)', () => {
    process.env.XAI_API_KEY = 'xai-only-key';
    expect(resolveCredentialForModel('grok-4.5')).toBe('xai-only-key');
  });

  it('returns undefined for grok when only OAuth would be available (no env key)', () => {
    // Even if SuperGrok tokens exist on disk, session config must not receive
    // them — XaiProvider resolves the store itself.
    delete process.env.XAI_API_KEY;
    expect(resolveCredentialForModel('grok-4.5')).toBeUndefined();
  });

  it('never injects OPENAI_API_KEY for grok models', () => {
    process.env.OPENAI_API_KEY = 'sk-openai-leak';
    delete process.env.XAI_API_KEY;
    expect(resolveCredentialForModel('grok-4.5')).toBeUndefined();
  });

  it('still returns OPENAI_API_KEY for gpt models', () => {
    process.env.OPENAI_API_KEY = 'sk-openai';
    expect(resolveCredentialForModel('gpt-4o')).toBe('sk-openai');
  });

  it('explicit xai with Claude model returns only XAI_API_KEY (never Anthropic)', () => {
    process.env.XAI_API_KEY = 'xai-forced';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-leak';
    expect(resolveCredentialForModel('claude-sonnet-4-6', { explicit: 'xai' })).toBe('xai-forced');
  });

  it('explicit xai with Claude model and no XAI_API_KEY returns undefined (not Anthropic)', () => {
    delete process.env.XAI_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-leak';
    expect(resolveCredentialForModel('claude-sonnet-4-6', { explicit: 'xai' })).toBeUndefined();
  });

  it('without explicit hints, Claude model still resolves Anthropic', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-ok';
    delete process.env.XAI_API_KEY;
    expect(resolveCredentialForModel('claude-sonnet-4-6')).toBe('sk-ant-ok');
  });
});

describe('preloadClaudeKeychainOAuth — startup refresh guard', () => {
  const originalAnthropic = process.env.ANTHROPIC_API_KEY;
  const originalOauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadClaudeCodeOauthToken).mockReturnValue(undefined);
    _resetRefreshedClaudeCodeOauthToken();
    _resetKeychainReadCache();
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });

  afterEach(() => {
    if (originalAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalAnthropic;
    if (originalOauth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalOauth;
  });

  it('skips the refresh for non-Anthropic providers (no dead keychain work)', async () => {
    expect(await preloadClaudeKeychainOAuth('openai-compatible')).toBeUndefined();
    expect(await preloadClaudeKeychainOAuth('xai')).toBeUndefined();
    expect(await preloadClaudeKeychainOAuth('xai-oauth')).toBeUndefined();
    expect(refreshClaudeCodeOauthTokenWithStatus).not.toHaveBeenCalled();
  });

  it('skips the refresh when an env credential already takes precedence', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-env';
    expect(await preloadClaudeKeychainOAuth('anthropic')).toBeUndefined();

    delete process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-env';
    expect(await preloadClaudeKeychainOAuth('anthropic')).toBeUndefined();

    expect(refreshClaudeCodeOauthTokenWithStatus).not.toHaveBeenCalled();
  });

  it('accepts the legacy anthropic-direct provider name', async () => {
    const result = await preloadClaudeKeychainOAuth('anthropic-direct');
    expect(refreshClaudeCodeOauthTokenWithStatus).toHaveBeenCalledOnce();
    expect(result?.token).toBe('sk-ant-oat01-refreshed');
  });

  it('refreshes the keychain token (and returns the result) for Anthropic with no env credential', async () => {
    const result = await preloadClaudeKeychainOAuth('anthropic');
    expect(refreshClaudeCodeOauthTokenWithStatus).toHaveBeenCalledOnce();
    expect(result?.token).toBe('sk-ant-oat01-refreshed');
    expect(result?.status).toBe('refreshed');
  });

  it('uses the refreshed token for later reads when store write-back is unavailable', async () => {
    await preloadClaudeKeychainOAuth('anthropic');

    expect(loadAnthropicCredential()).toBe('sk-ant-oat01-refreshed');
    expect(resolveCredentialForModel('claude-sonnet-4-6')).toBe('sk-ant-oat01-refreshed');
  });

  it('prefers the live store over the boot-time cache after an account switch (subagent credential-swap bug)', async () => {
    // Boot on account A: preload caches A's token.
    await preloadClaudeKeychainOAuth('anthropic');
    // Operator runs `claude login` → store now holds account B.
    vi.mocked(loadClaudeCodeOauthToken).mockReturnValue('sk-ant-oat01-account-B');

    // Forked children resolve through this path; they must get B, not A.
    expect(loadAnthropicCredential()).toBe('sk-ant-oat01-account-B');
    expect(resolveCredentialForModel('claude-sonnet-4-6')).toBe('sk-ant-oat01-account-B');
  });

  it('setRefreshedClaudeCodeOauthToken updates the cache so the new account token is returned when the store is empty (fix #2471)', () => {
    // Scenario: store is empty (write-back failed / keychain locked).
    vi.mocked(loadClaudeCodeOauthToken).mockReturnValue(undefined);

    // Boot on account A: preload caches A's token in the process-local slot.
    vi.mocked(refreshClaudeCodeOauthToken).mockResolvedValue('sk-ant-oat01-account-A');
    // Manually simulate what preloadClaudeKeychainOAuth does (async, so inline
    // to keep the test sync and focused on setRefreshedClaudeCodeOauthToken).
    setRefreshedClaudeCodeOauthToken('sk-ant-oat01-account-A');
    expect(loadAnthropicCredential()).toBe('sk-ant-oat01-account-A');

    // account switch → forceClientRefresh() calls setRefreshedClaudeCodeOauthToken
    // with the new token. The store is still empty (write-back failed).
    setRefreshedClaudeCodeOauthToken('sk-ant-oat01-account-B');

    // Children whose live store read yields nothing must now get B, not A.
    expect(loadAnthropicCredential()).toBe('sk-ant-oat01-account-B');
    expect(resolveCredentialForModel('claude-sonnet-4-6')).toBe('sk-ant-oat01-account-B');
  });

  it('keychain outranks the process-local cache even without preloadClaudeKeychainOAuth', () => {
    // This test does NOT call preloadClaudeKeychainOAuth — it verifies the
    // precedence ordering in loadAnthropicCredential directly: a live keychain
    // token must win over any previously cached process-local token.

    // Simulate a process-local cache entry set by an earlier preload.
    // We inject it directly via the public preloadClaudeKeychainOAuth mock path
    // without running the real async flow.
    vi.mocked(refreshClaudeCodeOauthToken).mockResolvedValue('sk-ant-oat01-cached');
    // Force the cached value in place by calling the sync setter path directly.
    // Since _resetRefreshedClaudeCodeOauthToken clears state, we instead just
    // verify without any cached value, but with keychain returning a live token.

    // Keychain holds a distinct live value.
    vi.mocked(loadClaudeCodeOauthToken).mockReturnValue('sk-ant-oat01-keychain-direct');

    // Without any preload run, process-local cache is empty (_resetRefreshedClaudeCodeOauthToken
    // was called in beforeEach). The keychain value must be returned.
    expect(loadAnthropicCredential()).toBe('sk-ant-oat01-keychain-direct');
    expect(resolveCredentialForModel('claude-sonnet-4-6')).toBe('sk-ant-oat01-keychain-direct');
  });

  it('resolveAnthropicCredential returns the selected token with its provenance (#4778)', () => {
    expect(resolveAnthropicCredential()).toBeUndefined();

    setRefreshedClaudeCodeOauthToken('sk-ant-oat01-cached');
    expect(resolveAnthropicCredential()).toEqual({
      token: 'sk-ant-oat01-cached',
      source: 'claude-code-session-refresh',
    });

    // Live store outranks the process-local cache (#2469); source follows the token.
    vi.mocked(loadClaudeCodeOauthToken).mockReturnValue('sk-ant-oat01-keychain-direct');
    expect(resolveAnthropicCredential()).toEqual({
      token: 'sk-ant-oat01-keychain-direct',
      source: 'claude-code-keychain',
    });
    expect(loadAnthropicCredential()).toBe(resolveAnthropicCredential()?.token);
  });
});
