/**
 * Contract tests for the canonical provider id vocabulary: `normalizeProviderId`
 * is the one alias table, routing returns only canonical ids, and the legacy
 * `anthropic-direct` / `openai-codex` names keep working as INPUT.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeProviderId, PROVIDER_NAMES_HELP, type ProviderId } from './provider-id.js';
import { providerForModel, resolveProvider } from './index.js';
import { AnthropicDirectProvider } from './anthropic-direct/index.js';
import { OpenAICompatibleProvider } from './openai-compatible/index.js';

describe('normalizeProviderId (the one alias table)', () => {
  it.each<[string, ProviderId]>([
    ['anthropic', 'anthropic'],
    ['anthropic-direct', 'anthropic'],
    ['ANTHROPIC-DIRECT', 'anthropic'],
    ['  Anthropic  ', 'anthropic'],
    ['openai', 'openai-compatible'],
    ['openai-compatible', 'openai-compatible'],
    ['openai-codex', 'openai-compatible'],
    ['xai', 'xai'],
    ['xai-oauth', 'xai-oauth'],
    ['xai_oauth', 'xai-oauth'],
  ])('%j → %s', (input, expected) => {
    expect(normalizeProviderId(input)).toBe(expected);
  });

  it.each([undefined, '', '   ', 'bogus', 'claude', 'toString', '__proto__', 'chatgpt-oauth'])(
    'unknown input %j → undefined',
    (input) => {
      expect(normalizeProviderId(input)).toBeUndefined();
    },
  );

  it('help text lists the canonical name first and still names the aliases', () => {
    expect(PROVIDER_NAMES_HELP.startsWith('anthropic,')).toBe(true);
    expect(PROVIDER_NAMES_HELP).toContain('anthropic-direct');
    expect(PROVIDER_NAMES_HELP).toContain('openai-codex');
  });
});

describe('providerForModel returns canonical ids', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("routes Claude models to 'anthropic'", () => {
    vi.stubEnv('AFK_PROVIDER', '');
    vi.stubEnv('AFK_OPENAI_BASE_URL', '');
    expect(providerForModel('opus')).toBe('anthropic');
    expect(providerForModel('claude-sonnet-4-6')).toBe('anthropic');
    expect(providerForModel(undefined)).toBe('anthropic');
  });

  it("collapses explicit legacy aliases to the canonical id", () => {
    expect(providerForModel('gpt-4o', { explicit: 'anthropic-direct' })).toBe('anthropic');
    expect(providerForModel('gpt-4o', { explicit: 'Anthropic-Direct' })).toBe('anthropic');
    expect(providerForModel('opus', { explicit: 'openai-codex' })).toBe('openai-compatible');
  });

  it('AFK_PROVIDER=anthropic-direct still routes Claude (and forces Anthropic) correctly', () => {
    vi.stubEnv('AFK_PROVIDER', 'anthropic-direct');
    vi.stubEnv('AFK_OPENAI_BASE_URL', 'http://localhost:1234/v1');
    expect(providerForModel('opus')).toBe('anthropic');
    expect(providerForModel('gpt-4o')).toBe('anthropic');
    expect(resolveProvider('opus')).toBeInstanceOf(AnthropicDirectProvider);
  });

  it('AFK_PROVIDER=openai-codex still resolves the OpenAI-compatible provider', () => {
    vi.stubEnv('AFK_PROVIDER', 'openai-codex');
    expect(providerForModel('gpt-4o')).toBe('openai-compatible');
    expect(resolveProvider('gpt-4o')).toBeInstanceOf(OpenAICompatibleProvider);
  });

  it("the Anthropic provider instance reports the canonical id as its name", () => {
    expect(new AnthropicDirectProvider().name).toBe('anthropic');
  });
});
