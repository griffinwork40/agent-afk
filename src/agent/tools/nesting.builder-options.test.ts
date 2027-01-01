/**
 * Pins the EXACT constructor options each child provider builder passes, on
 * every route. All five share one route function, so a default added there, or
 * a builder "tidied" to match a sibling, would change a security boundary for
 * every child. What a builder does not set matters as much as what it does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const built = vi.hoisted(() => ({ calls: [] as Array<{ provider: string; opts: Record<string, unknown> }> }));
function recorder(provider: string) {
  return class { constructor(opts: Record<string, unknown>) { built.calls.push({ provider, opts }); } };
}
vi.mock('../providers/anthropic-direct/index.js', async (original) => ({
  ...await original<object>(), AnthropicDirectProvider: recorder('anthropic'),
}));
vi.mock('../providers/openai-compatible/index.js', async (original) => ({
  ...await original<object>(), OpenAICompatibleProvider: recorder('openai-compatible'),
}));
vi.mock('../providers/xai/index.js', async (original) => ({
  ...await original<object>(), XaiProvider: recorder('xai'),
}));

import { READ_ONLY_PHASE_TOOLS } from '../tool-category.js';
import type { CanUseTool } from '../types.js';
import type { ProviderId } from '../providers/index.js';
import { WorkspaceStore } from '../workspace/workspace-store.js';
import {
  CHILD_ALLOWED_TOOLS, COMPOSE_LEAF_STRIPPED_TOOLS, RECON_ALLOWED_TOOLS,
  buildComposeNodeProvider, buildPhaseRestrictedProvider, buildReadOnlyReconProvider, buildSkillRestrictedProvider, createChildProviderFactory,
} from './nesting.js';

const URL = 'http://shim.test/v1';
const workspaceStore = new WorkspaceStore();
const canUseTool: CanUseTool = async () => ({ behavior: 'allow' });
const childExecutor = { id: 'agent' } as never;
const childSkillExecutor = { id: 'skill' } as never;
const subscribeHandler = (async () => ({ content: '' })) as never;
const customTools = [{ schema: { name: 'emit_progress' } }] as never;
const leafTools = CHILD_ALLOWED_TOOLS.filter((t) => !COMPOSE_LEAF_STRIPPED_TOOLS.has(t));

interface Case {
  build: (model: string) => unknown;
  options: Record<string, unknown>;
  /** Whether the builder forwards an OpenAI endpoint. */
  forwardsUrl: boolean;
}

/** Every optional argument omitted. */
const MINIMAL: Record<string, Case> = {
  factory: {
    build: (m) => createChildProviderFactory()({ childExecutor, model: m }),
    options: { permissions: { allowedTools: CHILD_ALLOWED_TOOLS }, subagentExecutor: childExecutor, readOnlyState: true, blockDestructiveGit: true },
    forwardsUrl: false,
  },
  recon: {
    build: (m) => buildReadOnlyReconProvider(m),
    options: { permissions: { allowedTools: RECON_ALLOWED_TOOLS }, readOnlyBash: true, readOnlyMemory: true, blockDestructiveGit: true },
    forwardsUrl: false,
  },
  compose: {
    build: (m) => buildComposeNodeProvider(m, undefined),
    options: { permissions: { allowedTools: leafTools }, readOnlyMemory: true, blockDestructiveGit: true },
    forwardsUrl: false,
  },
  skill: {
    build: (m) => buildSkillRestrictedProvider(['grep'], m),
    options: { permissions: { allowedTools: ['grep'] } },
    forwardsUrl: false,
  },
  phase: {
    build: (m) => buildPhaseRestrictedProvider('read-only', m),
    options: { permissions: { allowedTools: READ_ONLY_PHASE_TOOLS } },
    forwardsUrl: false,
  },
};

/** Every optional argument supplied. */
const FULL: Record<string, Case> = {
  factory: {
    build: (m) => createChildProviderFactory({
      openaiBaseUrl: URL, workspaceStore, blockDestructiveGit: false, childCanUseTool: () => canUseTool,
    })({
      childExecutor, childSkillExecutor, model: m, allowedTools: ['grep'], readOnlyBash: true, customTools, subscribeHandler, isGroundState: true,
    }),
    options: {
      permissions: { allowedTools: ['grep'] }, subagentExecutor: childExecutor, skillExecutor: childSkillExecutor,
      readOnlyBash: true, isGroundStateSession: true, readOnlyState: true, subscribeHandler, customTools, canUseTool, workspaceStore,
    },
    forwardsUrl: true,
  },
  recon: {
    build: (m) => buildReadOnlyReconProvider(m, URL, ['grep'], workspaceStore, canUseTool, true),
    options: {
      permissions: { allowedTools: ['grep'] }, readOnlyBash: true, readOnlyMemory: true, blockDestructiveGit: true,
      isGroundStateSession: true, workspaceStore, canUseTool,
    },
    forwardsUrl: true,
  },
  compose: {
    build: (m) => buildComposeNodeProvider(m, workspaceStore, {
      openaiBaseUrl: URL, readOnlyBash: true, canUseTool, namedAgentAllowedTools: ['grep', 'agent', 'skill'],
    }),
    options: {
      permissions: { allowedTools: ['grep'] }, readOnlyBash: true, readOnlyMemory: true, blockDestructiveGit: true, workspaceStore, canUseTool,
    },
    forwardsUrl: true,
  },
  skill: {
    build: (m) => buildSkillRestrictedProvider(['grep'], m, true, URL, workspaceStore, canUseTool),
    options: { permissions: { allowedTools: ['grep'] }, readOnlyBash: true, workspaceStore, canUseTool },
    forwardsUrl: true,
  },
  phase: {
    build: (m) => buildPhaseRestrictedProvider('read-only', m, workspaceStore, canUseTool),
    options: { permissions: { allowedTools: READ_ONLY_PHASE_TOOLS }, workspaceStore, canUseTool },
    forwardsUrl: false,
  },
};

const ROUTES: ReadonlyArray<{ route: ProviderId; pin: string; model: string; provider: string; extra: Record<string, unknown> }> = [
  { route: 'anthropic', pin: '', model: 'sonnet', provider: 'anthropic', extra: {} },
  { route: 'openai-compatible', pin: '', model: 'gpt-4o', provider: 'openai-compatible', extra: {} },
  { route: 'xai', pin: '', model: 'grok-4.5', provider: 'xai', extra: {} },
  { route: 'xai', pin: 'xai', model: 'grok-4.5', provider: 'xai', extra: { authMode: 'apikey' } },
  { route: 'xai-oauth', pin: 'xai-oauth', model: 'grok-4.5', provider: 'xai', extra: { authMode: 'oauth' } },
];

beforeEach(() => { built.calls = []; vi.stubEnv('AFK_OPENAI_BASE_URL', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

describe.each(ROUTES)('child builder options on $route (AFK_PROVIDER=$pin)', ({ route, pin, model, provider, extra }) => {
  describe.each([['minimal', MINIMAL], ['full', FULL]] as const)('%s arguments', (_label, cases) => {
    it.each(Object.entries(cases))('%s', (_name, { build, options, forwardsUrl }) => {
      vi.stubEnv('AFK_PROVIDER', pin);
      build(model);
      const url = forwardsUrl && route === 'openai-compatible' ? { baseURL: URL } : {};
      // toStrictEqual: an option present as `undefined` is a difference too.
      expect(built.calls).toStrictEqual([{ provider, opts: { ...options, ...extra, ...url } }]);
    });
  });
});
