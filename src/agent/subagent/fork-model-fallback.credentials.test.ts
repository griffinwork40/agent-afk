/** The model-fallback retry runs a real session; the sibling test file mocks it. */
import { afterEach, expect, it } from 'vitest';
import type { AgentConfig } from '../types.js';
import { computeSlotBindings, resetSlotBindings, setSlotBindings } from '../session/model-slots.js';
import { applyStartupSlotCredentials } from '../session/slot-credentials.js';
import { buildForkModelFallback } from './fork-model-fallback.js';

afterEach(() => resetSlotBindings());

it('the retry reaches the provider with the parent endpoint and key after the child session ran', async () => {
  const base = computeSlotBindings();
  setSlotBindings({ ...base, medium: { id: 'gpt-5.5', apiKey: 'FAKE-CHILD', baseUrl: 'http://child' } });
  const queries: AgentConfig[] = [];
  const provider = {
    name: 'anthropic',
    query: ({ config }: { config: AgentConfig }) => {
      queries.push(config);
      return {
        async *[Symbol.asyncIterator]() { /* no events */ },
        interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, close: async () => {},
      };
    },
  };
  const childConfig = { model: 'medium', provider } as unknown as AgentConfig;
  applyStartupSlotCredentials(childConfig); // what the child's own session did
  const fallback = buildForkModelFallback({
    options: {
      config: childConfig,
      parent: {},
      modelFallback: { model: 'sonnet', buildProvider: () => provider },
    } as never,
    childConfig,
    id: 'child',
    parentApiKey: 'sk-ant-api03-FAKE-PARENT',
    parentBaseUrl: 'http://parent-gateway',
    parentProvider: 'anthropic',
    workspaceStore: undefined,
  });
  const session = fallback!.createSession();
  await session.close();
  expect(queries[0]?.baseUrl).toBe('http://parent-gateway');
  expect(queries[0]?.openaiBaseUrl).toBeUndefined();
  expect(queries[0]?.apiKey).not.toBe('FAKE-CHILD');
  expect(queries[0]?.apiKey).toBeDefined();
});
