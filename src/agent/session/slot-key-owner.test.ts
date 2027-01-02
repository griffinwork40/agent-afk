import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeSlotBindings, resetSlotBindings, setSlotBindings, type ModelSlotBinding } from './model-slots.js';
import { slotKeyIsForeign } from './slot-key-owner.js';
import { applySlotCredentials, applyStartupSlotCredentials, type SlotCredentialTarget } from './slot-credentials.js';
import { resolveInner } from '../providers/router/provider-router.resolve.js';
import type { AgentConfig } from '../types.js';
import type { ModelProvider } from '../provider.js';

beforeEach(() => { for (const name of ['AFK_OPENAI_BASE_URL', 'OPENAI_BASE_URL', 'AFK_LOCAL_BASE_URL']) vi.stubEnv(name, ''); });
afterEach(() => { resetSlotBindings(); vi.unstubAllEnvs(); });

const URL = 'http://127.0.0.1:9/x';
it.each<[string, string, ModelSlotBinding, boolean]>([
  ['anthropic', 'explicit OpenAI slot', { id: 'gpt-4o', provider: 'openai', apiKey: 'K', baseUrl: URL }, true],
  ['anthropic', 'keyed GPT id without an endpoint', { id: 'gpt-4o', apiKey: 'K' }, true],
  ['openai', 'explicit Anthropic slot', { id: 'claude-haiku-5-5', provider: 'anthropic', apiKey: 'K' }, true],
  ['anthropic', 'keyed shim on its own endpoint', { id: 'llama3', apiKey: 'K', baseUrl: URL }, false],
  ['anthropic', 'matching slot', { id: 'claude-haiku-5-5', provider: 'anthropic', apiKey: 'K' }, false],
  ['', 'no pin: the slot provider wins', { id: 'gpt-4o', provider: 'openai', apiKey: 'K' }, false],
  ['', 'no pin: xai-oauth and xai are one family', { id: 'grok-4.5', provider: 'xai-oauth' }, false],
])('AFK_PROVIDER=%j, %s', (pin, _name, slot, foreign) => {
  vi.stubEnv('AFK_PROVIDER', pin);
  setSlotBindings({ ...computeSlotBindings(), medium: slot });
  expect(slotKeyIsForeign('medium')).toBe(foreign);
});

it.each([
  ['openai', 'AFK_OPENAI_BASE_URL', 'claude-haiku-5-5', false],
  ['anthropic', 'AFK_LOCAL_BASE_URL', 'gpt-4o', false],
  // The other provider's gateway is not where the key would go.
  ['anthropic', 'AFK_OPENAI_BASE_URL', 'gpt-4o', true],
  ['openai', 'AFK_LOCAL_BASE_URL', 'claude-haiku-5-5', true],
])('AFK_PROVIDER=%s with %s and a keyed %s: foreign=%s', (pin, gateway, id, foreign) => {
  vi.stubEnv('AFK_PROVIDER', pin);
  vi.stubEnv(gateway, URL);
  setSlotBindings({ ...computeSlotBindings(), medium: { id, apiKey: 'K' } });
  expect(slotKeyIsForeign('medium')).toBe(foreign);
  setSlotBindings({ ...computeSlotBindings(), medium: { id, apiKey: 'K', baseUrl: URL } });
  expect(slotKeyIsForeign('medium')).toBe(false); // the tier's own endpoint always exempts it
});

it('a session, child or not, never receives a foreign slot key', () => {
  vi.stubEnv('AFK_PROVIDER', 'anthropic');
  setSlotBindings({ ...computeSlotBindings(), small: { id: 'gpt-4o-mini', apiKey: 'OPENAI-KEY' } });
  const child: SlotCredentialTarget = { model: 'small', apiKey: 'ANTHROPIC-KEY' };
  applySlotCredentials(child);
  expect(child.apiKey).toBeUndefined();
  vi.stubEnv('AFK_PROVIDER', '');
  applySlotCredentials(child);
  expect(child.apiKey).toBe('OPENAI-KEY');
});

it.each([
  ['openai', 'AFK_OPENAI_BASE_URL', 'claude-haiku-5-5', 'anthropic', false],
  ['anthropic', 'AFK_LOCAL_BASE_URL', 'gpt-4o', 'openai', false],
  ['anthropic', '', 'gpt-4o', 'openai', true], // no gateway: the prompt itself would go to the wrong provider
] as const)('AFK_PROVIDER=%s with %j and a keyless %s slot that names %s: foreign=%s', (pin, gateway, id, provider, foreign) => {
  vi.stubEnv('AFK_PROVIDER', pin);
  if (gateway) vi.stubEnv(gateway, URL);
  setSlotBindings({ ...computeSlotBindings(), medium: { id, provider } });
  expect(slotKeyIsForeign('medium')).toBe(foreign);
});

describe('--provider beats AFK_PROVIDER when the slot key is checked', () => {
  const fake = (name: string): ModelProvider => ({ name }) as unknown as ModelProvider;
  beforeEach(() => {
    vi.stubEnv('AFK_PROVIDER', 'anthropic');
    setSlotBindings({ ...computeSlotBindings(), medium: { id: 'gpt-4o', provider: 'openai', baseUrl: URL, apiKey: 'K' } });
  });

  it.each([['openai-compatible', 'K'], ['anthropic', undefined]])('a session built with the %s provider starts with key %s', (name, key) => {
    const config: AgentConfig = { model: 'medium', apiKey: 'AMBIENT', provider: fake(name) };
    applyStartupSlotCredentials(config as never);
    expect(config.apiKey).toBe(key);
  });

  it.each([['openai-compatible', 'K'], ['anthropic', undefined]])('the router, resolving to the %s provider, uses key %s', (name, key) => {
    const { innerConfig } = resolveInner({ model: 'claude-haiku-5-5' } as AgentConfig, 'anthropic', 'medium', {
      resolveProvider: () => fake(name), resolveApiKey: () => 'AMBIENT', providerNameForModel: () => name,
    } as never);
    expect(innerConfig.apiKey).toBe(key);
  });
});

it('a provider\'s own API in AFK_OPENAI_BASE_URL is not a gateway', () => {
  vi.stubEnv('AFK_PROVIDER', 'openai');
  vi.stubEnv('AFK_OPENAI_BASE_URL', 'https://api.openai.com/v1');
  setSlotBindings({ ...computeSlotBindings(), medium: { id: 'claude-haiku-5-5', provider: 'anthropic' } });
  expect(slotKeyIsForeign('medium')).toBe(true);
});

it('OPENAI_BASE_URL, read by the SDK itself, counts as the OpenAI gateway', () => {
  vi.stubEnv('AFK_PROVIDER', '');
  vi.stubEnv('OPENAI_BASE_URL', URL);
  setSlotBindings({ ...computeSlotBindings(), medium: { id: 'claude-custom', apiKey: 'K' } });
  const target: SlotCredentialTarget = { model: 'medium' };
  applySlotCredentials(target, undefined, 'openai-compatible');
  expect(target.apiKey).toBe('K');
});

// The global key was resolved for the provider the id or AFK_PROVIDER names.
describe('a keyless slot that names another vendor than the running provider', () => {
  const anthropic = { name: 'anthropic' } as unknown as ModelProvider;
  it.each([
    ['openai', 'claude-opus-5-5'], // AFK_PROVIDER=openai afk i --provider anthropic
    ['', 'gpt-4o'],
    ['', 'grok-4'],
  ])('AFK_PROVIDER=%j, slot %s: that vendor\'s key never reaches Anthropic', (pin, id) => {
    vi.stubEnv('AFK_PROVIDER', pin);
    setSlotBindings({ ...computeSlotBindings(), medium: { id } });
    const { innerConfig } = resolveInner({ model: 'claude-haiku-5-5' } as AgentConfig, 'anthropic', 'medium', {
      resolveProvider: () => anthropic, resolveApiKey: () => 'OTHER-VENDOR', providerNameForModel: () => 'anthropic',
    } as never);
    expect(innerConfig.apiKey).toBeUndefined();
    const config: AgentConfig = { model: 'medium', apiKey: 'OTHER-VENDOR', provider: anthropic };
    applyStartupSlotCredentials(config as never);
    expect(config.apiKey).toBeUndefined();
  });
});
