/**
 * A Grok child must run on the xAI provider. Its config carries XAI_API_KEY, so
 * any other provider sends that key, and the prompt, to another vendor.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../types.js';
import type { ModelProvider } from '../provider.js';
import { useTmpAfkHome } from '../journal/__test-utils__/helpers.js';
import { __setAnthropicClientFactory } from '../providers/anthropic-direct/index.js';
import { __setOpenAIClientFactory } from '../providers/openai-compatible/query.js';
import { anthropicText, openaiText, uninstallWire } from '../session/__test-utils__/model-fallback-wire.js';
import {
  buildComposeNodeProvider, buildPhaseRestrictedProvider, buildReadOnlyReconProvider, buildSkillRestrictedProvider, createChildProviderFactory,
} from './nesting.js';
import { WorkspaceStore } from '../workspace/workspace-store.js';
import { wireWorkspaceSubscriptions } from '../subagent/workspace-subscription-wiring.js';

useTmpAfkHome();
const MODEL = 'grok-4.5';
const KEY = 'SYNTHETIC-XAI';
let sent: Array<{ wire: string; key: unknown; host: string }> = [];
let tools: string[] = [];

beforeEach(() => {
  sent = [];
  tools = [];
  vi.stubEnv('AFK_PROVIDER', '');
  vi.stubEnv('AFK_OPENAI_BASE_URL', '');
  vi.stubEnv('XAI_API_KEY', KEY);
  const record = (wire: string, opts: Record<string, unknown>, fallbackHost: string): void => {
    sent.push({ wire, key: opts['apiKey'] ?? opts['authToken'], host: new URL(String(opts['baseURL'] ?? fallbackHost)).host });
  };
  __setAnthropicClientFactory(((opts: Record<string, unknown>) => ({
    messages: { create: () => { record('anthropic', opts, 'https://api.anthropic.com'); return (async function* () { yield* anthropicText(MODEL, 'ok'); })(); } },
  })) as never);
  __setOpenAIClientFactory(((opts: Record<string, unknown>) => {
    const create = async (body: { tools?: Array<{ function?: { name: string }; name?: string }> }) => {
      tools = (body.tools ?? []).map((t) => t.function?.name ?? t.name ?? '');
      record('openai-shaped', opts, 'https://api.openai.com');
      return (async function* () { yield* openaiText('ok'); })();
    };
    return { responses: { create }, chat: { completions: { create } } };
  }) as never);
});
afterEach(() => { uninstallWire(); vi.unstubAllEnvs(); });

it.each<[string, () => ModelProvider]>([
  ['createChildProviderFactory', () => createChildProviderFactory()({ childExecutor: undefined, model: MODEL } as never)],
  ['buildReadOnlyReconProvider', () => buildReadOnlyReconProvider(MODEL)],
  ['buildSkillRestrictedProvider', () => buildSkillRestrictedProvider(['read_file'], MODEL)],
  ['buildPhaseRestrictedProvider', () => buildPhaseRestrictedProvider('read-only', MODEL)],
  ['buildComposeNodeProvider', () => buildComposeNodeProvider(MODEL, undefined)],
])('%s sends a Grok child, and its key, to xAI', async (_name, build) => {
  await runTurn(build());
  expect(sent.length).toBeGreaterThan(0);
  for (const s of sent) expect(s).toEqual({ wire: 'openai-shaped', key: KEY, host: 'api.x.ai' });
});

it('a Grok child is offered workspace_subscribe, like other children', async () => {
  const store = new WorkspaceStore();
  try {
    const provider = createChildProviderFactory({ workspaceStore: store } as never)({ childExecutor: undefined, model: MODEL } as never);
    wireWorkspaceSubscriptions(store, 'child-1', undefined, provider as never);
    await runTurn(provider);
    expect(tools).toContain('workspace_publish');
    expect(tools).toContain('workspace_subscribe');
  } finally { store.close(); }
});

async function runTurn(provider: ModelProvider): Promise<void> {
  const query = provider.query({
    config: { model: MODEL, apiKey: KEY, cwd: process.cwd() } as AgentConfig,
    prompt: (async function* () { yield { type: 'user', content: 'synthetic prompt' } as never; })(),
  });
  for await (const event of query) if (event.type === 'turn.completed' || event.type === 'error') break;
  await query.close?.();
}

it.each([['xai', 'apikey'], ['xai-oauth', 'oauth'], ['', undefined]])('AFK_PROVIDER=%j gives a Grok child auth mode %s', (pin, mode) => {
  vi.stubEnv('AFK_PROVIDER', pin);
  const provider = buildPhaseRestrictedProvider('read-only', MODEL) as unknown as { name: string; authMode?: string };
  expect([provider.name, provider.authMode]).toEqual(['xai', mode]);
});
