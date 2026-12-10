/**
 * Two-hop dispatch tests for scoped delegation (`Agent(X)` grants).
 *
 * Regression: #5638 (#5546 L4-01) passed a named agent's narrowed allowlist
 * to its nested executor as the cage, so research-agent's scoped
 * git-investigator lost `bash` and fell back to hand-reading `.git/` files.
 * These tests drive the real builtin registry through `buildChildConfig`
 * twice (parent hop, then delegate hop) and inspect what the delegate's
 * provider factory is handed, i.e. what is mechanically enforced.
 */

import { describe, expect, it, vi } from 'vitest';
import { buildChildConfig, type BuildChildConfigArgs } from './child-config.js';
import { scopedDispatchArgs } from './child-config.helpers.js';
import { builtinAgents } from '../../agents/builtins.js';
import type { AgentRegistry, RegisteredAgent } from '../../agents/index.js';
import type { ModelProvider } from '../../provider.js';
import type { SubagentExecutor, SubagentExecutorContext } from '../subagent-executor.js';
import type { ChildProviderFactoryArgs } from '../nesting.js';

function baseArgs(overrides: Partial<BuildChildConfigArgs>): BuildChildConfigArgs {
  return {
    parsed: {
      prompt: 'do the thing', max_turns: 10, max_turns_explicit: false,
      max_tool_use_iterations: 0, max_tool_use_iterations_explicit: false,
      id_prefix: 'agent-tool', mode: 'foreground',
    },
    namedAgent: undefined,
    depth: 0,
    maxDepth: 3,
    currentCwd: undefined,
    signal: new AbortController().signal,
    defaultConfig: { apiKey: 'k', systemPrompt: 'p', baseUrl: undefined, openaiBaseUrl: undefined, xaiBaseUrl: undefined },
    resolveApiKeyForModel: vi.fn(() => 'child-key'),
    createChildExecutor: vi.fn((_ctx: SubagentExecutorContext) => ({}) as unknown as SubagentExecutor),
    defaultSubagentModel: 'sonnet',
    ...overrides,
  };
}

function userAgent(name: string, tools: string[]): RegisteredAgent {
  return { name, source: 'user', definition: { description: name, prompt: `You are ${name}.`, tools } };
}

function registryWith(...extra: RegisteredAgent[]): AgentRegistry {
  const reg = new Map(builtinAgents());
  for (const a of extra) reg.set(a.name, a);
  return reg;
}

/** Hop 1: dispatch `parentName` and return the nested executor ctx it builds. */
function parentExecutorCtx(registry: AgentRegistry, parentName: string, outerCage?: string[]): SubagentExecutorContext {
  const args = baseArgs({
    namedAgent: registry.get(parentName),
    agentRegistry: registry,
    ...(outerCage !== undefined ? { allowedTools: outerCage } : {}),
    childProviderFactory: vi.fn(() => ({ name: 'p', query: vi.fn() }) as ModelProvider),
  });
  buildChildConfig(args);
  const ctx = vi.mocked(args.createChildExecutor).mock.calls[0]?.[0];
  if (ctx === undefined) throw new Error('parent hop built no nested executor');
  return ctx;
}

/** Hop 2: dispatch `childName` from `ctx` the way executeOnce does; return the enforced surface. */
function delegateSurface(ctx: SubagentExecutorContext, childName: string): ChildProviderFactoryArgs {
  const registry = ctx.agentRegistry;
  if (registry === undefined) throw new Error('ctx has no registry');
  const namedAgent = registry.get(childName);
  let captured: ChildProviderFactoryArgs | undefined;
  buildChildConfig(baseArgs({
    namedAgent,
    depth: 1,
    agentRegistry: registry,
    ...(ctx.allowedTools !== undefined ? { allowedTools: ctx.allowedTools } : {}),
    ...(ctx.readOnlyBash !== undefined ? { readOnlyBash: ctx.readOnlyBash } : {}),
    ...scopedDispatchArgs(ctx, childName, namedAgent),
    childProviderFactory: vi.fn((a: ChildProviderFactoryArgs) => {
      captured ??= a;
      return { name: 'p', query: vi.fn() } as ModelProvider;
    }),
  }));
  if (captured === undefined) throw new Error('delegate hop built no provider');
  return captured;
}

describe('scoped delegation keeps the delegate\'s own tools (#5638 regression)', () => {
  it('research-agent → git-investigator keeps bash behind the read-only gate', () => {
    const ctx = parentExecutorCtx(registryWith(), 'research-agent');
    expect(ctx.allowedTools).not.toContain('bash'); // research-agent itself stays shell-less
    expect(ctx.delegationCeiling).toEqual({ tools: undefined });

    const surface = delegateSurface(ctx, 'git-investigator');
    expect(surface.allowedTools).toEqual(expect.arrayContaining(['bash', 'read_file', 'grep', 'glob']));
    expect(surface.allowedTools).not.toContain('write_file');
    expect(surface.readOnlyBash).toBe(true);
  });

  it('an outer cage without bash still strips bash from the delegate', () => {
    const outer = ['read_file', 'grep', 'glob', 'list_directory', 'agent', 'memory_search'];
    const ctx = parentExecutorCtx(registryWith(), 'research-agent', outer);
    expect(ctx.delegationCeiling).toEqual({ tools: outer });

    const surface = delegateSurface(ctx, 'git-investigator');
    expect(surface.allowedTools).not.toContain('bash');
    expect(surface.allowedTools).toEqual(expect.arrayContaining(['read_file', 'grep', 'glob']));
  });

  it('a bare `agent` grant cannot widen its grandchild (L4-01 holds)', () => {
    const registry = registryWith(userAgent('bare-dispatcher', ['Read', 'Agent']));
    const ctx = parentExecutorCtx(registry, 'bare-dispatcher');
    expect(ctx.nestedAgentAllowlist).toBeUndefined();
    expect(ctx.delegationCeiling).toBeUndefined();

    const surface = delegateSurface(ctx, 'git-investigator');
    expect(surface.allowedTools).not.toContain('bash');
  });

  it('an inherit-all delegate does not pick up a sibling delegate\'s tools', () => {
    const registry = registryWith(userAgent('two-scope', ['Read', 'Grep', 'Agent(git-investigator, general-purpose)']));
    const ctx = parentExecutorCtx(registry, 'two-scope');
    expect(ctx.nestedAgentAllowlist).toEqual(['git-investigator', 'general-purpose']);

    expect(delegateSurface(ctx, 'general-purpose').allowedTools).not.toContain('bash');
    expect(delegateSurface(ctx, 'git-investigator').allowedTools).toContain('bash');
  });

  it('makes no override for a type outside the scope', () => {
    const ctx = parentExecutorCtx(registryWith(), 'research-agent');
    expect(scopedDispatchArgs(ctx, 'general-purpose', ctx.agentRegistry?.get('general-purpose'))).toEqual({});
  });
});
