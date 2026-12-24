import { describe, expect, it, vi } from 'vitest';

vi.mock('../auth/credential-resolver.js', () => ({
  resolveCredentialForModel: vi.fn(() => 'fresh-default-key'),
}));

vi.mock('../routing-telemetry.js', () => ({
  appendRoutingDecision: vi.fn(() => Promise.resolve()),
}));

import { resolveCredentialForModel } from '../auth/credential-resolver.js';
import { defaultTierModelFallback } from '../subagent/resolve-child-model.js';
import { prepareDispatchModel, resolveChildMaxDepth, applyRootOverrides, resolveDispatchNodeModel, resolveNamedAgentToolPolicy, type DispatchCredentialPolicy } from './dispatch-preparation.js';
import { buildChildConfigWithoutNesting, type BuildChildConfigArgs } from './subagent/child-config.js';
import { resolveChildToolAccess } from './subagent/child-config.helpers.js';
import { resolveComposeNodeAgent } from './compose-agent-resolve.js';
import type { RegisteredAgent } from '../agents/index.js';
import { buildComposeDagNode, type BuildComposeDagNodeArgs } from './compose-executor.node-build.js';
import type { SubagentDAGNode } from '../dag-subagent.js';
import { preflightComposeCall } from './compose-executor.preflight.js';
import { SkillExecutor } from './skill-executor.js';
import type { ComposeExecutorContext } from './compose-executor.context.js';
import type { SkillExecutorContext } from './skill-executor/types.js';

const policies: DispatchCredentialPolicy[] = ['skip-openai-resolution', 'resolve-then-omit-openai'];

function agentArgs(model: string | undefined, resolver: (model: string) => string | undefined): BuildChildConfigArgs {
  return {
    parsed: {
      prompt: 'inspect dispatch', model, max_turns: 0, max_turns_explicit: false,
      max_tool_use_iterations: 0, max_tool_use_iterations_explicit: false,
      id_prefix: 'test', mode: 'foreground',
    },
    namedAgent: undefined, depth: 0, maxDepth: 0, currentCwd: undefined,
    signal: new AbortController().signal,
    defaultConfig: { apiKey: 'sk-ant-parent' },
    defaultSubagentModel: 'sonnet', parentModel: 'opus',
    resolveApiKeyForModel: resolver,
    createChildExecutor: () => { throw new Error('nesting is outside this preparation stage'); },
  };
}

function composeArgs(model: string | undefined, resolver: (model: string) => string | undefined): BuildComposeDagNodeArgs {
  return {
    node: { id: 'inspect', prompt: 'inspect dispatch', ...(model !== undefined ? { model } : {}) },
    index: 0, resolvedAgent: {}, totalNodes: 1, composeToolUseId: 'compose-test',
    ctx: {
      parentSession: { sessionId: 'parent', abortSignal: new AbortController().signal },
      defaultSubagentModel: 'sonnet', defaultModel: 'opus', systemPrompt: 'worker',
      apiKey: 'sk-ant-parent', resolveApiKeyForModel: resolver,
    },
    currentCwd: undefined, nodeReadRoots: undefined, maxToolRoundsPerNode: undefined,
    depth: 0, maxDepth: 0,
  };
}

async function composeNode(args: BuildComposeDagNodeArgs): Promise<SubagentDAGNode> {
  const result = await buildComposeDagNode(args);
  if ('attachmentError' in result) throw result.error;
  return result;
}

describe('shared dispatch model preparation (#4042)', () => {
  it.each(policies)('%s resolves intent and retains its provenance for default-only fallback', (credentialPolicy) => {
    const resolveApiKeyForModel = vi.fn(() => 'fresh');
    const intent = { callSiteModel: 'haiku', namedAgentModel: 'opus', defaultSubagentModel: 'sonnet', defaultModel: 'haiku' };
    const explicit = prepareDispatchModel({ modelIntent: intent, credentialPolicy, resolveApiKeyForModel });
    expect(explicit).toMatchObject({ model: 'haiku', source: 'callSite', apiKey: 'fresh' });
    expect(defaultTierModelFallback(explicit, 'opus')).toBeUndefined();
    const named = prepareDispatchModel({ modelIntent: { ...intent, callSiteModel: undefined }, credentialPolicy, resolveApiKeyForModel });
    expect(named.source).toBe('namedAgent');
    expect(defaultTierModelFallback(named, 'haiku')).toBeUndefined();
    const policy = prepareDispatchModel({ modelIntent: { defaultSubagentModel: 'sonnet', defaultModel: 'opus' }, credentialPolicy, resolveApiKeyForModel });
    expect(policy.source).toBe('default');
    expect(defaultTierModelFallback(policy, 'opus')).toEqual({ model: 'opus' });
    const parent = prepareDispatchModel({ modelIntent: { defaultModel: 'opus' }, credentialPolicy, resolveApiKeyForModel });
    expect(parent).toMatchObject({ model: 'opus', source: 'parent' });
    expect(defaultTierModelFallback(parent, 'haiku')).toBeUndefined();
    // The floor ('sonnet') is still reachable when defaultSubagentModel is the
    // only tier and it matches the hardcoded floor. Passing a fully-empty
    // modelIntent is now a runtime error (see assertion in prepareDispatchModel).
    const floor = prepareDispatchModel({ modelIntent: { defaultSubagentModel: 'sonnet' }, credentialPolicy, resolveApiKeyForModel });
    expect(floor).toMatchObject({ model: 'sonnet', source: 'default' });
  });

  it.each(policies)('%s refreshes each invocation, falling back only to an Anthropic-shaped parent', (credentialPolicy) => {
    const resolver = vi.fn<() => string | undefined>().mockReturnValueOnce('fresh-one').mockReturnValueOnce('fresh-two').mockReturnValue(undefined);
    const input = { modelIntent: { callSiteModel: 'sonnet' }, credentialPolicy, resolveApiKeyForModel: resolver, parentApiKey: 'sk-ant-parent' };
    expect(prepareDispatchModel(input).apiKey).toBe('fresh-one');
    expect(prepareDispatchModel(input).apiKey).toBe('fresh-two');
    expect(prepareDispatchModel(input).apiKey).toBe('sk-ant-parent');
    expect(prepareDispatchModel({ ...input, parentApiKey: 'sk-proj-foreign' }).apiKey).toBeUndefined();
  });

  it('throws when modelIntent is fully empty (finding #1, issue #4563)', () => {
    expect(() =>
      prepareDispatchModel({ modelIntent: {}, credentialPolicy: 'skip-openai-resolution' }),
    ).toThrow('prepareDispatchModel: modelIntent has no resolvable tier');
  });

  it('resolve-then-omit-openai discards the resolved key for an OpenAI model even when parentApiKey is set', () => {
    // Regression guard for finding #3 (issue #4563): the resolver IS invoked
    // (intentional — see 'resolve-then-omit-openai' comment in dispatch-preparation.ts)
    // but apiKey must be undefined regardless of parentApiKey.
    const resolver = vi.fn(() => 'fresh-openai-key');
    const result = prepareDispatchModel({
      modelIntent: { callSiteModel: 'gpt-4o' },
      credentialPolicy: 'resolve-then-omit-openai',
      resolveApiKeyForModel: resolver,
      parentApiKey: 'sk-ant-parent',
    });
    expect(result.apiKey).toBeUndefined();
    expect(result.isOpenAI).toBe(true);
    expect(resolver).toHaveBeenCalledExactlyOnceWith('gpt-4o');
  });

  it('uses the live default resolver when none is injected, except for compose OpenAI nodes', () => {
    vi.mocked(resolveCredentialForModel).mockClear();
    expect(prepareDispatchModel({ modelIntent: { callSiteModel: 'sonnet' }, credentialPolicy: 'skip-openai-resolution' }).apiKey).toBe('fresh-default-key');
    expect(resolveCredentialForModel).toHaveBeenCalledExactlyOnceWith('sonnet');
    prepareDispatchModel({ modelIntent: { callSiteModel: 'gpt-4o' }, credentialPolicy: 'skip-openai-resolution' });
    expect(resolveCredentialForModel).toHaveBeenCalledTimes(1);
  });

  it('preserves compose early exit even when the supplied resolver would throw', async () => {
    const resolver = vi.fn(() => { throw new Error('must not resolve an OpenAI compose key'); });
    const node = await composeNode(composeArgs('gpt-4o', resolver));
    expect(node.model).toBe('gpt-4o');
    expect(node.apiKey).toBeUndefined();
    expect(resolver).not.toHaveBeenCalled();
  });

  it('preserves agent resolver invocation but discards even a misconfigured Anthropic key for OpenAI', () => {
    const resolver = vi.fn(() => 'sk-ant-must-not-leak');
    const { childConfig } = buildChildConfigWithoutNesting(agentArgs('gpt-4o', resolver));
    expect(resolver).toHaveBeenCalledExactlyOnceWith('gpt-4o');
    expect(childConfig.model).toBe('gpt-4o');
    expect(childConfig.apiKey).toBeUndefined();
    expect(childConfig.baseUrl).toBeUndefined();
  });

  it('retains agent resolver failures rather than silently skipping them for OpenAI', () => {
    const resolver = () => { throw new Error('resolver unavailable'); };
    expect(() => buildChildConfigWithoutNesting(agentArgs('gpt-4o', resolver))).toThrow('resolver unavailable');
  });

  it('both callers resolve credentials against the selected model, not the parent model', async () => {
    const resolver = vi.fn((m: string) => `key-for-${m}`);
    const agent = buildChildConfigWithoutNesting(agentArgs('haiku', resolver));
    const node = await composeNode(composeArgs('haiku', resolver));
    expect(agent.childConfig.apiKey).toBe('key-for-haiku');
    expect(node.apiKey).toBe('key-for-haiku');
    expect(agent.childModelSource).toBe('callSite');
    expect(resolver.mock.calls).toEqual([['haiku'], ['haiku']]);
  });

  it('both callers preserve fallback and refuse a foreign parent key when fresh resolution is empty', async () => {
    const resolver = () => undefined;
    const agent = agentArgs('sonnet', resolver);
    const compose = composeArgs('sonnet', resolver);
    expect(buildChildConfigWithoutNesting(agent).childConfig.apiKey).toBe('sk-ant-parent');
    expect((await composeNode(compose)).apiKey).toBe('sk-ant-parent');
    agent.defaultConfig.apiKey = 'sk-proj-foreign';
    compose.ctx.apiKey = 'sk-proj-foreign';
    expect(buildChildConfigWithoutNesting(agent).childConfig.apiKey).toBeUndefined();
    expect((await composeNode(compose)).apiKey).toBeUndefined();
  });

  it('retains caller-specific parent-model intent and named inherit semantics', async () => {
    const resolver = () => 'fresh';
    const agent = agentArgs(undefined, resolver);
    const compose = composeArgs(undefined, resolver);
    // The agent default is required in production. Nulling it with no other tier
    // now throws (finding #1, issue #4563) — the historical silent sonnet floor
    // is no longer reachable through prepareDispatchModel.
    agent.defaultSubagentModel = undefined as unknown as typeof agent.defaultSubagentModel;
    compose.ctx.defaultSubagentModel = undefined as unknown as typeof compose.ctx.defaultSubagentModel;
    expect(() => buildChildConfigWithoutNesting(agent)).toThrow('prepareDispatchModel: modelIntent has no resolvable tier');
    // compose path: defaultModel is wired so it falls back to parent model, not floor.
    expect((await composeNode(compose)).model).toBe('opus');
    agent.namedAgent = { name: 'inherited', source: 'user', definition: { description: 'test', prompt: 'worker', model: 'inherit' } };
    expect(buildChildConfigWithoutNesting(agent)).toMatchObject({ childConfig: { model: 'opus' }, childModelSource: 'namedAgent' });
    agent.parsed.model = 'haiku';
    expect(buildChildConfigWithoutNesting(agent)).toMatchObject({ childConfig: { model: 'haiku' }, childModelSource: 'callSite' });
  });
});

describe('resolveChildMaxDepth (#4042 Stage 3 — shared depth preparation)', () => {
  it('returns an explicit cap unchanged when provided', () => {
    expect(resolveChildMaxDepth(5)).toBe(5);
    expect(resolveChildMaxDepth(0)).toBe(0);
    expect(resolveChildMaxDepth(1)).toBe(1);
  });

  it('falls back to the env-var default (DEFAULT_MAX_NESTING_DEPTH = 3) when undefined and no env override', () => {
    // Clear any env override so resolveMaxNestingDepth returns the hardcoded default.
    vi.stubEnv('AFK_MAX_NESTING_DEPTH', '');
    expect(resolveChildMaxDepth(undefined)).toBe(3);
    vi.unstubAllEnvs();
  });

  it('honours AFK_MAX_NESTING_DEPTH (within ceiling 6) when ctx.maxDepth is absent', () => {
    vi.stubEnv('AFK_MAX_NESTING_DEPTH', '5');
    expect(resolveChildMaxDepth(undefined)).toBe(5);
    vi.unstubAllEnvs();
  });

  it('explicit cap takes precedence over AFK_MAX_NESTING_DEPTH', () => {
    vi.stubEnv('AFK_MAX_NESTING_DEPTH', '5');
    // An explicit ctx.maxDepth=2 must win over the env var — the caller already
    // resolved its cap and we must not override it.
    expect(resolveChildMaxDepth(2)).toBe(2);
    vi.unstubAllEnvs();
  });

  it('compose and skill executors enforce the same depth cap as the helper (parity)', async () => {
    // Exercises real executor entry points so a wiring regression (e.g. an
    // executor computing depth inline instead of via resolveChildMaxDepth)
    // would be caught.  The previous version called resolveChildMaxDepth on
    // both sides, comparing the helper with itself.

    const ac = new AbortController();
    const fakeSession = { sessionId: 'test-session', abortSignal: ac.signal, getInputStreamRef: () => ({ pushUserMessage: () => {} }) };

    // --- compose executor (preflightComposeCall is sync, no network needed) ---
    const composeCtx: ComposeExecutorContext = {
      parentSession: fakeSession as ComposeExecutorContext['parentSession'],
      defaultSubagentModel: 'sonnet',
      apiKey: 'sk-ant-test',
      systemPrompt: 'test',
      depth: 2,      // at the cap
      maxDepth: 2,   // cap = 2  →  depth >= maxDepth → refusal
    };
    const composeCall = {
      id: 'test-compose',
      input: { nodes: [{ id: 'n1', prompt: 'hi', depends_on: [] }] },
      signal: ac.signal,
    };
    const composeResult = preflightComposeCall(composeCall as Parameters<typeof preflightComposeCall>[0], composeCtx);
    expect(composeResult.ok).toBe(false);
    if (!composeResult.ok) {
      expect(composeResult.result.isError).toBe(true);
      expect(composeResult.result.content).toMatch(/depth/i);
    }

    // compose with depth below cap → preflight passes the depth gate
    const composeCtxUnder = { ...composeCtx, depth: 1, maxDepth: 2 };
    const composeResultUnder = preflightComposeCall(
      composeCall as Parameters<typeof preflightComposeCall>[0],
      composeCtxUnder,
    );
    expect(composeResultUnder.ok).toBe(true);
    if (composeResultUnder.ok) {
      expect(composeResultUnder.maxDepth).toBe(2);
    }

    // --- skill executor (SkillExecutor.execute returns refusal at depth cap) ---
    const skillCtx: SkillExecutorContext = {
      parentSession: fakeSession as SkillExecutorContext['parentSession'],
      defaultSubagentModel: 'sonnet',
      depth: 3,      // at the cap
      maxDepth: 3,   // cap = 3  →  depth >= maxDepth → refusal
    };
    const skillExecutor = new SkillExecutor(skillCtx);
    const skillCall = { id: 'test-skill', input: { name: 'some-skill' }, signal: ac.signal };
    const skillResult = await skillExecutor.execute(skillCall as Parameters<SkillExecutor['execute']>[0]);
    expect(skillResult.isError).toBe(true);
    expect(typeof skillResult.content).toBe('string');
    expect(skillResult.content as string).toMatch(/depth/i);
  });
});

describe('applyRootOverrides (#4042 Stage 3 — shared root-override helper)', () => {
  it('returns an empty object when all three fields are absent', () => {
    const result = applyRootOverrides({});
    expect(result).toEqual({});
    // Strict key-absence check: no undefined-valued keys on the result.
    expect(Object.keys(result)).toEqual([]);
  });

  it('forwards cwd when present, omits it when absent', () => {
    expect(applyRootOverrides({ cwd: '/workspace/foo' })).toEqual({ cwd: '/workspace/foo' });
    const noKey = applyRootOverrides({});
    expect('cwd' in noKey).toBe(false);
  });

  it('forwards writeRoots verbatim when present, omits key when absent', () => {
    expect(applyRootOverrides({ writeRoots: ['/workspace'] })).toEqual({ writeRoots: ['/workspace'] });
    expect(applyRootOverrides({ writeRoots: [] })).toEqual({ writeRoots: [] });
    const noKey = applyRootOverrides({});
    expect('writeRoots' in noKey).toBe(false);
  });

  it('maps readRoots to extraReadRoots (additive rename), omits key when absent', () => {
    const result = applyRootOverrides({ readRoots: ['/extra/a', '/extra/b'] });
    expect(result).toEqual({ extraReadRoots: ['/extra/a', '/extra/b'] });
    expect('readRoots' in result).toBe(false);
    // Explicitly empty array: key must be present (empty vs absent is meaningful).
    const empty = applyRootOverrides({ readRoots: [] });
    expect(empty).toEqual({ extraReadRoots: [] });
    expect('extraReadRoots' in empty).toBe(true);
    // Absent: key must not appear.
    const absent = applyRootOverrides({});
    expect('extraReadRoots' in absent).toBe(false);
  });

  it('all three fields together produce the correct merged object', () => {
    const result = applyRootOverrides({
      cwd: '/workspace/feature',
      writeRoots: ['/workspace/feature'],
      readRoots: ['/workspace/shared'],
    });
    expect(result).toEqual({
      cwd: '/workspace/feature',
      writeRoots: ['/workspace/feature'],
      extraReadRoots: ['/workspace/shared'],
    });
  });

  it('agent and compose callers produce identical results for the same input (parity)', async () => {
    // Drive the agent-tool path via buildChildConfigWithoutNesting and the
    // compose path via buildComposeDagNode. Assert the root-override fields
    // land identically on both fork configs.
    const resolver = vi.fn(() => 'key');
    const cwd = '/workspace/parity';
    const writeRoots = ['/workspace/parity'];
    const readRoots = ['/workspace/shared'];

    const agentResult = buildChildConfigWithoutNesting({
      ...agentArgs('sonnet', resolver),
      parsed: {
        prompt: 'inspect dispatch', model: 'sonnet',
        max_turns: 0, max_turns_explicit: false,
        max_tool_use_iterations: 0, max_tool_use_iterations_explicit: false,
        id_prefix: 'test', mode: 'foreground',
        cwd, writeRoots, readRoots,
      },
    });
    expect(agentResult.childConfig.cwd).toBe(cwd);
    expect(agentResult.childConfig.writeRoots).toEqual(writeRoots);
    expect(agentResult.childConfig.extraReadRoots).toEqual(readRoots);

    const composeResult = await (async () => {
      const r = await buildComposeDagNode({
        node: { id: 'parity', prompt: 'inspect dispatch', model: 'sonnet', cwd, writeRoots, readRoots },
        index: 0, resolvedAgent: {}, totalNodes: 1, composeToolUseId: 'compose-parity',
        ctx: {
          parentSession: { sessionId: 'parent', abortSignal: new AbortController().signal },
          defaultSubagentModel: 'sonnet', defaultModel: 'opus', systemPrompt: 'worker',
          apiKey: 'sk-ant-parent', resolveApiKeyForModel: resolver,
        },
        currentCwd: undefined, nodeReadRoots: undefined, maxToolRoundsPerNode: undefined,
        depth: 0, maxDepth: 0,
      });
      if ('attachmentError' in r || 'usageBlocked' in r) throw new Error('unexpected sentinel');
      return r;
    })();
    expect(composeResult.cwd).toBe(cwd);
    expect(composeResult.writeRoots).toEqual(writeRoots);
    expect(composeResult.extraReadRoots).toEqual(readRoots);

    // Parity: the root-override fields are identical on both paths.
    expect(agentResult.childConfig.cwd).toBe(composeResult.cwd);
    expect(agentResult.childConfig.writeRoots).toEqual(composeResult.writeRoots);
    expect(agentResult.childConfig.extraReadRoots).toEqual(composeResult.extraReadRoots);
  });

  it('absent fields on agent path produce absent keys on fork config (not undefined-valued)', () => {
    const result = buildChildConfigWithoutNesting(agentArgs('sonnet', () => 'key'));
    // None of the root-override fields were set on agentArgs' parsed object.
    expect('cwd' in result.childConfig).toBe(false);
    expect('writeRoots' in result.childConfig).toBe(false);
    expect('extraReadRoots' in result.childConfig).toBe(false);
  });

  it('absent fields on compose path produce absent keys on DAG node (not undefined-valued)', async () => {
    const r = await buildComposeDagNode({
      node: { id: 'absent', prompt: 'inspect dispatch', model: 'sonnet' },
      index: 0, resolvedAgent: {}, totalNodes: 1, composeToolUseId: 'compose-absent',
      ctx: {
        parentSession: { sessionId: 'parent', abortSignal: new AbortController().signal },
        defaultSubagentModel: 'sonnet', defaultModel: 'opus', systemPrompt: 'worker',
        apiKey: 'sk-ant-parent', resolveApiKeyForModel: () => 'key',
      },
      currentCwd: undefined, nodeReadRoots: undefined, maxToolRoundsPerNode: undefined,
      depth: 0, maxDepth: 0,
    });
    if ('attachmentError' in r || 'usageBlocked' in r) throw new Error('unexpected sentinel');
    expect('cwd' in r).toBe(false);
    expect('writeRoots' in r).toBe(false);
    expect('extraReadRoots' in r).toBe(false);
  });

  it('agent and compose callers produce identical results for empty-array roots (parity)', async () => {
    // Case A: writeRoots and readRoots are explicitly empty arrays (cwd absent).
    // Both callers must forward the keys with value [] — empty vs absent is meaningful.
    const resolver = vi.fn(() => 'key');
    const writeRoots: string[] = [];
    const readRoots: string[] = [];

    const agentResult = buildChildConfigWithoutNesting({
      ...agentArgs('sonnet', resolver),
      parsed: {
        prompt: 'inspect dispatch', model: 'sonnet',
        max_turns: 0, max_turns_explicit: false,
        max_tool_use_iterations: 0, max_tool_use_iterations_explicit: false,
        id_prefix: 'test', mode: 'foreground',
        writeRoots, readRoots,
      },
    });
    expect(agentResult.childConfig.writeRoots).toEqual([]);
    expect(agentResult.childConfig.extraReadRoots).toEqual([]);
    expect('cwd' in agentResult.childConfig).toBe(false);

    const composeR = await buildComposeDagNode({
      node: { id: 'empty-arrays', prompt: 'inspect dispatch', model: 'sonnet', writeRoots, readRoots },
      index: 0, resolvedAgent: {}, totalNodes: 1, composeToolUseId: 'compose-empty-arrays',
      ctx: {
        parentSession: { sessionId: 'parent', abortSignal: new AbortController().signal },
        defaultSubagentModel: 'sonnet', defaultModel: 'opus', systemPrompt: 'worker',
        apiKey: 'sk-ant-parent', resolveApiKeyForModel: resolver,
      },
      currentCwd: undefined, nodeReadRoots: undefined, maxToolRoundsPerNode: undefined,
      depth: 0, maxDepth: 0,
    });
    if ('attachmentError' in composeR || 'usageBlocked' in composeR) throw new Error('unexpected sentinel');
    expect(composeR.writeRoots).toEqual([]);
    expect(composeR.extraReadRoots).toEqual([]);
    expect('cwd' in composeR).toBe(false);

    // Parity: both callers agree on the empty-array fields.
    expect(agentResult.childConfig.writeRoots).toEqual(composeR.writeRoots);
    expect(agentResult.childConfig.extraReadRoots).toEqual(composeR.extraReadRoots);
  });

  it('agent and compose callers both produce no root-override keys when input is fully absent (parity)', async () => {
    // Case B: no cwd, writeRoots, or readRoots supplied at all.
    // Neither caller should produce own-keys for any of those fields.
    const resolver = vi.fn(() => 'key');

    const agentResult = buildChildConfigWithoutNesting(agentArgs('sonnet', resolver));
    expect(Object.prototype.hasOwnProperty.call(agentResult.childConfig, 'cwd')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(agentResult.childConfig, 'writeRoots')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(agentResult.childConfig, 'extraReadRoots')).toBe(false);

    const composeR = await buildComposeDagNode({
      node: { id: 'all-absent', prompt: 'inspect dispatch', model: 'sonnet' },
      index: 0, resolvedAgent: {}, totalNodes: 1, composeToolUseId: 'compose-all-absent',
      ctx: {
        parentSession: { sessionId: 'parent', abortSignal: new AbortController().signal },
        defaultSubagentModel: 'sonnet', defaultModel: 'opus', systemPrompt: 'worker',
        apiKey: 'sk-ant-parent', resolveApiKeyForModel: resolver,
      },
      currentCwd: undefined, nodeReadRoots: undefined, maxToolRoundsPerNode: undefined,
      depth: 0, maxDepth: 0,
    });
    if ('attachmentError' in composeR || 'usageBlocked' in composeR) throw new Error('unexpected sentinel');
    expect(Object.prototype.hasOwnProperty.call(composeR, 'cwd')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(composeR, 'writeRoots')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(composeR, 'extraReadRoots')).toBe(false);
  });
});

describe('resolveDispatchNodeModel (#4042 Stage 3 — shared DAG-layer model resolution)', () => {
  it('honours callSiteModel at highest precedence', () => {
    expect(resolveDispatchNodeModel({
      callSiteModel: 'haiku',
      defaultSubagentModel: 'sonnet',
      defaultModel: 'opus',
    })).toBe('haiku');
  });

  it('falls back to defaultSubagentModel when callSiteModel is absent', () => {
    expect(resolveDispatchNodeModel({
      defaultSubagentModel: 'sonnet',
      defaultModel: 'opus',
    })).toBe('sonnet');
  });

  it('falls back to defaultModel when both callSiteModel and defaultSubagentModel are absent', () => {
    expect(resolveDispatchNodeModel({ defaultModel: 'opus' })).toBe('opus');
  });

  it('falls back to the sonnet floor when all tiers are absent', () => {
    expect(resolveDispatchNodeModel({})).toBe('sonnet');
  });

  it('dag-subagent.dispatch and compose-executor.node-build produce the same model for identical inputs (parity)', async () => {
    // The DAG layer (dag-subagent.dispatch.ts) now resolves via
    // resolveDispatchNodeModel; compose-executor.node-build.ts resolves via
    // prepareDispatchModel (which wraps the same resolveChildModel chain).
    // Assert both return the same model string for the same callSiteModel so
    // a future divergence between the two helper chains is caught here.
    const callSiteModel = 'haiku';
    const dagModel = resolveDispatchNodeModel({ callSiteModel, defaultSubagentModel: 'sonnet', defaultModel: 'opus' });
    const composeResolved = prepareDispatchModel({
      modelIntent: { callSiteModel, defaultSubagentModel: 'sonnet', defaultModel: 'opus' },
      credentialPolicy: 'skip-openai-resolution',
      resolveApiKeyForModel: () => 'key',
    });
    expect(dagModel).toBe(composeResolved.model);
  });
});

describe('resolveNamedAgentToolPolicy (#4042 Stage 3 — shared tool-policy base parity)', () => {
  // Evidence of the consolidation: both resolveChildToolAccess (agent-tool path,
  // child-config.helpers.ts:57) and resolveComposeNodeAgent (compose path,
  // compose-agent-resolve.ts:185) now delegate to resolveNamedAgentToolPolicy as
  // their first step, so bashReadOnly and writeCapable always derive from one
  // predicate regardless of which caller invokes them.
  //
  // These tests guard against a future regression where either path re-inlines
  // the flag derivation independently, allowing them to diverge.

  function makeAgent(overrides: Partial<RegisteredAgent['definition']> & Pick<RegisteredAgent['definition'], 'tools'>): RegisteredAgent {
    return {
      name: 'test-agent',
      source: 'user',
      definition: {
        description: 'test',
        prompt: 'worker',
        ...overrides,
      },
    };
  }

  it('shared base, agent path, and compose path all agree on bashReadOnly=false for a write-capable agent', () => {
    const agent = makeAgent({ tools: ['read_file', 'write_file', 'bash'] });

    const base = resolveNamedAgentToolPolicy(agent);
    // Agent path: resolveChildToolAccess wraps the shared base; no cage supplied
    // so effectiveReadOnlyBash equals the base bashReadOnly flag.
    const agentPath = resolveChildToolAccess(agent, undefined, undefined, undefined);
    // Compose path: resolveComposeNodeAgent wraps the shared base.
    const composePath = resolveComposeNodeAgent('test-agent', new Map([['test-agent', agent]]));

    expect(base.bashReadOnly).toBe(false);
    expect(base.writeCapable).toBe(true);

    // Agent path parity
    expect(agentPath.effectiveReadOnlyBash).toBe(base.bashReadOnly);
    expect(agentPath.childWriteCapable).toBe(base.writeCapable);

    // Compose path parity (readOnlyBash/readOnly are only set when true)
    expect(composePath.readOnlyBash).toBeUndefined();
    expect(composePath.readOnly).toBeUndefined();
  });

  it('shared base, agent path, and compose path all agree on bashReadOnly=false and writeCapable=false for a read-only-tools agent', () => {
    const agent = makeAgent({ tools: ['read_file', 'grep'] });

    const base = resolveNamedAgentToolPolicy(agent);
    const agentPath = resolveChildToolAccess(agent, undefined, undefined, undefined);
    const composePath = resolveComposeNodeAgent('test-agent', new Map([['test-agent', agent]]));

    expect(base.bashReadOnly).toBe(false);
    expect(base.writeCapable).toBe(false);

    expect(agentPath.effectiveReadOnlyBash).toBe(false);
    expect(agentPath.childWriteCapable).toBe(false);

    // Compose path: readOnly is set only when true
    expect(composePath.readOnly).toBe(true);
  });

  it('shared base, agent path, and compose path all agree on bashReadOnly=true for a bash-read-only agent', () => {
    // A bashReadOnly agent has bash in its tools but the flag blocks mutation.
    const agent: RegisteredAgent = {
      name: 'test-agent',
      source: 'user',
      bashReadOnly: true,
      definition: { description: 'test', prompt: 'worker', tools: ['read_file', 'bash'] },
    };

    const base = resolveNamedAgentToolPolicy(agent);
    const agentPath = resolveChildToolAccess(agent, undefined, undefined, undefined);
    const composePath = resolveComposeNodeAgent('test-agent', new Map([['test-agent', agent]]));

    expect(base.bashReadOnly).toBe(true);

    // Agent path: cage readOnlyBash is undefined so the base flag dominates.
    expect(agentPath.effectiveReadOnlyBash).toBe(true);

    // Compose path: readOnlyBash is set when true
    expect(composePath.readOnlyBash).toBe(true);
  });

  it('agent cage can further restrict bashReadOnly independently of the shared base', () => {
    // A write-capable agent with no bashReadOnly definition field can still be
    // restricted by the dispatcher cage. The shared base returns bashReadOnly=false;
    // the agent path ORs with the cage, so the final flag is true.
    // The compose path has no cage concept — it uses only the shared base.
    const agent = makeAgent({ tools: ['read_file', 'bash'] });

    const base = resolveNamedAgentToolPolicy(agent);
    expect(base.bashReadOnly).toBe(false);

    // Agent path with cage readOnlyBash=true
    const agentPathCaged = resolveChildToolAccess(agent, undefined, true, undefined);
    expect(agentPathCaged.effectiveReadOnlyBash).toBe(true);

    // Agent path without cage: matches the shared base
    const agentPathUncaged = resolveChildToolAccess(agent, undefined, undefined, undefined);
    expect(agentPathUncaged.effectiveReadOnlyBash).toBe(false);
  });
});
