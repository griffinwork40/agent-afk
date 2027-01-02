/** The model-fallback retry runs a real session; the sibling test file mocks it. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../types.js';
import type { EndpointKeys } from '../auth/endpoint-keys.js';
import { computeSlotBindings, resetSlotBindings, setSlotBindings, type ModelSlotBinding } from '../session/model-slots.js';
import { applyStartupSlotCredentials } from '../session/slot-credentials.js';
import { buildForkModelFallback } from './fork-model-fallback.js';

afterEach(() => { resetSlotBindings(); vi.unstubAllEnvs(); });

/** Re-runs a used child config on `toModel` through a real session; returns what the provider got. */
async function retryConfig(slot: ModelSlotBinding, childKey: string | undefined, toModel: string, parent: {
  apiKey?: string; baseUrl?: string; endpointKeys?: EndpointKeys; provider: 'anthropic' | 'openai-compatible';
}): Promise<AgentConfig> {
  setSlotBindings({ ...computeSlotBindings(), medium: slot });
  const queries: AgentConfig[] = [];
  const provider = {
    name: parent.provider,
    query: ({ config }: { config: AgentConfig }) => {
      queries.push(config);
      return {
        async *[Symbol.asyncIterator]() { /* no events */ },
        interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, close: async () => {},
      };
    },
  };
  const childConfig = { model: 'medium', provider, ...(childKey !== undefined ? { apiKey: childKey } : {}) } as unknown as AgentConfig;
  applyStartupSlotCredentials(childConfig); // what the child's own session did
  const fallback = buildForkModelFallback({
    options: { config: childConfig, parent: {}, modelFallback: { model: toModel, buildProvider: () => provider } } as never,
    childConfig,
    id: 'child',
    parentApiKey: parent.apiKey,
    parentBaseUrl: parent.baseUrl,
    endpointKeys: parent.endpointKeys,
    parentProvider: parent.provider,
    workspaceStore: undefined,
  });
  const session = fallback!.createSession();
  await session.close();
  return queries[0]!;
}

beforeEach(() => {
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY']) vi.stubEnv(name, '');
});

it('an Anthropic parent gets its own endpoint and key back, not the child slot values', async () => {
  const config = await retryConfig(
    { id: 'gpt-5.5', apiKey: 'FAKE-CHILD', baseUrl: 'http://child' }, undefined, 'sonnet',
    { apiKey: 'sk-ant-api03-FAKE-PARENT', baseUrl: 'http://parent-gateway', provider: 'anthropic' },
  );
  expect(config).toMatchObject({ baseUrl: 'http://parent-gateway', apiKey: 'sk-ant-api03-FAKE-PARENT' });
  expect(config.openaiBaseUrl).toBeUndefined();
});

it('an OpenAI parent never receives the Anthropic key the child slot had cleared', async () => {
  const config = await retryConfig(
    { id: 'claude-sonnet-4-6', baseUrl: 'http://child' }, 'sk-ant-api03-FAKE-GLOBAL', 'gpt-5.5',
    { provider: 'openai-compatible' },
  );
  expect(config.apiKey ?? '').not.toContain('sk-ant');
  expect(config.baseUrl).toBeUndefined();
});

it('only a session bound to its own endpoint keeps the ambient Anthropic key away from it', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'SYNTHETIC-AMBIENT');
  const slot: ModelSlotBinding = { id: 'claude-haiku-5-5' };
  const baseUrl = 'http://session-endpoint';
  const hosted = await retryConfig(slot, undefined, 'sonnet', { baseUrl, endpointKeys: { baseUrl, resolve: () => undefined }, provider: 'anthropic' });
  expect(hosted).toMatchObject({ baseUrl });
  expect(hosted.apiKey).toBeUndefined();
  expect(await retryConfig(slot, undefined, 'sonnet', { baseUrl, provider: 'anthropic' })).toMatchObject({ baseUrl, apiKey: 'SYNTHETIC-AMBIENT' });
});
