/**
 * Tests for named-agent (`agent_type`) dispatch through SubagentExecutor.
 *
 * Covers: resolution hit/miss, the subagent_type alias, system-prompt
 * substitution, model precedence (call-site > def > inherit > policy),
 * maxTurns precedence, allowlist enforcement reaching the child provider
 * factory, cage intersection, the depth-cap restricted-provider fallback,
 * render labels, and describeAgentTool discovery.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { SUBAGENT_HANDOFF_CONTRACT } from '../subagent-contract.js';
import { UNNAMED_SUBAGENT_WORKER_PROMPT } from '../tools/system-prompt.js';

const appendRoutingDecision = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../routing-telemetry.js', () => ({ appendRoutingDecision }));

const mockResolveCredentialForModel = vi.hoisted(() =>
  vi.fn((_model: string | undefined) => 'resolved-test-credential' as string | undefined),
);
vi.mock('../auth/credential-resolver.js', () => ({
  resolveCredentialForModel: mockResolveCredentialForModel,
  loadAnthropicCredential: vi.fn(() => 'resolved-test-credential'),
  loadOpenAICredential: vi.fn(() => undefined),
}));

import type { SubagentHandle, SubagentResult } from '../subagent.js';
import type { ToolCall } from './types.js';
import type { ModelProvider } from '../provider.js';
import { SubagentExecutor, type SubagentExecutorContext } from './subagent-executor.js';
import { agentTool } from './schemas.js';
import type { AgentRegistry, RegisteredAgent } from '../agents/index.js';

function mockHandle(): Partial<SubagentHandle> {
  return {
    id: 'named-handle',
    status: 'succeeded' as SubagentHandle['status'],
    runToResult: vi.fn().mockResolvedValue({
      id: 'named-handle',
      status: 'succeeded',
      message: { role: 'assistant', content: 'ok', timestamp: new Date() },
    } as SubagentResult),
    cancel: vi.fn().mockResolvedValue(undefined),
    teardown: vi.fn().mockResolvedValue(undefined),
  };
}

function makeCall(input: Record<string, unknown>): ToolCall {
  return {
    id: 'call-1',
    name: 'agent',
    input,
    signal: new AbortController().signal,
  };
}

function makeRegistry(agents: RegisteredAgent[]): AgentRegistry {
  return new Map(agents.map((a) => [a.name, a]));
}

const RESEARCH: RegisteredAgent = {
  name: 'research-agent',
  source: 'builtin',
  definition: {
    description: 'Read-only research sub-agent',
    prompt: 'You are the research agent system prompt.',
    tools: ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'],
  },
};

const GIT: RegisteredAgent = {
  name: 'git-investigator',
  source: 'builtin',
  definition: {
    description: 'Read-only git specialist',
    prompt: 'You are the git investigator.',
    tools: ['Bash', 'Read', 'Grep', 'Glob'],
    // Mirrors the real builtin: no pinned model (policy delegation).
  },
  bashReadOnly: true,
};

// A user-scope agent that declares an explicit model, used to cover the
// def-model > policy precedence now that no builtin pins one.
const PINNED_AGENT: RegisteredAgent = {
  name: 'pinned',
  source: 'user',
  definition: {
    description: 'declares a model',
    prompt: 'pinned prompt',
    model: 'sonnet',
  },
};

const INHERIT_AGENT: RegisteredAgent = {
  name: 'inheritor',
  source: 'user',
  definition: {
    description: 'inherits model',
    prompt: 'inherit prompt',
    model: 'inherit',
    maxTurns: 4,
    maxToolUseIterations: 7,
  },
};

// Mirrors the real builtin research-agent's scoped nesting grant
// (`Agent(git-investigator)`): read-only leaf tools PLUS a single scoped
// dispatch. Used to exercise the nested-dispatch scope gate end-to-end.
const RESEARCH_NESTER: RegisteredAgent = {
  name: 'research-nester',
  source: 'builtin',
  definition: {
    description: 'research that may nest git-investigator',
    prompt: 'You may dispatch git-investigator.',
    tools: ['Read', 'Grep', 'Glob', 'Agent(git-investigator)'],
  },
};

describe('SubagentExecutor named-agent dispatch', () => {
  let forkSubagent: ReturnType<typeof vi.fn>;
  let factoryCalls: Array<Record<string, unknown>>;
  let childProviderFactory: (args: never) => ModelProvider;

  beforeEach(() => {
    forkSubagent = vi.fn().mockResolvedValue(mockHandle());
    factoryCalls = [];
    childProviderFactory = ((args: Record<string, unknown>) => {
      factoryCalls.push(args);
      return { name: 'stub-provider' } as unknown as ModelProvider;
    }) as unknown as (args: never) => ModelProvider;
  });

  function makeExecutor(overrides?: Partial<SubagentExecutorContext>): SubagentExecutor {
    const ctx: SubagentExecutorContext = {
      subagentManager: { forkSubagent, setCwd: vi.fn(), list: () => [] } as never,
      parentSession: {
        sessionId: 'parent-1',
        getInputStreamRef: vi.fn(),
        abortSignal: new AbortController().signal,
      } as never,
      defaultConfig: { apiKey: 'k', systemPrompt: 'BASE PROMPT' },
      defaultSubagentModel: 'claude-sonnet-4-5',
      depth: 0,
      childProviderFactory: childProviderFactory as never,
      agentRegistry: makeRegistry([RESEARCH, GIT, INHERIT_AGENT, PINNED_AGENT]),
      parentModel: 'opus',
      ...overrides,
    };
    return new SubagentExecutor(ctx);
  }

  it('fails fast with the available list on unknown agent_type', async () => {
    const executor = makeExecutor();
    const result = await executor.execute(
      makeCall({ prompt: 'x', agent_type: 'nope' }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Agent type "nope" not found');
    expect(result.content).toContain('git-investigator');
    expect(result.content).toContain('research-agent');
    expect(forkSubagent).not.toHaveBeenCalled();
  });

  it('surfaces fail-closed dropped tool tokens on stderr (default-visible, not AFK_DEBUG-gated)', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const executor = makeExecutor({
        agentRegistry: makeRegistry([
          {
            name: 'misconfigured',
            source: 'user',
            definition: {
              description: 'declares an unknown tool token',
              prompt: 'p',
              tools: ['Read', 'NotARealToolToken'],
            },
          },
        ]),
      });
      await executor.execute(makeCall({ prompt: 'x', agent_type: 'misconfigured' }));
      const emitted = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(emitted).toContain('dropped fail-closed');
      expect(emitted).toContain('misconfigured');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('reports (none) when no registry is wired', async () => {
    const executor = makeExecutor({ agentRegistry: undefined });
    const result = await executor.execute(
      makeCall({ prompt: 'x', agent_type: 'research-agent' }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('(none)');
  });

  it('substitutes the definition prompt, enforces the mapped allowlist, and labels the fork', async () => {
    const executor = makeExecutor();
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'research-agent' }));

    expect(forkSubagent).toHaveBeenCalledTimes(1);
    const forkArgs = forkSubagent.mock.calls[0]?.[0];
    expect(forkArgs.config.systemPrompt).toBe('You are the research agent system prompt.');
    expect(forkArgs.agentType).toBe('research-agent');
    // A resolved registered type is threaded separately from the render label,
    // for clean telemetry grouping.
    expect(forkArgs.resolvedAgentType).toBe('research-agent');

    // Allowlist reaches the child provider factory in AFK runtime names.
    expect(factoryCalls).toHaveLength(1);
    expect(factoryCalls[0]?.['allowedTools']).toEqual([
      'read_file',
      'grep',
      'glob',
      'web_scrape',
    ]);
    expect(factoryCalls[0]?.['readOnlyBash']).toBeUndefined();
  });

  it('accepts subagent_type as an alias', async () => {
    const executor = makeExecutor();
    await executor.execute(makeCall({ prompt: 'go', subagent_type: 'research-agent' }));
    const forkArgs = forkSubagent.mock.calls[0]?.[0];
    expect(forkArgs.agentType).toBe('research-agent');
  });

  it('applies bash: read-only as readOnlyBash on the child provider', async () => {
    const executor = makeExecutor();
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'git-investigator' }));
    expect(factoryCalls[0]?.['allowedTools']).toEqual(['bash', 'read_file', 'grep', 'glob']);
    expect(factoryCalls[0]?.['readOnlyBash']).toBe(true);
  });

  it('model precedence: def model > policy default; call-site wins over def', async () => {
    const executor = makeExecutor({ defaultSubagentModel: 'haiku' });
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'pinned' }));
    expect(forkSubagent.mock.calls[0]?.[0].config.model).toBe('sonnet');

    forkSubagent.mockClear();
    await executor.execute(
      makeCall({ prompt: 'go', agent_type: 'pinned', model: 'opus' }),
    );
    expect(forkSubagent.mock.calls[0]?.[0].config.model).toBe('opus');
  });

  it('git-investigator (no pinned model) follows the policy default', async () => {
    const executor = makeExecutor({ defaultSubagentModel: 'haiku' });
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'git-investigator' }));
    expect(forkSubagent.mock.calls[0]?.[0].config.model).toBe('haiku');
  });

  it('model: inherit resolves to the dispatching session model', async () => {
    const executor = makeExecutor({ defaultSubagentModel: 'haiku' });
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'inheritor' }));
    expect(forkSubagent.mock.calls[0]?.[0].config.model).toBe('opus');
  });

  // `research-agent` declares no model, so it takes the policy default rather
  // than the dispatching session's model. Regression guard: this previously
  // resolved to 'opus' (parent), which silently voided
  // `AFK_DEFAULT_SUBAGENT_MODEL` for every named dispatch and let a high-tier
  // parent auto-spawn high-tier read-only children. Inheritance is now opt-in
  // via `model: 'inherit'` — see the 'inheritor' case above.
  it('named dispatch with omitted model takes the policy default, not the parent model', async () => {
    const executor = makeExecutor({ defaultSubagentModel: 'haiku' });
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'research-agent' }));
    expect(forkSubagent.mock.calls[0]?.[0].config.model).toBe('haiku');
  });

  it('unnamed dispatch keeps the policy default chain', async () => {
    const executor = makeExecutor({ defaultSubagentModel: 'haiku' });
    await executor.execute(makeCall({ prompt: 'go' }));
    expect(forkSubagent.mock.calls[0]?.[0].config.model).toBe('haiku');
  });

  it('maxTurns: def value applies as default; explicit call-site wins', async () => {
    const executor = makeExecutor();
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'inheritor' }));
    expect(forkSubagent.mock.calls[0]?.[0].config.maxTurns).toBe(4);

    forkSubagent.mockClear();
    await executor.execute(
      makeCall({ prompt: 'go', agent_type: 'inheritor', max_turns: 22 }),
    );
    expect(forkSubagent.mock.calls[0]?.[0].config.maxTurns).toBe(22);
  });

  it('maxToolUseIterations: def value applies as default; explicit call-site wins', async () => {
    const executor = makeExecutor();
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'inheritor' }));
    expect(forkSubagent.mock.calls[0]?.[0].config.maxToolUseIterations).toBe(7);

    forkSubagent.mockClear();
    await executor.execute(
      makeCall({ prompt: 'go', agent_type: 'inheritor', max_tool_use_iterations: 30 }),
    );
    expect(forkSubagent.mock.calls[0]?.[0].config.maxToolUseIterations).toBe(30);
  });

  it('intersects the definition allowlist with an existing cage', async () => {
    const executor = makeExecutor({
      allowedTools: ['read_file', 'glob', 'bash'],
      readOnlyBash: true,
    });
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'research-agent' }));
    // def {read_file,grep,glob,web_scrape} ∩ cage {read_file,glob,bash}
    expect(factoryCalls[0]?.['allowedTools']).toEqual(['read_file', 'glob']);
    expect(factoryCalls[0]?.['readOnlyBash']).toBe(true);
  });

  it('falls back to a restricted provider with no nesting factory instead of failing open', async () => {
    // buildChildConfig skips the nesting branch when EITHER the factory is
    // absent OR depth >= maxDepth; without an explicit provider the fork would
    // inherit the default UNRESTRICTED one and the named agent's contract would
    // silently fail open. The depth trigger is no longer reachable from
    // execute() (it now refuses at the cap — see subagent-executor.test.ts),
    // so the no-factory route is what keeps this fail-safe under test.
    const executor = makeExecutor({ childProviderFactory: undefined });
    await executor.execute(makeCall({ prompt: 'go', agent_type: 'research-agent' }));
    expect(factoryCalls).toHaveLength(0); // no factory wired
    const forkArgs = forkSubagent.mock.calls[0]?.[0];
    // A provider override IS present (the restricted fallback), not undefined.
    expect(forkArgs.config.provider).toBeDefined();
  });

  it('unnamed dispatch uses the scoped worker prompt (not the parent base prompt) with no provider restriction', async () => {
    const executor = makeExecutor();
    await executor.execute(makeCall({ prompt: 'plain dispatch' }));
    const forkArgs = forkSubagent.mock.calls[0]?.[0];
    // Unnamed dispatch receives the lean scoped worker prompt
    // (TOOL_SYSTEM_PROMPT_BASE + SUBAGENT_HANDOFF_CONTRACT) instead of the
    // full coordinator-framed parent base (~54 KB). The parent base prompt
    // is irrelevant to a worker child and is intentionally not forwarded.
    expect(forkArgs.config.systemPrompt).toBe(UNNAMED_SUBAGENT_WORKER_PROMPT);
    expect(forkArgs.config.systemPrompt).toContain(SUBAGENT_HANDOFF_CONTRACT);
    // Must NOT start with the parent base prompt text.
    expect(forkArgs.config.systemPrompt).not.toMatch(/^BASE PROMPT/);
    expect(factoryCalls[0]?.['allowedTools']).toBeUndefined();
    expect(forkArgs.agentType).toBe('plain dispatch');
    // No registered agent resolved → resolvedAgentType stays absent, so
    // telemetry can tell a bare dispatch from a named one (which agentType,
    // being a render-label fallback, cannot).
    expect(forkArgs.resolvedAgentType).toBeUndefined();
  });

  describe('nested-dispatch scope gate', () => {
    it('allows an in-scope agent_type dispatch', async () => {
      const executor = makeExecutor({ nestedAgentAllowlist: ['git-investigator'] });
      const result = await executor.execute(
        makeCall({ prompt: 'go', agent_type: 'git-investigator' }),
      );
      expect(result.isError).toBeFalsy();
      expect(forkSubagent).toHaveBeenCalledTimes(1);
    });

    // #5638 regression: a scoped delegate keeps its own declared tools.
    const SHELL_LESS_CAGE = ['read_file', 'grep', 'glob', 'agent'];
    it('an in-scope delegate keeps its own bash behind the read-only gate', async () => {
      const executor = makeExecutor({
        nestedAgentAllowlist: ['git-investigator'],
        allowedTools: SHELL_LESS_CAGE,
        delegationCeiling: { tools: undefined },
      });
      await executor.execute(makeCall({ prompt: 'go', agent_type: 'git-investigator' }));
      expect(factoryCalls[0]?.['allowedTools']).toEqual(expect.arrayContaining(['bash', 'read_file']));
      expect(factoryCalls[0]?.['readOnlyBash']).toBe(true);
    });

    it('does not widen without a wired delegation ceiling (fail-closed)', async () => {
      const executor = makeExecutor({ nestedAgentAllowlist: ['git-investigator'], allowedTools: SHELL_LESS_CAGE });
      await executor.execute(makeCall({ prompt: 'go', agent_type: 'git-investigator' }));
      expect(factoryCalls[0]?.['allowedTools']).not.toContain('bash');
    });

    it('rejects an out-of-scope agent_type without forking', async () => {
      const executor = makeExecutor({ nestedAgentAllowlist: ['git-investigator'] });
      // research-agent IS in the registry (resolves fine) but is out of scope.
      const result = await executor.execute(
        makeCall({ prompt: 'go', agent_type: 'research-agent' }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain('may only dispatch');
      expect(result.content).toContain('git-investigator');
      expect(result.content).toContain('out of scope');
      expect(forkSubagent).not.toHaveBeenCalled();
    });

    it('rejects a bare dispatch (no agent_type) without forking', async () => {
      const executor = makeExecutor({ nestedAgentAllowlist: ['git-investigator'] });
      const result = await executor.execute(makeCall({ prompt: 'go' }));
      expect(result.isError).toBe(true);
      expect(result.content).toContain('bare dispatch');
      expect(forkSubagent).not.toHaveBeenCalled();
    });

    it('rejects EVERY dispatch under an empty deny-all allowlist ([] from Agent())', async () => {
      // An `Agent()` grant resolves to nestedAgentTypes [] → nestedAgentAllowlist [].
      // Presence (not length) gates, so even a registered, in-registry agent_type
      // is rejected — the fail-closed default the medium finding fixed.
      const executor = makeExecutor({ nestedAgentAllowlist: [] });
      const result = await executor.execute(
        makeCall({ prompt: 'go', agent_type: 'research-agent' }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain('not permitted to dispatch any nested agents');
      expect(forkSubagent).not.toHaveBeenCalled();
    });

    it('rejects a bare dispatch under an empty deny-all allowlist', async () => {
      const executor = makeExecutor({ nestedAgentAllowlist: [] });
      const result = await executor.execute(makeCall({ prompt: 'go' }));
      expect(result.isError).toBe(true);
      expect(result.content).toContain('not permitted to dispatch any nested agents');
      expect(forkSubagent).not.toHaveBeenCalled();
    });

    it('does not restrict dispatch when no allowlist is set (top-level executor)', async () => {
      const executor = makeExecutor();
      const result = await executor.execute(
        makeCall({ prompt: 'go', agent_type: 'research-agent' }),
      );
      expect(result.isError).toBeFalsy();
      expect(forkSubagent).toHaveBeenCalledTimes(1);
    });

    it('grants the agent tool to a scoped agent (research-nester can dispatch)', async () => {
      const executor = makeExecutor({
        agentRegistry: makeRegistry([RESEARCH_NESTER, GIT]),
      });
      await executor.execute(makeCall({ prompt: 'go', agent_type: 'research-nester' }));
      // The dispatch grant reaches the child provider — `agent` is present.
      expect(factoryCalls[0]?.['allowedTools']).toEqual(['read_file', 'grep', 'glob', 'agent']);
    });

    it('threads the scope into the dispatched agent\'s own executor (end-to-end)', async () => {
      const executor = makeExecutor({
        agentRegistry: makeRegistry([RESEARCH_NESTER, GIT]),
      });
      await executor.execute(makeCall({ prompt: 'go', agent_type: 'research-nester' }));
      // The child provider factory received research-nester's OWN executor.
      const childExecutor = factoryCalls[0]?.['childExecutor'] as SubagentExecutor | undefined;
      expect(childExecutor).toBeDefined();
      // When research-nester attempts a BARE dispatch, its threaded scope gates
      // it — proving the escalation path (unrestricted grandchild) is closed.
      // The gate returns before any real fork, so this is safe against the
      // child's real (non-mocked) SubagentManager.
      const nested = await childExecutor!.execute(makeCall({ prompt: 'escalate' }));
      expect(nested.isError).toBe(true);
      expect(nested.content).toContain('may only dispatch');
      expect(nested.content).toContain('git-investigator');
    });
  });

  describe('describeAgentTool', () => {
    it('returns a def structurally equivalent to the static def when no registry is wired', () => {
      // Wire a background registry so hasBackgroundRegistry=true: this test is about agentRegistry
      // absence, not background-registry absence. The #4876 no-background path is covered in
      // tool-def.test.ts.
      const executor = makeExecutor({ agentRegistry: undefined, backgroundRegistry: {} as never });
      const def = executor.describeAgentTool();
      // Since #4509 buildAgentToolDef always patches the model.description with live slot bindings,
      // so it returns a new object rather than the static agentTool reference.
      expect(def!.name).toBe(agentTool.name);
      expect(def!.description).toBe(agentTool.description);
      // The input_schema is a superset: model.description is dynamic, all other props are identical.
      expect(def!.input_schema.type).toBe(agentTool.input_schema.type);
    });

    it('description is static even when a registry is wired (#4217)', () => {
      // Under the new contract, the tool description never embeds agent names —
      // that listing moves to the system-prompt tail via describeAgentTypeListing().
      const executor = makeExecutor();
      const def = executor.describeAgentTool();
      expect(def!.description).not.toContain('research-agent');
      expect(def!.description).not.toContain('git-investigator');
      // The description still refers the model to the system prompt.
      expect(def!.description).toContain('system prompt');
      // The agent_type property is still wired into the schema.
      expect(def!.input_schema.properties).toHaveProperty('agent_type');
    });

    // #4873: scoped child agents must have an appropriately constrained tool def.
    it('returns null for empty allowlist (agent tool must be omitted entirely)', () => {
      const executor = makeExecutor({ nestedAgentAllowlist: [] });
      expect(executor.describeAgentTool()).toBeNull();
    });

    it('constrains agent_type to enum of allowed types when allowlist is non-empty', () => {
      const executor = makeExecutor({ nestedAgentAllowlist: ['git-investigator'] });
      const def = executor.describeAgentTool();
      expect(def).not.toBeNull();
      const agentTypeProp = def!.input_schema.properties?.['agent_type'] as
        | { enum?: string[]; description?: string }
        | undefined;
      expect(agentTypeProp?.enum).toEqual(['git-investigator']);
    });
  });

  describe('describeAgentTypeListing', () => {
    it('returns the dynamic listing with registered agent names', () => {
      const executor = makeExecutor();
      const listing = executor.describeAgentTypeListing();
      expect(listing).toContain('Available agent types');
      expect(listing).toContain('research-agent');
      expect(listing).toContain('git-investigator');
    });

    it('returns empty string when no registry is wired', () => {
      const executor = makeExecutor({ agentRegistry: undefined });
      expect(executor.describeAgentTypeListing()).toBe('');
    });

    // #4873: scoped child agents must only see the types they are permitted to dispatch.
    it('returns empty string when allowlist is empty (no dispatch permitted)', () => {
      const executor = makeExecutor({ nestedAgentAllowlist: [] });
      expect(executor.describeAgentTypeListing()).toBe('');
    });

    it('filters listing to only allowed types when allowlist is non-empty', () => {
      const executor = makeExecutor({ nestedAgentAllowlist: ['git-investigator'] });
      const listing = executor.describeAgentTypeListing();
      expect(listing).toContain('git-investigator');
      expect(listing).not.toContain('research-agent');
    });
  });
});
