/**
 * Tests for per-slot provider credential application (model slots, Stage 2).
 * @module agent/session/slot-credentials.test
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  applySlotCredentials,
  applyStartupSlotCredentials,
  preSlotCredentials,
  withoutStartupSlot,
  type SlotCredentialTarget,
} from './slot-credentials.js';
import { DEFAULT_SLOT_BINDINGS, resetSlotBindings, setSlotBindings, type ModelSlots } from './model-slots.js';

function slots(over: Partial<ModelSlots>): ModelSlots {
  return {
    local: over.local ?? { id: DEFAULT_SLOT_BINDINGS.local.id },
    small: over.small ?? { id: DEFAULT_SLOT_BINDINGS.small.id },
    medium: over.medium ?? { id: DEFAULT_SLOT_BINDINGS.medium.id },
    large: over.large ?? { id: DEFAULT_SLOT_BINDINGS.large.id },
    subagent: over.subagent ?? { id: '' },
  };
}

describe('applySlotCredentials', () => {
  it('routes an OpenAI-inferred slot baseUrl to openaiBaseUrl + sets apiKey', () => {
    const config: SlotCredentialTarget = { model: 'small' };
    applySlotCredentials(
      config,
      slots({ small: { id: 'gpt-4o-mini', apiKey: 'sk-openai', baseUrl: 'http://localhost:8080/v1' } }),
    );
    expect(config.apiKey).toBe('sk-openai');
    expect(config.openaiBaseUrl).toBe('http://localhost:8080/v1');
    expect(config.baseUrl).toBeUndefined();
  });

  it('routes an Anthropic-inferred slot baseUrl to baseUrl + sets apiKey', () => {
    const config: SlotCredentialTarget = { model: 'large' };
    applySlotCredentials(
      config,
      slots({ large: { id: 'claude-opus-4-8', apiKey: 'sk-ant', baseUrl: 'http://localhost:9090' } }),
    );
    expect(config.apiKey).toBe('sk-ant');
    expect(config.baseUrl).toBe('http://localhost:9090');
    expect(config.openaiBaseUrl).toBeUndefined();
  });

  it('honors an explicit provider override for a bare id', () => {
    const config: SlotCredentialTarget = { model: 'medium' };
    applySlotCredentials(
      config,
      slots({ medium: { id: 'my-local-llama', provider: 'openai', baseUrl: 'http://x/v1', apiKey: 'k' } }),
    );
    expect(config.openaiBaseUrl).toBe('http://x/v1');
    expect(config.baseUrl).toBeUndefined();
    expect(config.apiKey).toBe('k');
  });

  it('applies apiKey without touching base urls', () => {
    const config: SlotCredentialTarget = { model: 'small' };
    applySlotCredentials(config, slots({ small: { id: 'gpt-4o-mini', apiKey: 'k' } }));
    expect(config.apiKey).toBe('k');
    expect(config.openaiBaseUrl).toBeUndefined();
    expect(config.baseUrl).toBeUndefined();
  });

  it('clears apiKey for an OpenAI slot with no per-slot key (prevents #548 global-credential leak)', () => {
    // The loadConfig gate may have written an Anthropic-shaped credential before
    // bindings were installed; an OpenAI tier must not keep it.
    const config: SlotCredentialTarget = { model: 'small', apiKey: 'sk-ant-oat01-LEAK' };
    applySlotCredentials(config, slots({ small: { id: 'gpt-4o-mini' } }));
    expect(config.apiKey).toBeUndefined();
    expect(config.openaiBaseUrl).toBeUndefined();
    expect(config.baseUrl).toBeUndefined();
  });

  it('preserves apiKey for an Anthropic cloud slot with no per-slot key', () => {
    const config: SlotCredentialTarget = { model: 'large', apiKey: 'keychain-oauth' };
    applySlotCredentials(config, slots({ large: { id: 'claude-opus-4-8' } }));
    expect(config.apiKey).toBe('keychain-oauth');
    expect(config.baseUrl).toBeUndefined();
    expect(config.openaiBaseUrl).toBeUndefined();
  });

  it('clears apiKey for an Anthropic local-shim slot (baseUrl, no key) so it uses the placeholder', () => {
    const config: SlotCredentialTarget = { model: 'large', apiKey: 'sk-ant-oat01-LEAK' };
    applySlotCredentials(
      config,
      slots({ large: { id: 'claude-opus-4-8', baseUrl: 'http://localhost:9090' } }),
    );
    expect(config.apiKey).toBeUndefined();
    expect(config.baseUrl).toBe('http://localhost:9090');
    expect(config.openaiBaseUrl).toBeUndefined();
  });

  it('is a no-op for a raw id that is not a slot alias', () => {
    const config: SlotCredentialTarget = { model: 'claude-sonnet-5' };
    applySlotCredentials(config, slots({ small: { id: 'gpt-4o-mini', apiKey: 'k' } }));
    expect(config.apiKey).toBeUndefined();
    expect(config.baseUrl).toBeUndefined();
    expect(config.openaiBaseUrl).toBeUndefined();
  });

  it('applies baseUrl and apiKey when model is a raw slot id (not a tier name)', () => {
    // Regression guard: providerForModel now uses resolveBinding (raw-id scan),
    // but applySlotCredentials previously used slotForInput which only matches
    // tier/custom names — so a raw id like 'qwen-3.8-27b' returned undefined and
    // the credential path returned early without applying the slot's credentials.
    const config: SlotCredentialTarget = { model: 'qwen-3.8-27b' };
    applySlotCredentials(
      config,
      slots({
        small: {
          id: 'qwen-3.8-27b',
          provider: 'openai',
          baseUrl: 'http://localhost:11434/v1',
          apiKey: 'qwen-key',
        },
      }),
    );
    expect(config.apiKey).toBe('qwen-key');
    expect(config.openaiBaseUrl).toBe('http://localhost:11434/v1');
    expect(config.baseUrl).toBeUndefined();
  });

  it('credential isolation: a child at the OpenAI tier does not inherit the Anthropic tier key', () => {
    // large = Anthropic (its own key); small = OpenAI (its own key). A session
    // running `small` must end up with the OpenAI key + endpoint only.
    const table = slots({
      large: { id: 'claude-opus-4-8', apiKey: 'sk-ant-oat01-PARENT' },
      small: { id: 'gpt-4o-mini', apiKey: 'sk-openai-CHILD', baseUrl: 'http://localhost:8080/v1' },
    });
    const child: SlotCredentialTarget = { model: 'small', apiKey: 'sk-ant-oat01-PARENT' }; // inherited
    applySlotCredentials(child, table);
    expect(child.apiKey).toBe('sk-openai-CHILD');
    expect(child.openaiBaseUrl).toBe('http://localhost:8080/v1');
  });

  it('credential isolation (no per-slot key): a child at the OpenAI tier drops the inherited Anthropic key', () => {
    // small = OpenAI tier with NO per-slot key. A child that inherited the
    // parent's Anthropic key (forkSubagent parentApiKey fallback) must end up
    // with it cleared, so resolveOpenAIAuth falls back to OPENAI_API_KEY.
    const table = slots({ small: { id: 'gpt-4o-mini' } });
    const child: SlotCredentialTarget = { model: 'small', apiKey: 'sk-ant-oat01-PARENT' };
    applySlotCredentials(child, table);
    expect(child.apiKey).toBeUndefined();
  });

  it('sets forceXaiApiKey for provider:xai and forceXaiOAuth for xai-oauth', () => {
    const apikey = { model: 'medium', apiKey: 'inherit-me' };
    applySlotCredentials(
      apikey,
      slots({ medium: { id: 'grok-4.5', provider: 'xai' } }),
    );
    expect(apikey.forceXaiApiKey).toBe(true);
    expect(apikey.forceXaiOAuth).toBe(false);
    expect(apikey.apiKey).toBeUndefined();

    const oauth = { model: 'medium', apiKey: 'inherit-me' };
    applySlotCredentials(
      oauth,
      slots({ medium: { id: 'grok-4.5', provider: 'xai-oauth' } }),
    );
    expect(oauth.forceXaiOAuth).toBe(true);
    expect(oauth.forceXaiApiKey).toBe(false);
  });

  it('routes xAI slot baseUrl to xaiBaseUrl not openaiBaseUrl', () => {
    const config = { model: 'medium', openaiBaseUrl: 'http://localhost:11434/v1' };
    applySlotCredentials(
      config,
      slots({ medium: { id: 'grok-4.5', provider: 'xai', baseUrl: 'https://custom.x.ai/v1' } }),
    );
    expect(config.xaiBaseUrl).toBe('https://custom.x.ai/v1');
    // Global OpenAI shim URL is left alone (XaiProvider ignores it).
    expect(config.openaiBaseUrl).toBe('http://localhost:11434/v1');
  });

  it('sets forceChatgptOAuth + clears apiKey for a chatgpt-oauth slot', () => {
    // A `provider: 'chatgpt-oauth'` tier routes openai-compatible (so an
    // inherited key is cleared) AND flags forceChatgptOAuth, so resolveOpenAIAuth
    // selects the ChatGPT-subscription token regardless of OPENAI_API_KEY.
    const config: SlotCredentialTarget = { model: 'medium', apiKey: 'sk-should-be-cleared' };
    applySlotCredentials(config, slots({ medium: { id: 'gpt-5.6', provider: 'chatgpt-oauth' } }));
    expect(config.forceChatgptOAuth).toBe(true);
    expect(config.apiKey).toBeUndefined();
    expect(config.baseUrl).toBeUndefined();
  });

  it('clears forceChatgptOAuth when switching to a non-chatgpt (keyed OpenAI) slot', () => {
    // resolveInner spreads a shared baseConfig for every /model target, so a
    // config that started on a chatgpt-oauth slot carries forceChatgptOAuth:true.
    // Switching to a keyed OpenAI slot must clear it, else resolveOpenAIAuth
    // ignores the tier key and keeps using the ChatGPT token (#548).
    const config: SlotCredentialTarget = { model: 'small', forceChatgptOAuth: true };
    applySlotCredentials(
      config,
      slots({ small: { id: 'gpt-4o-mini', provider: 'openai', apiKey: 'sk-openai' } }),
    );
    expect(config.forceChatgptOAuth).toBe(false);
    expect(config.apiKey).toBe('sk-openai');
  });

  it('clears an inherited forceChatgptOAuth for a raw id that is not a slot', () => {
    // A /model switch to a raw id (no slot) must not keep forcing ChatGPT OAuth
    // inherited from a chatgpt-oauth startup slot.
    const config: SlotCredentialTarget = { model: 'claude-sonnet-5', forceChatgptOAuth: true };
    applySlotCredentials(
      config,
      slots({ medium: { id: 'gpt-5.6', provider: 'chatgpt-oauth' } }),
    );
    expect(config.forceChatgptOAuth).toBe(false);
  });
});

describe('applyStartupSlotCredentials', () => {
  afterEach(() => resetSlotBindings());

  it('remembers the OpenAI-compatible endpoint the slot overwrote, through copies and re-runs', () => {
    setSlotBindings(slots({ small: { id: 'gpt-4o-mini', baseUrl: 'http://localhost:8080/v1' } }));
    const config: SlotCredentialTarget = { model: 'small', apiKey: 'sk-ant-global', openaiBaseUrl: 'http://global/v1' };
    applyStartupSlotCredentials(config);
    const copy = { ...config };
    applyStartupSlotCredentials(copy);
    expect(copy.openaiBaseUrl).toBe('http://localhost:8080/v1');
    expect(preSlotCredentials(copy)).toEqual({
      baseUrl: undefined,
      openaiBaseUrl: 'http://global/v1',
      apiKey: undefined, // an Anthropic key must not come back for an OpenAI-family switch
    });
  });

  it('withoutStartupSlot lets the next credentials win, including a deliberately absent key', () => {
    // The subagent model fallback: an Anthropic child re-run on an OpenAI parent.
    setSlotBindings(slots({ medium: { id: 'claude-sonnet-4-6', baseUrl: 'http://child' } }));
    const child = { model: 'medium', apiKey: 'sk-ant-global' };
    applyStartupSlotCredentials(child);
    const retry: SlotCredentialTarget = { ...withoutStartupSlot(child), model: 'gpt-5.5' };
    delete retry.apiKey;
    applyStartupSlotCredentials(retry);
    expect(retry.apiKey).toBeUndefined();
    expect(retry.baseUrl).toBeUndefined();
    expect(preSlotCredentials(retry).apiKey).toBeUndefined();
  });

  it('goes back to the session key when the slot names the URL the session already had', () => {
    setSlotBindings(slots({ large: { id: 'claude-opus-4-8', baseUrl: 'http://local' } }));
    const config: SlotCredentialTarget = { model: 'large', baseUrl: 'http://local', apiKey: 'local' };
    applyStartupSlotCredentials(config);
    expect(preSlotCredentials(config)).toMatchObject({ baseUrl: 'http://local', apiKey: 'local' });
  });

  it('keeps a key-only slot key when the session has an unrelated xAI endpoint', () => {
    setSlotBindings(slots({ large: { id: 'claude-opus-4-8', apiKey: 'sk-slot' } }));
    const config: SlotCredentialTarget = { model: 'large', xaiBaseUrl: 'http://xai' };
    applyStartupSlotCredentials(config);
    expect(preSlotCredentials(config).apiKey).toBe('sk-slot');
  });

  it('drops an xAI slot key together with its endpoint', () => {
    setSlotBindings(slots({ small: { id: 'grok-4.5', provider: 'xai', apiKey: 'xai-slot', baseUrl: 'http://xai-proxy' } }));
    const config: SlotCredentialTarget = { model: 'small' };
    applyStartupSlotCredentials(config);
    expect(config).toMatchObject({ apiKey: 'xai-slot', xaiBaseUrl: 'http://xai-proxy' });
    expect(preSlotCredentials(config)).toMatchObject({ apiKey: undefined, xaiBaseUrl: undefined });
  });

  it('drops the slot key when the slot is rebound before a re-run', () => {
    setSlotBindings(slots({ large: { id: 'claude-opus-4-8', apiKey: 'sk-slot', baseUrl: 'http://slot' } }));
    const config: SlotCredentialTarget = { model: 'large', apiKey: 'sk-ant-global' };
    applyStartupSlotCredentials(config);
    setSlotBindings(slots({}));
    applyStartupSlotCredentials(config);
    expect(config.apiKey).toBe('sk-ant-global');
    expect(config.baseUrl).toBeUndefined();
  });

  it('keeps the session key when the slot left it alone', () => {
    setSlotBindings(slots({}));
    const config: SlotCredentialTarget = { model: 'large', apiKey: 'sk-ant-global' };
    applyStartupSlotCredentials(config);
    expect(preSlotCredentials(config).apiKey).toBe('sk-ant-global');
  });
});
