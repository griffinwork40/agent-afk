import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computeSlotBindings, resetSlotBindings, setSlotBindings, type ModelSlotBinding } from './model-slots.js';
import { slotKeyIsForeign, type SessionEndpoints } from './slot-key-owner.js';

beforeEach(() => { for (const name of ['AFK_OPENAI_BASE_URL', 'OPENAI_BASE_URL', 'AFK_LOCAL_BASE_URL']) vi.stubEnv(name, ''); });
afterEach(() => { resetSlotBindings(); vi.unstubAllEnvs(); });

const URL = 'http://127.0.0.1:9/x';
const NONE: SessionEndpoints = { baseUrl: undefined, openaiBaseUrl: undefined };
const foreign = (pin: string, slot: ModelSlotBinding, endpoints: Partial<SessionEndpoints> = {}): boolean => {
  vi.stubEnv('AFK_PROVIDER', pin);
  setSlotBindings({ ...computeSlotBindings(), medium: slot });
  return slotKeyIsForeign('medium', { ...NONE, ...endpoints });
};

it.each<[string, string, ModelSlotBinding, boolean]>([
  ['anthropic', 'explicit OpenAI slot', { id: 'gpt-4o', provider: 'openai', apiKey: 'K', baseUrl: URL }, true],
  ['anthropic', 'keyed GPT id without an endpoint', { id: 'gpt-4o', apiKey: 'K' }, true],
  ['openai', 'keyed Claude id without an endpoint', { id: 'claude-haiku-5-5', apiKey: 'K' }, true],
  ['openai', 'explicit Anthropic slot', { id: 'claude-haiku-5-5', provider: 'anthropic', apiKey: 'K' }, true],
  ['anthropic', 'keyed shim on its own endpoint', { id: 'llama3', apiKey: 'K', baseUrl: URL }, false],
  ['anthropic', 'matching slot', { id: 'claude-haiku-5-5', provider: 'anthropic', apiKey: 'K' }, false],
  ['', 'no pin: the slot provider wins', { id: 'gpt-4o', provider: 'openai', apiKey: 'K' }, false],
  ['', 'no pin: xai-oauth and xai are one family', { id: 'grok-4.5', provider: 'xai-oauth' }, false],
])('AFK_PROVIDER=%j, %s', (pin, _name, slot, expected) => {
  expect(foreign(pin, slot)).toBe(expected);
});

it.each(['ft:gpt-4o-mini:acme::x', 'chatgpt-4o-latest', 'llama3'])('%s: an id no rule recognizes has no known owner', (id) => {
  for (const pin of ['openai', 'anthropic', '']) {
    for (const afkOpenaiBaseUrl of ['', URL]) {
      vi.stubEnv('AFK_OPENAI_BASE_URL', afkOpenaiBaseUrl); // changes how an unrecognized id is routed
      expect(foreign(pin, { id, apiKey: 'K' }), `${pin} ${afkOpenaiBaseUrl}`).toBe(false);
    }
  }
});

it.each<[string, Partial<SessionEndpoints>, string, boolean]>([
  ['openai', { openaiBaseUrl: URL }, 'claude-haiku-5-5', false],
  ['anthropic', { baseUrl: URL }, 'gpt-4o', false],
  // The other provider's gateway is not where the key would go.
  ['anthropic', { openaiBaseUrl: URL }, 'gpt-4o', true],
  ['openai', { baseUrl: URL }, 'claude-haiku-5-5', true],
])('AFK_PROVIDER=%s with %j and a keyed %s: foreign=%s', (pin, endpoints, id, expected) => {
  expect(foreign(pin, { id, apiKey: 'K' }, endpoints)).toBe(expected);
  expect(foreign(pin, { id, apiKey: 'K', baseUrl: URL }, endpoints)).toBe(false); // the tier's own endpoint always exempts it
});

it.each<[string, Partial<SessionEndpoints>, string, string, boolean]>([
  ['openai', { openaiBaseUrl: URL }, 'claude-haiku-5-5', 'anthropic', false],
  ['anthropic', { baseUrl: URL }, 'gpt-4o', 'openai', false],
  ['anthropic', {}, 'gpt-4o', 'openai', true], // no gateway: the prompt itself would go to the wrong provider
])('AFK_PROVIDER=%s with %j and a keyless %s slot that names %s: foreign=%s', (pin, endpoints, id, provider, expected) => {
  expect(foreign(pin, { id, provider: provider as never }, endpoints)).toBe(expected);
});

it('a provider\'s own API is not a gateway, and a configured endpoint the session does not use is not one either', () => {
  const slot: ModelSlotBinding = { id: 'claude-haiku-5-5', apiKey: 'K' };
  expect(foreign('openai', slot, { openaiBaseUrl: 'https://api.openai.com/v1' })).toBe(true);
  vi.stubEnv('AFK_OPENAI_BASE_URL', URL);
  expect(foreign('openai', slot)).toBe(true);
});

it('OPENAI_BASE_URL, read by the SDK itself, counts as the OpenAI gateway', () => {
  vi.stubEnv('OPENAI_BASE_URL', URL);
  expect(foreign('openai', { id: 'claude-custom', apiKey: 'K' })).toBe(false);
});
