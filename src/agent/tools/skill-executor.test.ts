/**
 * Tests for SkillExecutor — the provider-level handler for the `skill` tool.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock the credential resolver so tests are not coupled to the live
// keychain / environment. Default: returns 'resolved-test-credential' for
// any model.
const mockResolveCredentialForModel = vi.hoisted(() =>
  vi.fn((_model: string | undefined) => 'resolved-test-credential' as string | undefined),
);
vi.mock('../auth/credential-resolver.js', () => ({
  resolveCredentialForModel: mockResolveCredentialForModel,
  loadAnthropicCredential: vi.fn(() => 'resolved-test-credential'),
  loadOpenAICredential: vi.fn(() => undefined),
}));

import { SkillExecutor } from './skill-executor.js';
import { registerSkill, _resetRegistry } from '../../skills/skill-registry.js';
import { SubagentManager } from '../subagent.js';
import * as SubagentExecutorModule from './subagent-executor.js';
import * as promptLoader from '../../skills/_lib/prompt-loader.js';
import * as nestingModule from './nesting.js';
import {
  onTrustedSkillComplete,
  offTrustedSkillComplete,
} from '../_lib/trusted-skill-events.js';
import { registerTrustedSkillName, clearTrustedSkillNamesForTesting } from '../_lib/trusted-skill-registry.js';
import type { TrustedSkillResult } from '../trusted-skill-result.js';
import { buildSkillManifest, type PluginSkillBody } from './skill-bridge.js';
import { RECON_ALLOWED_TOOLS } from './nesting.js';
import { errorMessage } from '../../utils/errors.js';

// Captured at module load, BEFORE any test installs a `vi.spyOn` on the
// namespace export. Since Vitest 3, `vi.spyOn` on an already-spied export
// returns that same spy, so reading `SubagentExecutorModule.SubagentExecutor`
// inside a later test would capture the spy itself and the pass-through
// `new OriginalSubagentExecutor(...)` would recurse forever.
const RealSubagentExecutor = SubagentExecutorModule.SubagentExecutor;

const abortSignal = new AbortController().signal;

function makeCall(input: unknown) {
  return {
    id: 'test-call',
    name: 'skill',
    input,
    signal: abortSignal,
  };
}

describe('SkillExecutor', () => {
  beforeEach(() => {
    _resetRegistry();
    clearTrustedSkillNamesForTesting();
  });

  afterEach(() => {
    clearTrustedSkillNamesForTesting();
  });

  it('should dispatch a registered skill by name', async () => {
    registerSkill({
      name: 'test-skill',
      description: 'A test skill',
      handler: vi.fn().mockResolvedValue('skill output'),
    });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall({ name: 'test-skill', arguments: 'hello' }));
    expect(result.isError).toBeUndefined();
    expect(result.content).toBe('skill output');
  });

  it('refreshes project skills for its cwd before lookup after another session evicts them', async () => {
    const cwdA = mkdtempSync(join(tmpdir(), 'skill-executor-session-a-'));
    const cwdB = mkdtempSync(join(tmpdir(), 'skill-executor-session-b-'));
    const skillDir = join(cwdA, '.afk', 'skills', 'session-a-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: session-a-skill\ndescription: Session A only\ncontext: load\n---\n# Session A body\n',
    );

    try {
      const executorA = new SkillExecutor({
        parentSession: {
          sessionId: 'session-a',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        cwd: cwdA,
      });

      expect(buildSkillManifest([], { cwd: cwdA })).toContain('session-a-skill');
      expect(buildSkillManifest([], { cwd: cwdB })).not.toContain('session-a-skill');

      const result = await executorA.execute(makeCall({ name: 'session-a-skill' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain('# Session A body');
    } finally {
      rmSync(cwdA, { recursive: true });
      rmSync(cwdB, { recursive: true });
    }
  });

  it('should pass arguments to the skill handler', async () => {
    const handler = vi.fn().mockResolvedValue('ok');
    registerSkill({ name: 'arg-skill', description: 'test', handler });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    await executor.execute(makeCall({ name: 'arg-skill', arguments: 'my args' }));
    expect(handler).toHaveBeenCalledWith('my args', expect.anything(), expect.any(Object));
  });

  it('should pass apiKey + model defaults via ctx so handlers can fork sub-agents', async () => {
    const handler = vi.fn().mockResolvedValue('ok');
    registerSkill({ name: 'ctx-skill', description: 'test', handler });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
      apiKey: 'sk-test-token',
      defaultModel: 'sonnet',
      defaultSubagentModel: 'haiku',
    });

    await executor.execute(makeCall({ name: 'ctx-skill' }));

    expect(handler).toHaveBeenCalledWith(
      undefined,
      expect.anything(),
      expect.objectContaining({
        apiKey: 'sk-test-token',
        defaultModel: 'sonnet',
        defaultSubagentModel: 'haiku',
      }),
    );
  });

  it('passes call.id as ctx.callId so inline handlers can anchor forked subagents', async () => {
    // Regression: without ctx.callId, inline-handler forkSubagent calls fall
    // back to `parent.sessionId` (a raw Anthropic UUID), which the stream
    // renderer's parentId resolver can't match to a lane entry. The forked
    // subagent then orphans to root the moment its Done block commits — the
    // "subagent escapes the skill node" visual bug. The fix threads call.id
    // through SkillExecutionContext.callId so handlers can forward it as
    // `parentId: ctx.callId` on every forkSubagent call.
    const handler = vi.fn().mockResolvedValue('ok');
    registerSkill({ name: 'callid-skill', description: 'test', handler });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'parent-session',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    await executor.execute(makeCall({ name: 'callid-skill' }));

    expect(handler).toHaveBeenCalledWith(
      undefined,
      expect.anything(),
      expect.objectContaining({ callId: 'test-call' }),
    );
  });

  it('forwards the witness traceWriter as ctx.traceWriter so skill-forked subagent denials are traced', async () => {
    // Regression: inline handlers (e.g. /diagnose) that fork their OWN
    // SubagentManager need the parent's traceWriter to thread it into the fork,
    // or the child dispatcher's emitHookDecision/emitToolCall no-op and the
    // restrictive-allowlist permission-denials vanish from the witness trace
    // (and the run receipt's refusal tally). The executor must surface its
    // ctx.traceWriter on the SkillExecutionContext handed to the handler.
    const fakeTraceWriter = { write: vi.fn() } as unknown as import('../trace/index.js').TraceWriter;
    const handler = vi.fn().mockResolvedValue('ok');
    registerSkill({ name: 'tracewriter-skill', description: 'test', handler });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'parent-session',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
      traceWriter: fakeTraceWriter,
    });

    await executor.execute(makeCall({ name: 'tracewriter-skill' }));

    expect(handler).toHaveBeenCalledWith(
      undefined,
      expect.anything(),
      expect.objectContaining({ traceWriter: fakeTraceWriter }),
    );
  });

  it('omits ctx.traceWriter when the executor has none (tracing disabled)', async () => {
    const handler = vi.fn().mockResolvedValue('ok');
    registerSkill({ name: 'no-tracewriter-skill', description: 'test', handler });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'parent-session',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    await executor.execute(makeCall({ name: 'no-tracewriter-skill' }));

    const ctxArg = handler.mock.calls[0]?.[2] as { traceWriter?: unknown };
    expect(ctxArg.traceWriter).toBeUndefined();
  });

  it('forwards ctx.workspaceStore to the inline handler so it can seed workspace findings for its own forks (PR #1213)', async () => {
    // Regression (PR #1213): inline registry-skill handlers that fork their own
    // SubagentManager (e.g. /mint phases, /audit-fit) bypass the root manager
    // that carries the workspace store. Without forwarding the store on
    // SkillExecutionContext, those forks cannot receive the sibling-findings
    // preamble (injectWorkspacePreamble) — a silent data-loss regression.
    //
    // We use a plain object as the store stand-in so we avoid importing or
    // constructing the real WorkspaceStore (which requires an SQLite setup).
    // The executor stores and forwards the reference verbatim; identity
    // equality is the correct assertion here, not structural deep-equality.
    const fakeWorkspaceStore = { entries: [] } as unknown as import('../workspace/index.js').WorkspaceStore;
    const handler = vi.fn().mockResolvedValue('ok');
    registerSkill({ name: 'workspace-store-skill', description: 'test', handler });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'parent-session',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
      workspaceStore: fakeWorkspaceStore,
    });

    await executor.execute(makeCall({ name: 'workspace-store-skill' }));

    const ctxArg = handler.mock.calls[0]?.[2] as { workspaceStore?: unknown };
    expect(ctxArg.workspaceStore).toBe(fakeWorkspaceStore);
  });

  it('omits workspaceStore from the handler ctx when the executor has none', async () => {
    const handler = vi.fn().mockResolvedValue('ok');
    registerSkill({ name: 'no-workspace-store-skill', description: 'test', handler });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'parent-session',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    await executor.execute(makeCall({ name: 'no-workspace-store-skill' }));

    const ctxArg = handler.mock.calls[0]?.[2] as { workspaceStore?: unknown };
    expect(ctxArg.workspaceStore).toBeUndefined();
  });

  it('should return error for unknown skill with available list', async () => {
    registerSkill({
      name: 'known-skill',
      description: 'A known skill',
      handler: vi.fn().mockResolvedValue('ok'),
    });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall({ name: 'nonexistent' }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not found');
    expect(result.content).toContain('known-skill');
  });

  it('should return error for missing name field', async () => {
    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall({ arguments: 'no name' }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('name');
  });

  it('should return error for non-object input', async () => {
    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall('not-an-object'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('must be an object');
  });

  it('should handle skill handler throwing', async () => {
    registerSkill({
      name: 'throwing-skill',
      description: 'test',
      handler: vi.fn().mockRejectedValue(new Error('skill boom')),
    });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall({ name: 'throwing-skill' }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('skill boom');
  });

  it('regression: a registry-skill execution error PROPAGATES and is not masked as "not found"', async () => {
    // Bug (#499 finding 1): `executeRegistrySkill(...)` used to run INSIDE the
    // try that guards the `getSkill()` lookup, so ANY throw from executing a
    // registry skill (e.g. a forked/loaded-skill setup failure) was swallowed
    // by the `catch {}` and misrouted to plugin lookup — surfacing a
    // misleading `Skill "<name>" not found`. Only the getSkill LOOKUP should be
    // guarded. Here the skill EXISTS (getSkill succeeds) but its execution
    // throws; the error must reach the caller intact.
    registerSkill({
      name: 'registry-exec-boom',
      description: 'test',
      handler: vi.fn(),
    });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    // Force executeRegistrySkill to throw an *unexpected* error (i.e. one not
    // internally converted to an error ToolResult), simulating a setup failure
    // deep in the fork/loaded path. Restore it in `finally` so the spy does not
    // leak into sibling tests (the top-level afterEach does not restore mocks).
    const spy = vi
      .spyOn(
        SkillExecutor.prototype as unknown as {
          executeRegistrySkill: (...a: unknown[]) => Promise<unknown>;
        },
        'executeRegistrySkill',
      )
      .mockRejectedValue(new Error('registry setup exploded'));

    try {
      // The real error must PROPAGATE (the fix moved executeRegistrySkill
      // OUTSIDE the getSkill try/catch). Under the old code the throw was
      // swallowed by `catch {}` and the call resolved to a misleading
      // "not found" ToolResult.
      await expect(executor.execute(makeCall({ name: 'registry-exec-boom' }))).rejects.toThrow(
        'registry setup exploded',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('regression: a genuinely-unknown skill name still falls through to a "not found" error', async () => {
    // The other half of the #499 finding-1 contract: the getSkill LOOKUP throw
    // ("Skill not found") must STILL be caught and fall through to plugin
    // lookup (→ not found here), so legitimate not-found routing is preserved.
    registerSkill({
      name: 'present-skill',
      description: 'test',
      handler: vi.fn().mockResolvedValue('ok'),
    });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall({ name: 'no-such-skill-anywhere' }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not found');
  });

  it('regression: trusted skill complete event fires even when handler throws (HIGH fix)', async () => {
    // Register the skill as trusted in the agent-layer registry.
    registerTrustedSkillName('trusted-throwing');
    registerSkill({
      name: 'trusted-throwing',
      description: 'test',
      handler: vi.fn().mockRejectedValue(new Error('trusted boom')),
    });

    const completedResults: TrustedSkillResult[] = [];
    const listener = (r: TrustedSkillResult) => completedResults.push(r);
    onTrustedSkillComplete(listener);

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    try {
      const result = await executor.execute(makeCall({ name: 'trusted-throwing' }));
      // The executor swallows the error and returns an error ToolResult.
      expect(result.isError).toBe(true);
      expect(result.content).toContain('trusted boom');
    } finally {
      offTrustedSkillComplete(listener);
    }

    // Complete event must have fired despite the handler throwing.
    expect(completedResults).toHaveLength(1);
    expect(completedResults[0]!.skillName).toBe('trusted-throwing');
    expect(completedResults[0]!.isError).toBe(true);
    expect(completedResults[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('should return abort for already-aborted signal', async () => {
    const aborted = AbortSignal.abort();
    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute({
      id: 'test',
      name: 'skill',
      input: { name: 'any' },
      signal: aborted,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('aborted');
  });

  describe('depth gating', () => {
    it('should allow skills when depth < maxDepth', async () => {
      registerSkill({
        name: 'shallow-skill',
        description: 'test',
        handler: vi.fn().mockResolvedValue('ok'),
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        depth: 1,
        maxDepth: 3,
      });

      const result = await executor.execute(makeCall({ name: 'shallow-skill' }));
      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('ok');
    });

    it('should block skills when depth >= maxDepth', async () => {
      registerSkill({
        name: 'blocked-skill',
        description: 'test',
        handler: vi.fn().mockResolvedValue('should not run'),
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        depth: 3,
        maxDepth: 3,
      });

      const result = await executor.execute(makeCall({ name: 'blocked-skill' }));
      expect(result.isError).toBe(true);
      expect(result.content).toContain('nesting depth');
      expect(result.content).toContain('3');
    });

    it('should use DEFAULT_MAX_NESTING_DEPTH when maxDepth not specified', async () => {
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        depth: 3,
      });

      const result = await executor.execute(makeCall({ name: 'any-skill' }));
      expect(result.isError).toBe(true);
      expect(result.content).toContain('nesting depth');
    });

    it('should allow skills at root depth (no depth specified)', async () => {
      registerSkill({
        name: 'root-skill',
        description: 'test',
        handler: vi.fn().mockResolvedValue('root ok'),
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'root-skill' }));
      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('root ok');
    });
  });

  it('should stringify non-string handler results', async () => {
    registerSkill({
      name: 'json-skill',
      description: 'test',
      handler: vi.fn().mockResolvedValue({ key: 'value', count: 42 }),
    });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall({ name: 'json-skill' }));
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content)).toEqual({ key: 'value', count: 42 });
  });

  describe('fork context', () => {
    it('should fork a subagent for skill with context: fork', async () => {
      const mockHandler = vi.fn();
      registerSkill({
        name: 'fork-skill',
        description: 'test',
        context: 'fork',
        handler: mockHandler,
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'forked-result-text' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
      });

      const result = await executor.execute(makeCall({ name: 'fork-skill', arguments: 'test args' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('forked-result-text');
      expect(mockForkSubagent).toHaveBeenCalledOnce();
      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          parent: expect.objectContaining({ sessionId: 'parent-123' }),
          config: expect.objectContaining({
            model: 'sonnet',
            systemPrompt: 'fake-system-prompt',
          }),
          idPrefix: 'skill-fork-fork-skill',
          parentId: 'test-call',
          agentType: 'fork-skill',
        }),
      );
      // Handler should not be called for forked skills
      expect(mockHandler).not.toHaveBeenCalled();
    });

    it('should use skill.model override when forking', async () => {
      registerSkill({
        name: 'fork-skill-override',
        description: 'test',
        context: 'fork',
        model: 'opus',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'result' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
      });

      await executor.execute(makeCall({ name: 'fork-skill-override' }));

      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            model: 'opus',
          }),
        }),
      );
    });

    it('should prefer defaultSubagentModel over defaultModel when forking', async () => {
      registerSkill({
        name: 'fork-skill-env-default',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'result' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'opus',
        defaultSubagentModel: 'haiku',
      });

      await executor.execute(makeCall({ name: 'fork-skill-env-default' }));

      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ model: 'haiku' }),
        }),
      );
    });

    it('should not fork for skill with context: inline', async () => {
      const handler = vi.fn().mockResolvedValue('inline-result');
      registerSkill({
        name: 'inline-skill',
        description: 'test',
        context: 'inline',
        handler,
      });

      const mockForkSubagent = vi.fn();
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'inline-skill' }));

      expect(result.content).toBe('inline-result');
      expect(handler).toHaveBeenCalledOnce();
      expect(mockForkSubagent).not.toHaveBeenCalled();
    });

    it('should not fork for skill with undefined context (default to inline)', async () => {
      const handler = vi.fn().mockResolvedValue('default-inline-result');
      registerSkill({
        name: 'default-skill',
        description: 'test',
        handler,
      });

      const mockForkSubagent = vi.fn();
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'default-skill' }));

      expect(result.content).toBe('default-inline-result');
      expect(handler).toHaveBeenCalledOnce();
      expect(mockForkSubagent).not.toHaveBeenCalled();
    });

    it('should return error when fork skill has no system.md', async () => {
      registerSkill({
        name: 'fork-no-prompt',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'other.md': 'not-system',
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'fork-no-prompt' }));

      expect(result.isError).toBe(true);
      expect(result.content).toContain('fork-no-prompt');
      expect(result.content).toContain('prompts/system.md');
    });

    it('should handle fork subagent failure gracefully', async () => {
      registerSkill({
        name: 'fork-fail',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'failed',
          error: { message: 'subagent error' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'fork-fail' }));

      expect(result.isError).toBe(true);
      expect(result.content).toContain('subagent error');
    });

    it('should handle fork exception during forkSubagent call', async () => {
      registerSkill({
        name: 'fork-exception',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockRejectedValue(
        new Error('fork boom'),
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'fork-exception' }));

      expect(result.isError).toBe(true);
      expect(result.content).toContain('fork boom');
    });

    it('cancelled forked registry skill with partial output surfaces partial output and marker (not isError)', async () => {
      registerSkill({
        name: 'fork-cancelled-partial',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'cancelled',
          partialOutput: 'I had analyzed 3 of 10 files when cancelled',
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'fork-cancelled-partial' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain('[skill cancelled mid-flight — partial output preserved below]');
      expect(result.content).toContain('I had analyzed 3 of 10 files when cancelled');
    });

    it('cancelled forked registry skill with NO partial output returns isError=true (regression guard)', async () => {
      registerSkill({
        name: 'fork-cancelled-no-partial',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'cancelled',
          error: { message: 'skill was cancelled' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'fork-cancelled-no-partial' }));

      expect(result.isError).toBe(true);
      expect(result.content).toContain('skill was cancelled');
    });

    it('should pass empty string as user message when no arguments provided', async () => {
      registerSkill({
        name: 'fork-no-args',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      const mockRunToResult = vi.fn().mockResolvedValue({
        status: 'succeeded',
        message: { content: 'result' },
      });

      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: mockRunToResult,
        teardown: vi.fn().mockResolvedValue(undefined),
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      await executor.execute(makeCall({ name: 'fork-no-args' }));

      expect(mockRunToResult).toHaveBeenCalledWith('You are now executing the fork-no-args skill. Its instructions are in your system prompt. Start the work directly with your tools; do not call the `skill` tool for fork-no-args.');
    });

    it('should pass arguments as user message when provided', async () => {
      registerSkill({
        name: 'fork-with-args',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      const mockRunToResult = vi.fn().mockResolvedValue({
        status: 'succeeded',
        message: { content: 'result' },
      });

      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: mockRunToResult,
        teardown: vi.fn().mockResolvedValue(undefined),
      });

      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      await executor.execute(makeCall({ name: 'fork-with-args', arguments: 'my custom args' }));

      // Regression guard: args must NOT displace the anchor. When they did, the
      // fork's only instruction was a task brief, which it could satisfy by
      // re-dispatching the skill it already was. Both parts must be present, and
      // the args must survive verbatim for SKILL.md bodies that grep them.
      const sent = mockRunToResult.mock.calls[0]?.[0] as string;
      expect(sent).toContain(
        'You are now executing the fork-with-args skill. Its instructions are in your system prompt. Start the work directly with your tools; do not call the `skill` tool for fork-with-args.',
      );
      expect(sent).toContain('my custom args');
      expect(sent.indexOf('You are now executing the fork-with-args skill')).toBeLessThan(
        sent.indexOf('my custom args'),
      );
    });

    // Worktree-cwd propagation through the `skill` tool dispatch path.
    //
    // External constraint: skills invoked via the `skill` tool — `/diagnose`,
    // `/mint`, `/gather`, etc. — spawn their internal subagents through a
    // per-call SubagentManager constructed inside the executor (see
    // skill-executor.ts:executeForkedRegistrySkill / executePluginSkill).
    // Before this fix, that manager was instantiated with no `cwd` —
    // `parentCwd` undefined — so SubagentManager.forkSubagent silently
    // omitted `cwd` from the child config. The child's bash/grep/read_file
    // then resolved against `process.cwd()` (host repo), defeating
    // `afk --worktree` isolation for the entire skill dispatch tree.
    //
    // This test pins the fix by capturing the manager instance via
    // forkSubagent's `this` binding and asserting `parentCwd` matches the
    // configured worktree cwd.
    it('forwards ctx.cwd to the per-call SubagentManager (worktree isolation for skill subagents)', async () => {
      registerSkill({
        name: 'fork-skill-cwd',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      let capturedManager: SubagentManager | undefined;
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        function (this: SubagentManager) {
          capturedManager = this;
          return Promise.resolve({
            id: 'h',
            runToResult: vi.fn().mockResolvedValue({
              status: 'succeeded',
              message: { content: 'ok' },
            }),
            teardown: vi.fn().mockResolvedValue(undefined),
          }) as any;
        } as any,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        cwd: '/tmp/wt/feat-x',
      });

      const result = await executor.execute(makeCall({ name: 'fork-skill-cwd' }));

      expect(result.isError).toBeUndefined();
      expect(capturedManager).toBeDefined();
      // The per-call manager constructed inside executeForkedRegistrySkill
      // must carry cwd so its forkSubagent injects cwd into the skill
      // subagent's config (subagent.ts:291-297). Without this, the skill
      // subagent's bash/grep/read_file fall back to process.cwd().
      expect((capturedManager as unknown as { parentCwd: string | undefined }).parentCwd)
        .toBe('/tmp/wt/feat-x');
    });

    // setCwd re-anchors mid-session: a born-named `afk -w` worktree is created
    // on turn 1, after the SkillExecutor was constructed in the launch dir.
    // Without re-anchoring, skill subagents keep resolving against the launch
    // dir (host repo).
    it('setCwd re-anchors the per-call SubagentManager for skill subagents', async () => {
      registerSkill({
        name: 'fork-skill-setcwd',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });

      let capturedManager: SubagentManager | undefined;
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        function (this: SubagentManager) {
          capturedManager = this;
          return Promise.resolve({
            id: 'h',
            runToResult: vi.fn().mockResolvedValue({
              status: 'succeeded',
              message: { content: 'ok' },
            }),
            teardown: vi.fn().mockResolvedValue(undefined),
          }) as any;
        } as any,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        cwd: '/tmp/launch/dir',
      });

      executor.setCwd('/tmp/launch/dir/.afk-worktrees/afk-xyz');

      const result = await executor.execute(makeCall({ name: 'fork-skill-setcwd' }));

      expect(result.isError).toBeUndefined();
      expect((capturedManager as unknown as { parentCwd: string | undefined }).parentCwd)
        .toBe('/tmp/launch/dir/.afk-worktrees/afk-xyz');
    });
  });

  describe('trace origin surface threading (#469)', () => {
    // Regression (follow-up to #468): skill-forked subagents recorded
    // origin:'unknown' in the witness trace because the owning surface was
    // never threaded into the per-call fork manager (fork-dispatch.ts). The
    // manager must inherit `surface` like traceWriter/cwd so forkSubagent's
    // parentSurface fill (subagent.ts) stamps the skill subagent's
    // config.surface → deriveOrigin returns the real cli/telegram/daemon
    // instead of 'unknown'. Mirrors child-config.test.ts's #468 surface tests.
    function setupSurfaceCapture(): () => SubagentManager | undefined {
      registerSkill({
        name: 'fork-skill-surface',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });
      let capturedManager: SubagentManager | undefined;
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        function (this: SubagentManager) {
          capturedManager = this;
          return Promise.resolve({
            id: 'h',
            runToResult: vi.fn().mockResolvedValue({
              status: 'succeeded',
              message: { content: 'ok' },
            }),
            teardown: vi.fn().mockResolvedValue(undefined),
          }) as any;
        } as any,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
      return () => capturedManager;
    }

    it('forwards the owning surface to the per-call fork manager', async () => {
      const getManager = setupSurfaceCapture();
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        surface: 'cli',
      });

      const result = await executor.execute(makeCall({ name: 'fork-skill-surface' }));

      expect(result.isError).toBeUndefined();
      // parentSurface === 'cli' is what lets forkSubagent fill the skill
      // subagent's config.surface, so deriveOrigin('cli') → 'cli' in the trace
      // rather than deriveOrigin(undefined) → 'unknown' (the #469 bug).
      expect((getManager() as unknown as { parentSurface: string | undefined }).parentSurface)
        .toBe('cli');
    });

    it('omits surface from the fork manager when the host surface is unset', async () => {
      const getManager = setupSurfaceCapture();
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
      });

      const result = await executor.execute(makeCall({ name: 'fork-skill-surface' }));

      expect(result.isError).toBeUndefined();
      expect((getManager() as unknown as { parentSurface: unknown }).parentSurface)
        .toBeUndefined();
    });
  });

  describe('getPluginSkillBody — cwd cache invalidation (regression)', () => {
    // Regression: PR #418 threaded cwd into the FIRST population of the
    // lazy `pluginBodies` cache but did not invalidate it on setCwd(), so a
    // plugin skill dispatched after a mid-session cwd change (REPL worktree
    // auto-naming, `worktree-autoname.ts`) would keep returning a stale
    // project-A plugin body even though the session has moved to project B.
    it('setCwd() clears the cached pluginBodies map so the next lookup re-resolves under the new cwd', () => {
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-cwd-invalidate',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        cwd: '/tmp/launch/dir',
      });

      // Simulate a prior plugin-skill dispatch that already populated the
      // lazy cache (same cache-injection idiom used elsewhere in this file,
      // e.g. the `pluginBodies` assignments in the fork-dispatch tests below)
      // — bypasses the real disk scan so this stays a pure unit test of the
      // invalidation contract itself.
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([
          [
            'stale-plugin',
            { body: 'stale body from project A', pluginPath: '/tmp/launch/dir/.afk/plugins/stale', context: 'load' },
          ],
        ]);

      executor.setCwd('/tmp/launch/dir/.afk-worktrees/afk-xyz');

      // Before the fix, setCwd() only reassigned `currentCwd` and left the
      // stale Map in place, so a plugin skill dispatched post-cwd-change
      // would keep resolving project A's body (or wrongly report the new
      // project's own plugin skill as "not found").
      expect(
        (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies,
      ).toBeNull();
    });
  });

  describe('resolveApiKeyForModel — per-model credential resolution (skill fork path)', () => {
    // Regression: "Anthropic child starves when parent is OpenAI-routed."
    // Same root cause as subagent-executor.test.ts's block — the skill-dispatch
    // fork is the *other* path that starved. The skill child's credential
    // flows to `new SubagentManager({ apiKey })` (stored as parentApiKey,
    // subagent.ts:204/216) and is used at forkSubagent (subagent.ts:347:
    // `options.config.apiKey || this.parentApiKey`). We capture the per-call
    // manager via forkSubagent's `this` binding and assert parentApiKey —
    // mirrors the `parentCwd` worktree-isolation test above.

    function captureManagerOnFork(): { get: () => SubagentManager | undefined } {
      let captured: SubagentManager | undefined;
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        function (this: SubagentManager) {
          captured = this;
          return Promise.resolve({
            id: 'h',
            runToResult: vi.fn().mockResolvedValue({
              status: 'succeeded',
              message: { content: 'ok' },
            }),
            teardown: vi.fn().mockResolvedValue(undefined),
          }) as any;
        } as any,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
      return { get: () => captured };
    }

    it('resolves the skill child apiKey by the child model via the injected resolver', async () => {
      registerSkill({ name: 'fork-skill-cred', description: 'test', context: 'fork', handler: vi.fn() });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({ 'system.md': 'fake-system-prompt' });
      const capture = captureManagerOnFork();

      // Parent is OpenAI-routed (ctx.apiKey is the OpenAI cred). The skill
      // child defaults to 'sonnet' (Anthropic) and must get the Anthropic
      // credential from the resolver, not ctx.apiKey.
      const resolveApiKeyForModel = vi.fn((model: string) =>
        model === 'sonnet' ? 'anthropic-keychain-token' : 'openai-key',
      );

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        apiKey: 'openai-key',
        resolveApiKeyForModel,
      });

      const result = await executor.execute(makeCall({ name: 'fork-skill-cred' }));

      expect(result.isError).toBeUndefined();
      expect(resolveApiKeyForModel).toHaveBeenCalledWith('sonnet');
      const mgr1 = capture.get() as unknown as { parentApiKey: (() => string | undefined) | undefined };
      expect(typeof mgr1.parentApiKey).toBe('function');
      expect(mgr1.parentApiKey!()).toBe('anthropic-keychain-token');
    });

    it('calls resolveCredentialForModel directly when no resolver is injected', async () => {
      // New behavior (refactor/relocate-credential-resolver): when no
      // resolveApiKeyForModel is injected, the executor calls
      // resolveCredentialForModel from the agent layer directly — rather than
      // falling back to ctx.apiKey. The mock returns 'resolved-test-credential'.
      registerSkill({ name: 'fork-skill-legacy', description: 'test', context: 'fork', handler: vi.fn() });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({ 'system.md': 'fake-system-prompt' });
      const capture = captureManagerOnFork();

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-123',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        apiKey: 'parent-key',
      });

      await executor.execute(makeCall({ name: 'fork-skill-legacy' }));

      expect(mockResolveCredentialForModel).toHaveBeenCalledWith('sonnet');
      const mgr2 = capture.get() as unknown as { parentApiKey: (() => string | undefined) | undefined };
      expect(typeof mgr2.parentApiKey).toBe('function');
      expect(mgr2.parentApiKey!()).toBe('resolved-test-credential');
    });
  });

  describe('handle teardown — trace sealing', () => {
    // Regression: SkillExecutor's `finally` block must call
    // `handle.teardown()` for every fork. Without it, the child
    // AgentSession's `session.close()` is never invoked, which means
    // `dispatchSessionEndOnce()` doesn't run, which means neither the
    // `closure` event nor the `session_sealed` event is written to the
    // child's witness trace. Downstream impact: `closure-anomaly` and
    // any future detector keyed off terminal events is blinded to most
    // sessions.
    //
    // `manager.teardownAll()` is NOT sufficient — by the time `finally`
    // executes, a successfully-completed handle has already self-removed
    // from `manager.active` via the `onTerminal` closure
    // (subagent.ts:340-343). The fix is documented at subagent.ts:412-414.
    //
    // Mirrors `subagent-executor.test.ts:542-574` — keep these two test
    // blocks in symmetry. If you change one, change the other.

    function setupForkedRegistrySkill(skillName: string, runResult: unknown) {
      registerSkill({
        name: skillName,
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });
      const teardown = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue(runResult),
        teardown,
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-tx',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });
      return { executor, teardown };
    }

    it('forked registry skill: teardown called on succeeded result', async () => {
      const { executor, teardown } = setupForkedRegistrySkill('teardown-ok', {
        status: 'succeeded',
        message: { content: 'ok' },
      });
      await executor.execute(makeCall({ name: 'teardown-ok' }));
      expect(teardown).toHaveBeenCalledTimes(1);
    });

    it('forked registry skill: teardown called on failed result', async () => {
      const { executor, teardown } = setupForkedRegistrySkill('teardown-fail', {
        status: 'failed',
        error: { message: 'subagent boom' },
      });
      await executor.execute(makeCall({ name: 'teardown-fail' }));
      expect(teardown).toHaveBeenCalledTimes(1);
    });

    it('forked registry skill: teardown called on cancelled-with-partial result', async () => {
      const { executor, teardown } = setupForkedRegistrySkill('teardown-cancel', {
        status: 'cancelled',
        partialOutput: 'partial work',
      });
      await executor.execute(makeCall({ name: 'teardown-cancel' }));
      expect(teardown).toHaveBeenCalledTimes(1);
    });

    it('forked registry skill: teardown called when runToResult throws', async () => {
      registerSkill({
        name: 'teardown-throw',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });
      const teardown = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockRejectedValue(new Error('runtime boom')),
        teardown,
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-tx',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });
      const result = await executor.execute(makeCall({ name: 'teardown-throw' }));
      expect(result.isError).toBe(true);
      expect(teardown).toHaveBeenCalledTimes(1);
    });

    it('forked registry skill: finally block survives forkSubagent itself throwing', async () => {
      // Regression for the `| undefined` guard added to skill-executor.ts.
      // If forkSubagent throws (e.g. `new AgentSession()` constructor error,
      // per subagent.ts:316-320), `handle` is still undefined when finally
      // runs. The guard prevents a TypeError that would mask the real cause.
      registerSkill({
        name: 'fork-throw-guard',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockRejectedValue(
        new Error('fork-construction boom'),
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-tx',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });
      const result = await executor.execute(makeCall({ name: 'fork-throw-guard' }));
      // The real error message must reach the caller — NOT a
      // "Cannot read properties of undefined (reading 'teardown')" mask.
      expect(result.isError).toBe(true);
      expect(result.content).toContain('fork-construction boom');
    });

    function setupPluginSkill(skillName: string, runResult: unknown) {
      const teardown = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue(runResult),
        teardown,
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-tx',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([[skillName, { body: 'plugin body text', pluginPath: '/fake/plugin', context: 'fork' }]]);
      return { executor, teardown };
    }

    it('plugin skill: teardown called on succeeded result', async () => {
      const { executor, teardown } = setupPluginSkill('plugin-ok', {
        status: 'succeeded',
        message: { content: 'ok' },
      });
      await executor.execute(makeCall({ name: 'plugin-ok' }));
      expect(teardown).toHaveBeenCalledTimes(1);
    });

    it('plugin skill: teardown called on failed result', async () => {
      const { executor, teardown } = setupPluginSkill('plugin-fail', {
        status: 'failed',
        error: { message: 'plugin boom' },
      });
      await executor.execute(makeCall({ name: 'plugin-fail' }));
      expect(teardown).toHaveBeenCalledTimes(1);
    });

    it('plugin skill: teardown called when runToResult throws', async () => {
      const teardown = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockRejectedValue(new Error('plugin runtime boom')),
        teardown,
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-tx',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['plugin-throw', { body: 'plugin body', pluginPath: '/fake/plugin', context: 'fork' }]]);

      const result = await executor.execute(makeCall({ name: 'plugin-throw' }));
      expect(result.isError).toBe(true);
      expect(teardown).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // In-turn SubagentStop injectContext append (skill-executor.ts:
  // runForkedSkillToResult finally, ~1178-1192).
  //
  // When a forked skill's SubagentStop hook produces injectContext (e.g. the
  // shadow-verify nudge), that note must be delivered IN-TURN — appended to
  // THIS skill's tool_result content — not via the parent's deferred
  // input-stream queue. The driver coordinates this by calling
  // `teardown({ deferInjectContextToCaller: true })` (suppresses the queue
  // push and records the note) and then, in its finally, appending
  // `handle.getLastStopInjectContext()` to the completion ToolResult it
  // hoisted into `toolResult`. Follow-up to #387; #391.
  //
  // Mirrors `subagent-executor.test.ts` ("in-turn SubagentStop injectContext
  // delivery") — the `agent` tool's analogous append lives in
  // subagent/foreground-promotion.ts. Keep the two suites in symmetry: the
  // skill path differs only in that its failure payload is a plain error
  // string (not the subagent JSON envelope), and its catch-path leaves
  // `toolResult` unset so the note is intentionally dropped for that stop.
  // -------------------------------------------------------------------------
  describe('in-turn SubagentStop injectContext append', () => {
    // Fork a `context: 'fork'` registry skill (→ executeForkedRegistrySkill →
    // runForkedSkillToResult) with a handle whose SubagentStop note is
    // whatever `injectContext` we pass. `injectContext: undefined` (the
    // default) means the handle still exposes `getLastStopInjectContext` but
    // it returns undefined — exercising the "no note" branch without removing
    // the getter (which would instead hit the `?.` short-circuit).
    function setupForkedSkillWithInject(
      skillName: string,
      runResult: unknown,
      injectContext: string | undefined,
    ) {
      registerSkill({
        name: skillName,
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });
      const teardown = vi.fn().mockResolvedValue(undefined);
      const getLastStopInjectContext = vi.fn().mockReturnValue(injectContext);
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue(runResult),
        teardown,
        getLastStopInjectContext,
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-inject',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });
      return { executor, teardown, getLastStopInjectContext };
    }

    // CORE ASSERTION: succeeded run + non-empty SubagentStop note ⇒ the
    // returned tool_result.content ENDS WITH `\n\n<injectContext>` appended
    // to the skill's own output.
    it('appends the injectContext to the returned tool_result (success path)', async () => {
      const nudge = '[framework-generated context: shadow-verify nudge]';
      const { executor, teardown, getLastStopInjectContext } = setupForkedSkillWithInject(
        'inject-success',
        { status: 'succeeded', message: { content: 'skill findings' } },
        nudge,
      );

      const result = await executor.execute(makeCall({ name: 'inject-success' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toBe(`skill findings\n\n---\n\n${nudge}`);
      expect(result.content.endsWith(`\n\n---\n\n${nudge}`)).toBe(true);
      // Delivered exactly once, via the caller-deferred channel.
      expect(teardown).toHaveBeenCalledWith({ deferInjectContextToCaller: true });
      expect(getLastStopInjectContext).toHaveBeenCalled();
    });

    // NEGATIVE: no note produced (getter returns undefined) ⇒ content
    // unchanged, and no stray `\n\n` separator is introduced.
    it('leaves content unchanged when no injectContext is produced', async () => {
      const { executor } = setupForkedSkillWithInject(
        'inject-none',
        { status: 'succeeded', message: { content: 'plain body' } },
        undefined,
      );

      const result = await executor.execute(makeCall({ name: 'inject-none' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('plain body');
      expect(result.content).not.toContain('\n\n');
    });

    // NEGATIVE: empty-string note ⇒ the `injectContext.length > 0` guard
    // suppresses the append (no trailing separator).
    it('does not append when getLastStopInjectContext returns an empty string', async () => {
      const { executor } = setupForkedSkillWithInject(
        'inject-empty',
        { status: 'succeeded', message: { content: 'body only' } },
        '',
      );

      const result = await executor.execute(makeCall({ name: 'inject-empty' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('body only');
      expect(result.content).not.toContain('\n\n');
    });

    // ERROR PATH (failed result, toolResult IS defined): the driver assigns
    // `toolResult = { content: errorMessage, isError: true }` before the
    // finally runs, so the note is still appended to the error string.
    it('appends the injectContext to the error content on a failed result', async () => {
      const nudge = 'verify: this failure';
      const { executor } = setupForkedSkillWithInject(
        'inject-failed',
        { status: 'failed', error: { message: 'subagent boom' } },
        nudge,
      );

      const result = await executor.execute(makeCall({ name: 'inject-failed' }));

      expect(result.isError).toBe(true);
      expect(result.content).toBe(`subagent boom\n\n---\n\n${nudge}`);
    });

    // CATCH PATH (runToResult throws, toolResult stays undefined): the note is
    // intentionally dropped for that stop — the error string is the signal.
    // Pins the documented "nothing to append to" branch in the finally.
    it('does NOT append when runToResult throws (toolResult never assigned)', async () => {
      const nudge = 'verify: should not appear';
      const teardown = vi.fn().mockResolvedValue(undefined);
      const getLastStopInjectContext = vi.fn().mockReturnValue(nudge);
      registerSkill({
        name: 'inject-throw',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake-system-prompt',
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockRejectedValue(new Error('runtime boom')),
        teardown,
        getLastStopInjectContext,
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-inject',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'inject-throw' }));

      expect(result.isError).toBe(true);
      expect(result.content).toContain('runtime boom');
      expect(result.content).not.toContain(nudge);
    });
  });

  describe('renderer-nesting contract (parentId + agentType)', () => {
    // Pins the contract between SkillExecutor and StreamRenderer.process()'s
    // 3-way parentId resolver. Mirrors ComposeExecutor (compose-executor.ts:
    // 220-232). Without `parentId: call.id`, the synthesized `Agent(<label>)`
    // entry resolves to path 3 (unresolved) and renders at root — sibling to
    // the `◆ skill` entry, not nested under it. The visible symptom is
    // "nothing under the skill row" even when the child IS emitting events.
    //
    // If this test fails, do NOT just update the assertion — the renderer
    // nesting depends on this contract, and silently breaking it ships a
    // regression with no other test failures.

    it('plugin-skill fork passes parentId=call.id and agentType=skillName to forkSubagent', async () => {
      // Plugin path is the one users hit with `/research`, `/forge`, etc.
      // when those live in ~/.afk/plugins/. We populate the executor's
      // private `pluginBodies` cache directly so we don't need to spin up a
      // fake plugin manifest just to exercise the fork plumbing — the
      // discovery layer is tested elsewhere; what we care about here is
      // that `executePluginSkill` threads parentId/agentType through.

      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'plugin-result' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(mockForkSubagent);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'parent-456',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
      });

      // Pre-populate the cache so `getPluginSkillBody` returns a body for
      // our synthetic name without invoking `discoverPluginSkillBodies`.
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['nest-pin-plugin', { body: 'plugin-body-text', pluginPath: '/fake/plugin', context: 'fork' }]]);

      await executor.execute(makeCall({ name: 'nest-pin-plugin' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          // Load-bearing: tool_use_id of THIS skill call, not the parent
          // session UUID. StreamRenderer's path 2 fires on this value.
          parentId: 'test-call',
          // Renderer label for the synthetic Agent(<label>) entry.
          agentType: 'nest-pin-plugin',
          idPrefix: 'skill-nest-pin-plugin',
        }),
      );
    });
  });

  /**
   * Regression coverage for the nested-dispatch wiring fix.
   *
   * Before this fix, `executePluginSkill` and `executeForkedRegistrySkill`
   * forked their child with `config: { model, systemPrompt }` only — no
   * `provider` override. The child fell back to the bare
   * `AnthropicDirectProvider` singleton, whose tool schema omits `agent`
   * and `skill` (anthropic-direct/index.ts: schemas only include those
   * tools when `opts.subagentExecutor`/`opts.skillExecutor` are present).
   * Skill children silently lost the ability to fan out, and any SKILL.md
   * that instructed the model to "dispatch sub-agents via the Agent tool"
   * (e.g. the example-plugin `/ceiling-test` skill's 20-parallel hypothesis
   * wave) became un-executable as written — the model fell back to inline
   * Write/Bash work, defeating the orchestration premise.
   *
   * These tests assert that when SkillExecutor is constructed WITH the
   * factories, the forked child config carries a `provider` value so the
   * child's tool schema is wired for nested dispatch, and that when the
   * factories are absent (or the depth ceiling is hit), the child config
   * omits `provider` and the child falls back gracefully.
   */
  describe('nested dispatch wiring (childProviderFactory)', () => {
    function captureForkConfig(): { mockForkSubagent: ReturnType<typeof vi.fn> } {
      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'ok' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
        mockForkSubagent,
      );
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
      return { mockForkSubagent };
    }

    it('forwards childProviderFactory into the plugin-skill child config', async () => {
      const { mockForkSubagent } = captureForkConfig();
      const sentinelProvider = { name: 'sentinel-child-provider' } as unknown;
      const childProviderFactory = vi.fn().mockReturnValue(sentinelProvider);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        pluginConfigs: undefined,
        childProviderFactory: childProviderFactory as never,
      });

      // Stub the plugin body lookup so executePluginSkill is reached.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (executor as any).pluginBodies = new Map([['nested', { body: 'fake plugin body', pluginPath: '/fake/plugin', context: 'fork' }]]);

      await executor.execute(makeCall({ name: 'nested', arguments: 'go' }));

      expect(childProviderFactory).toHaveBeenCalledOnce();
      // The forked child config should carry the factory's return value as
      // `provider`. Without this, the child's `AnthropicDirectProvider`
      // would lack the `agent`/`skill` tools.
      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ provider: sentinelProvider }),
          idPrefix: 'skill-nested',
        }),
      );
    });

    it('forwards childProviderFactory into the forked-registry-skill child config', async () => {
      const { mockForkSubagent } = captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake prompt',
      });
      registerSkill({
        name: 'forked-with-factory',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      const sentinelProvider = { name: 'sentinel' } as unknown;
      const childProviderFactory = vi.fn().mockReturnValue(sentinelProvider);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: childProviderFactory as never,
      });

      await executor.execute(makeCall({ name: 'forked-with-factory' }));

      expect(childProviderFactory).toHaveBeenCalledOnce();
      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ provider: sentinelProvider }),
        }),
      );
    });

    it('omits provider when no childProviderFactory is configured (back-compat)', async () => {
      const { mockForkSubagent } = captureForkConfig();

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (executor as any).pluginBodies = new Map([['no-factory', { body: 'body', pluginPath: '/fake/plugin', context: 'fork' }]]);

      await executor.execute(makeCall({ name: 'no-factory' }));

      const forkCall = mockForkSubagent.mock.calls[0]?.[0];
      expect(forkCall?.config?.provider).toBeUndefined();
    });

    it('omits provider when depth has reached maxDepth (graceful degradation)', async () => {
      const { mockForkSubagent } = captureForkConfig();
      const childProviderFactory = vi.fn().mockReturnValue({ name: 'should-not-be-used' });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        childProviderFactory: childProviderFactory as never,
        depth: 3,
        maxDepth: 3,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (executor as any).pluginBodies = new Map([['deep', { body: 'body', pluginPath: '/fake/plugin', context: 'fork' }]]);

      await executor.execute(makeCall({ name: 'deep' }));

      // Factory should NOT fire at the depth ceiling — child loses nesting
      // tools rather than recursing past maxDepth.
      expect(childProviderFactory).not.toHaveBeenCalled();
      const forkCall = mockForkSubagent.mock.calls[0]?.[0];
      expect(forkCall?.config?.provider).toBeUndefined();
    });

    it('propagates baseUrl into the SubagentExecutor defaultConfig for grandchild sessions (depth ≥ 1)', async () => {
      // Regression test for: buildForkedChildConfig dropped baseUrl from the
      // SubagentExecutor defaultConfig, causing grandchild sessions (depth ≥ 1
      // agent-tool dispatches from inside a forked skill) to silently revert to
      // api.anthropic.com instead of hitting the local shim.
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake prompt',
      });
      registerSkill({
        name: 'baseurl-propagation-skill',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      const capturedCtorArgs: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>[] = [];
      const OriginalSubagentExecutor = RealSubagentExecutor;
      vi.spyOn(SubagentExecutorModule, 'SubagentExecutor').mockImplementation(
        function (...args: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>) {
          capturedCtorArgs.push(args);
          return new OriginalSubagentExecutor(...args);
        },
      );

      const LOCAL_BASE_URL = 'http://127.0.0.1:11434';
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        baseUrl: LOCAL_BASE_URL,
        childProviderFactory: vi.fn().mockReturnValue({ name: 'sentinel' }) as never,
      });

      await executor.execute(makeCall({ name: 'baseurl-propagation-skill' }));

      // The SubagentExecutor constructed inside buildForkedChildConfig must
      // carry baseUrl in its defaultConfig so grandchild agent-tool dispatches
      // hit the local shim, not api.anthropic.com.
      expect(capturedCtorArgs.length).toBeGreaterThan(0);
      const firstCtorCall = capturedCtorArgs[0];
      expect(firstCtorCall).toBeDefined();
      const ctorOpts = firstCtorCall?.[0];
      expect(ctorOpts?.defaultConfig).toMatchObject({ baseUrl: LOCAL_BASE_URL });
    });

    it('propagates openaiBaseUrl into the SubagentExecutor defaultConfig for grandchild sessions (depth ≥ 1)', async () => {
      // Regression test (PR #413 review): buildForkedChildConfig threaded
      // baseUrl (anthropic) but DROPPED openaiBaseUrl from the SubagentExecutor
      // defaultConfig. Because subagent-executor.ts's depth-cap restricted-
      // provider fallback reads `defaultConfig.openaiBaseUrl`, an OpenAI-routed
      // great-grandchild dispatched at the cap from inside a forked skill
      // silently reverted to api.openai.com (where a non-OpenAI key 401s).
      // Mirrors the baseUrl peer test directly above.
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake prompt',
      });
      registerSkill({
        name: 'openai-baseurl-propagation-skill',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      const capturedCtorArgs: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>[] = [];
      const OriginalSubagentExecutor = RealSubagentExecutor;
      vi.spyOn(SubagentExecutorModule, 'SubagentExecutor').mockImplementation(
        function (...args: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>) {
          capturedCtorArgs.push(args);
          return new OriginalSubagentExecutor(...args);
        },
      );

      const OPENAI_BASE_URL = 'https://opencode.ai/zen/go/v1';
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        openaiBaseUrl: OPENAI_BASE_URL,
        childProviderFactory: vi.fn().mockReturnValue({ name: 'sentinel' }) as never,
      });

      await executor.execute(makeCall({ name: 'openai-baseurl-propagation-skill' }));

      // The SubagentExecutor constructed inside buildForkedChildConfig must
      // carry openaiBaseUrl in its defaultConfig so an OpenAI-routed grandchild
      // agent-tool dispatch at the depth cap hits the configured endpoint, not
      // api.openai.com.
      expect(capturedCtorArgs.length).toBeGreaterThan(0);
      const firstCtorCall = capturedCtorArgs[0];
      expect(firstCtorCall).toBeDefined();
      const ctorOpts = firstCtorCall?.[0];
      expect(ctorOpts?.defaultConfig).toMatchObject({ openaiBaseUrl: OPENAI_BASE_URL });
    });

    it('propagates backgroundRegistry into the SubagentExecutor for skill-forked subagents', async () => {
      // Regression test for: when a `/research`-style plugin skill's
      // subagent called `agent` with `mode:"background"` (the SKILL.md
      // "Dispatch N sub-agents in parallel" idiom), the SubagentExecutor
      // built inside SkillExecutor.buildForkedChildConfig was constructed
      // without a backgroundRegistry. That caused fast-fail with the
      // 163-byte "BackgroundAgentRegistry is not wired" error in ~24ms,
      // showing up in the tool-lane as `→ agent [subagent] ×2 — 2 errors`.
      //
      // The fix wires backgroundRegistry through SkillExecutorContext
      // → buildForkedChildConfig → SubagentExecutor.ctx.backgroundRegistry
      // so the registry travels root → skill-forked child → grandchild.
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake prompt',
      });
      registerSkill({
        name: 'bg-registry-propagation-skill',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      const capturedCtorArgs: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>[] = [];
      const OriginalSubagentExecutor = RealSubagentExecutor;
      vi.spyOn(SubagentExecutorModule, 'SubagentExecutor').mockImplementation(
        function (...args: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>) {
          capturedCtorArgs.push(args);
          return new OriginalSubagentExecutor(...args);
        },
      );

      // Sentinel registry — identity check is what proves wiring, not behavior.
      const sentinelRegistry = { __sentinel: 'bg-registry' } as never;

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: vi.fn().mockReturnValue({ name: 'sentinel' }) as never,
        backgroundRegistry: sentinelRegistry,
      });

      await executor.execute(makeCall({ name: 'bg-registry-propagation-skill' }));

      expect(capturedCtorArgs.length).toBeGreaterThan(0);
      const firstCtorCall = capturedCtorArgs[0];
      expect(firstCtorCall).toBeDefined();
      const ctorOpts = firstCtorCall?.[0];
      // Identity check: the child SubagentExecutor must receive the SAME
      // registry instance the host passed in. A different instance would
      // mean background jobs spawned inside the skill are invisible to
      // /bgsub:list / /bgsub:join on the parent REPL.
      expect(ctorOpts?.backgroundRegistry).toBe(sentinelRegistry);
    });

    it('omits backgroundRegistry from the SubagentExecutor when none is configured (back-compat)', async () => {
      // chat/threads/telegram surfaces deliberately do not wire a registry;
      // the optional spread in buildForkedChildConfig must omit the key
      // entirely so SubagentExecutorContext.backgroundRegistry stays
      // undefined and background-mode dispatches fast-fail with the
      // documented error rather than passing through a stale registry.
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake prompt',
      });
      registerSkill({
        name: 'no-bg-registry-skill',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      const capturedCtorArgs: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>[] = [];
      const OriginalSubagentExecutor = RealSubagentExecutor;
      vi.spyOn(SubagentExecutorModule, 'SubagentExecutor').mockImplementation(
        function (...args: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>) {
          capturedCtorArgs.push(args);
          return new OriginalSubagentExecutor(...args);
        },
      );

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: vi.fn().mockReturnValue({ name: 'sentinel' }) as never,
        // backgroundRegistry intentionally omitted
      });

      await executor.execute(makeCall({ name: 'no-bg-registry-skill' }));

      expect(capturedCtorArgs.length).toBeGreaterThan(0);
      const firstCtorCall = capturedCtorArgs[0];
      const ctorOpts = firstCtorCall?.[0];
      expect(ctorOpts?.backgroundRegistry).toBeUndefined();
    });

    it('propagates workspaceStore into the SubagentExecutor ctx for fork-skill grandchild agent forks (PR #1213)', async () => {
      // Regression (PR #1213): buildForkedChildConfig threaded workspaceStore
      // into the child SubagentManager (fork-child-config.ts:144) but NOT into
      // the SubagentExecutor ctx. That broke the preamble chain at depth ≥ 3
      // on the fork-skill path: a skill-forked child's `agent` grandchild got
      // a store-less manager. The agent-tool path (child-config.ts) was correct.
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake prompt',
      });
      registerSkill({
        name: 'workspace-store-fork-skill',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      const capturedCtorArgs: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>[] = [];
      const OriginalSubagentExecutor = RealSubagentExecutor;
      vi.spyOn(SubagentExecutorModule, 'SubagentExecutor').mockImplementation(
        function (...args: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>) {
          capturedCtorArgs.push(args);
          return new OriginalSubagentExecutor(...args);
        },
      );

      // Sentinel store — identity check proves wiring, not behavior.
      const sentinelStore = { __sentinel: 'workspace-store' } as never;

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: vi.fn().mockReturnValue({ name: 'sentinel' }) as never,
        workspaceStore: sentinelStore,
      });

      await executor.execute(makeCall({ name: 'workspace-store-fork-skill' }));

      // The SubagentExecutor constructed inside buildForkedChildConfig must
      // carry workspaceStore so a depth-2+ `agent` fork from inside this
      // skill child gets the sibling-findings preamble.
      expect(capturedCtorArgs.length).toBeGreaterThan(0);
      const firstCtorCall = capturedCtorArgs[0];
      expect(firstCtorCall).toBeDefined();
      const ctorOpts = firstCtorCall?.[0];
      expect(ctorOpts?.workspaceStore).toBe(sentinelStore);
    });

    it('omits workspaceStore from the SubagentExecutor ctx when none is configured', async () => {
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({
        'system.md': 'fake prompt',
      });
      registerSkill({
        name: 'no-workspace-store-fork-skill',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });

      const capturedCtorArgs: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>[] = [];
      const OriginalSubagentExecutor = RealSubagentExecutor;
      vi.spyOn(SubagentExecutorModule, 'SubagentExecutor').mockImplementation(
        function (...args: ConstructorParameters<typeof SubagentExecutorModule.SubagentExecutor>) {
          capturedCtorArgs.push(args);
          return new OriginalSubagentExecutor(...args);
        },
      );

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: vi.fn().mockReturnValue({ name: 'sentinel' }) as never,
        // workspaceStore intentionally omitted
      });

      await executor.execute(makeCall({ name: 'no-workspace-store-fork-skill' }));

      expect(capturedCtorArgs.length).toBeGreaterThan(0);
      const firstCtorCall = capturedCtorArgs[0];
      const ctorOpts = firstCtorCall?.[0];
      expect(ctorOpts?.workspaceStore).toBeUndefined();
    });
  });

  describe('read-only skill enforcement (RECON allowlist + readOnlyBash)', () => {
    function captureForkConfig(): { mockForkSubagent: ReturnType<typeof vi.fn> } {
      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'ok' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(mockForkSubagent);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
      return { mockForkSubagent };
    }

    it('passes RECON_ALLOWED_TOOLS + readOnlyBash to the factory for a read-only registry skill', async () => {
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({ 'system.md': 'fake prompt' });
      registerSkill({
        name: 'recon-fork-skill',
        description: 'test',
        context: 'fork',
        readOnly: true,
        handler: vi.fn(),
      });
      const childProviderFactory = vi.fn().mockReturnValue({ name: 'sentinel' });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: childProviderFactory as never,
      });

      await executor.execute(makeCall({ name: 'recon-fork-skill' }));

      expect(childProviderFactory).toHaveBeenCalledOnce();
      const factoryArgs = childProviderFactory.mock.calls[0]?.[0];
      expect(factoryArgs?.allowedTools).toEqual([...RECON_ALLOWED_TOOLS]);
      expect(factoryArgs?.readOnlyBash).toBe(true);
    });

    it('enforces read-only for ground-state by NAME even without the frontmatter flag', async () => {
      // ground-state is in DEFAULT_READ_ONLY_SKILLS, so a registry entry that
      // does NOT set readOnly still gets the recon allowlist + bash gate.
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({ 'system.md': 'fake prompt' });
      registerSkill({
        name: 'ground-state',
        description: 'test',
        context: 'fork',
        // readOnly intentionally omitted — name-keyed enforcement must still fire.
        handler: vi.fn(),
      });
      const childProviderFactory = vi.fn().mockReturnValue({ name: 'sentinel' });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: childProviderFactory as never,
      });

      await executor.execute(makeCall({ name: 'ground-state' }));

      const factoryArgs = childProviderFactory.mock.calls[0]?.[0];
      expect(factoryArgs?.allowedTools).toEqual([...RECON_ALLOWED_TOOLS]);
      expect(factoryArgs?.readOnlyBash).toBe(true);
    });

    it('does NOT restrict a normal (read-write) skill', async () => {
      captureForkConfig();
      vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({ 'system.md': 'fake prompt' });
      registerSkill({
        name: 'normal-fork-skill',
        description: 'test',
        context: 'fork',
        handler: vi.fn(),
      });
      const childProviderFactory = vi.fn().mockReturnValue({ name: 'sentinel' });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
        childProviderFactory: childProviderFactory as never,
      });

      await executor.execute(makeCall({ name: 'normal-fork-skill' }));

      const factoryArgs = childProviderFactory.mock.calls[0]?.[0];
      // No allowlist override and no bash gate — the factory falls back to
      // CHILD_ALLOWED_TOOLS (full write surface).
      expect(factoryArgs?.allowedTools).toBeUndefined();
      expect(factoryArgs?.readOnlyBash).toBeUndefined();
    });

    it('passes RECON allowlist + readOnlyBash for a read-only PLUGIN skill', async () => {
      const { mockForkSubagent } = captureForkConfig();
      const childProviderFactory = vi.fn().mockReturnValue({ name: 'sentinel' });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        pluginConfigs: undefined,
        childProviderFactory: childProviderFactory as never,
      });

      // Stub a read-only plugin body so executePluginSkill is reached.
      const body: PluginSkillBody = {
        body: 'fake plugin body',
        pluginPath: '/fake/plugin',
        // context: 'fork' is required for the read-only enforcement path: since
        // the 2026-06 load-by-default flip, a plugin skill forks (and thus gets
        // the RECON allowlist) only when it explicitly declares context: fork.
        // The real bundled ground-state carries both read-only: true + context: fork.
        context: 'fork',
        readOnly: true,
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (executor as any).pluginBodies = new Map([['recon-plugin', body]]);

      await executor.execute(makeCall({ name: 'recon-plugin', arguments: 'go' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      const factoryArgs = childProviderFactory.mock.calls[0]?.[0];
      expect(factoryArgs?.allowedTools).toEqual([...RECON_ALLOWED_TOOLS]);
      expect(factoryArgs?.readOnlyBash).toBe(true);
    });

    it('read-only + tools: intersection of tools list with RECON_ALLOWED_TOOLS, readOnlyBash still true', async () => {
      // B1 regression path: a plugin skill with BOTH read-only: true AND a
      // tools: allowlist must produce a child whose effective allowedTools is
      // the intersection of the tools list with RECON_ALLOWED_TOOLS, and
      // readOnlyBash must remain true.  Previously the post-fork
      // buildSkillRestrictedProvider override would drop readOnlyBash.
      captureForkConfig();
      const childProviderFactory = vi.fn().mockReturnValue({ name: 'sentinel' });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        pluginConfigs: undefined,
        childProviderFactory: childProviderFactory as never,
      });

      // tools: list includes both RECON-allowed and non-RECON (write_file)
      // tokens. The intersection must keep only the RECON-allowed ones.
      const body: PluginSkillBody = {
        body: 'fake plugin body',
        pluginPath: '/fake/plugin',
        // Since the 2026-06 load-by-default flip, a plugin skill forks (and thus
        // gets the tools/RECON allowlist) only when it declares context: fork.
        context: 'fork',
        readOnly: true,
        allowedTools: ['read_file', 'bash', 'write_file'],
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (executor as any).pluginBodies = new Map([['recon-tools-plugin', body]]);

      await executor.execute(makeCall({ name: 'recon-tools-plugin' }));

      const factoryArgs = childProviderFactory.mock.calls[0]?.[0];
      // Only RECON-allowed tokens survive the intersection.
      expect(factoryArgs?.allowedTools).toEqual(['read_file', 'bash']);
      // readOnlyBash must still be true — the bash gate is not dropped.
      expect(factoryArgs?.readOnlyBash).toBe(true);
    });

    it('with NO factory, a read-only skill still gets a recon provider (fallback path)', async () => {
      const { mockForkSubagent } = captureForkConfig();
      // No childProviderFactory configured → the no-factory branch of
      // buildForkedChildConfig runs. A read-only skill must still receive an
      // explicit read-only recon provider rather than the bare (full-write)
      // singleton. (depth defaults to 0 < maxDepth, so execute() proceeds to
      // the fork — this exercises the `!childProviderFactory` half of the
      // early-return condition.)
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        // childProviderFactory intentionally omitted.
      });

      const body: PluginSkillBody = {
        body: 'fake plugin body',
        pluginPath: '/fake/plugin',
        // context: 'fork' required — see the recon-plugin test above. Read-only
        // enforcement only applies on the fork path; a loaded skill has no child.
        context: 'fork',
        readOnly: true,
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (executor as any).pluginBodies = new Map([['fallback-recon', body]]);

      await executor.execute(makeCall({ name: 'fallback-recon' }));

      const forkCall = mockForkSubagent.mock.calls[0]?.[0];
      // A provider IS set (the read-only recon fallback) — unlike a normal
      // skill with no factory, which gets `provider: undefined` (see the
      // "omits provider when no childProviderFactory is configured" test above).
      expect(forkCall?.config?.provider).toBeDefined();
      // The provider must be read-only — it must NOT grant write_file.
      // Introspect through the provider's permissions allowedTools list.
      const provider = forkCall?.config?.provider;
      const allowedTools: string[] | undefined = (provider as any)?.permissions?.allowedTools;
      expect(allowedTools, 'provider must have an allowedTools list').toBeDefined();
      expect(
        allowedTools?.includes('write_file'),
        'write_file must NOT be in the fallback provider allowedTools',
      ).toBe(false);
      expect(
        allowedTools?.includes('edit_file'),
        'edit_file must NOT be in the fallback provider allowedTools',
      ).toBe(false);
      // The provider must carry readOnlyBash: true so the dispatcher blocks
      // mutating bash commands — the other half of read-only enforcement.
      expect(
        (provider as any)?.readOnlyBash,
        'fallback provider must have readOnlyBash: true',
      ).toBe(true);
    });

    it('with NO factory, a NORMAL skill gets no provider (proves the fallback is read-only-gated)', async () => {
      const { mockForkSubagent } = captureForkConfig();
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'p',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        // childProviderFactory intentionally omitted.
      });

      const body: PluginSkillBody = {
        body: 'fake plugin body',
        pluginPath: '/fake/plugin',
        // readOnly omitted → normal read-write skill.
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (executor as any).pluginBodies = new Map([['fallback-normal', body]]);

      await executor.execute(makeCall({ name: 'fallback-normal' }));

      const forkCall = mockForkSubagent.mock.calls[0]?.[0];
      expect(forkCall?.config?.provider).toBeUndefined();
    });
  });

  describe('ctx.dispatchSkill', () => {
    // dispatchSkill is the in-handler callback that re-enters SkillExecutor.execute
    // so built-in TS handlers can reach plugin-only skills (e.g. shadow-verify).
    // The callback closes over the parent call's signal and routes through the
    // same registry → plugin-body lookup as the top-level `skill` tool.

    it('provides a dispatchSkill callback on the handler ctx', async () => {
      const handler = vi.fn().mockResolvedValue('ok');
      registerSkill({ name: 'host-skill', description: 'test', handler });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      await executor.execute(makeCall({ name: 'host-skill' }));

      const ctxArg = handler.mock.calls[0]?.[2];
      expect(ctxArg).toBeDefined();
      expect(typeof ctxArg.dispatchSkill).toBe('function');
    });

    it('dispatches a registered skill from inside another handler', async () => {
      // Outer skill's handler calls dispatchSkill('inner') and returns the result.
      registerSkill({
        name: 'inner',
        description: 'inner',
        handler: vi.fn().mockResolvedValue('inner-result'),
      });
      registerSkill({
        name: 'outer',
        description: 'outer',
        handler: async (_input, _session, ctx) => {
          if (!ctx?.dispatchSkill) throw new Error('no dispatchSkill');
          return ctx.dispatchSkill('inner', 'inner-args');
        },
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'outer' }));
      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('inner-result');
    });

    it('forwards args verbatim to the dispatched skill', async () => {
      const innerHandler = vi.fn().mockResolvedValue('ok');
      registerSkill({ name: 'inner', description: 'inner', handler: innerHandler });
      registerSkill({
        name: 'outer',
        description: 'outer',
        handler: async (_input, _session, ctx) => {
          await ctx?.dispatchSkill?.('inner', JSON.stringify({ a: 1, b: 'two' }));
          return 'done';
        },
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      await executor.execute(makeCall({ name: 'outer' }));
      expect(innerHandler).toHaveBeenCalledWith(
        '{"a":1,"b":"two"}',
        expect.anything(),
        expect.any(Object),
      );
    });

    it('omits the arguments field when called without args', async () => {
      const innerHandler = vi.fn().mockResolvedValue('ok');
      registerSkill({ name: 'inner', description: 'inner', handler: innerHandler });
      registerSkill({
        name: 'outer',
        description: 'outer',
        handler: async (_input, _session, ctx) => {
          await ctx?.dispatchSkill?.('inner');
          return 'done';
        },
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      await executor.execute(makeCall({ name: 'outer' }));
      // No args → handler receives undefined for input arg
      expect(innerHandler).toHaveBeenCalledWith(undefined, expect.anything(), expect.any(Object));
    });

    it('throws when the dispatched skill returns isError: true', async () => {
      registerSkill({
        name: 'outer',
        description: 'outer',
        handler: async (_input, _session, ctx) => {
          // Dispatch an unknown skill — execute() returns isError: true
          try {
            await ctx?.dispatchSkill?.('does-not-exist');
            return 'unreachable';
          } catch (err) {
            return errorMessage(err);
          }
        },
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const result = await executor.execute(makeCall({ name: 'outer' }));
      // The handler caught the throw and returned the error message
      expect(result.content).toContain('not found');
    });

    it('propagates the parent abort signal to the child dispatch', async () => {
      // If outer was already aborted, the inner dispatch sees the same signal.
      const ctl = new AbortController();
      let observedSignalAborted = false;
      registerSkill({
        name: 'inner',
        description: 'inner',
        handler: async () => {
          // Cannot directly observe signal here — but the SkillExecutor.execute
          // entry checks call.signal.aborted before dispatching. So if we abort
          // *between* outer entry and inner dispatch, inner returns the abort
          // sentinel.
          return 'ran';
        },
      });
      registerSkill({
        name: 'outer',
        description: 'outer',
        handler: async (_input, _session, ctx) => {
          ctl.abort();
          try {
            await ctx?.dispatchSkill?.('inner');
          } catch (err) {
            observedSignalAborted = err instanceof Error && /aborted/i.test(err.message);
          }
          return 'done';
        },
      });

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal: ctl.signal,
        },
      });

      await executor.execute({
        id: 'parent-call',
        name: 'skill',
        input: { name: 'outer' },
        signal: ctl.signal,
      });

      expect(observedSignalAborted).toBe(true);
    });
  });

  describe('plugin skill cancelled-with-partial-output paths', () => {
    it('cancelled plugin skill with partial output surfaces partial output and marker (not isError)', async () => {
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'cancelled',
          partialOutput: 'fetched 2 pages before abort',
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['plugin-cancelled-partial', { body: 'plugin-body', pluginPath: '/fake/plugin', context: 'fork' }]]);

      const result = await executor.execute(makeCall({ name: 'plugin-cancelled-partial' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain('[skill cancelled mid-flight — partial output preserved below]');
      expect(result.content).toContain('fetched 2 pages before abort');
    });

    it('cancelled plugin skill with NO partial output returns isError=true (regression guard)', async () => {
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'cancelled',
          error: { message: 'plugin was cancelled' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['plugin-cancelled-no-partial', { body: 'plugin-body', pluginPath: '/fake/plugin', context: 'fork' }]]);

      const result = await executor.execute(makeCall({ name: 'plugin-cancelled-no-partial' }));

      expect(result.isError).toBe(true);
      expect(result.content).toContain('plugin was cancelled');
    });
  });

  // ─── tools: allowlist propagation ────────────────────────────────────────

  describe('plugin skill tools: allowlist enforcement', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('calls buildSkillRestrictedProvider when allowedTools is present on the skill body', async () => {
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'restricted output' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const buildRestrictedSpy = vi.spyOn(nestingModule, 'buildSkillRestrictedProvider');

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
      });

      // Inject a PluginSkillBody with allowedTools
      const skillBody: PluginSkillBody = {
        body: 'You are a read-only research assistant.',
        pluginPath: '/fake/plugin',
        // context: fork — required to reach the fork path post load-by-default flip.
        context: 'fork',
        allowedTools: ['read_file', 'grep', 'glob', 'list_directory'],
      };
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['restricted-skill', skillBody]]);

      const result = await executor.execute(makeCall({ name: 'restricted-skill' }));

      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('restricted output');
      // Trailing undefined = ctx.workspaceStore (none on this executor), #4073.
      expect(buildRestrictedSpy).toHaveBeenCalledWith(
        ['read_file', 'grep', 'glob', 'list_directory'],
        'sonnet',
        false,
        undefined,
        undefined,
      );
    });

    it('uses buildReadOnlyReconProvider (NOT buildSkillRestrictedProvider) for a read-only skill at the depth cap', async () => {
      // Regression guard for the cap-path readOnlyBash fail-open: a read-only
      // plugin skill forked without a childProviderFactory (the depth-cap / no-
      // factory branch) must get a provider that preserves the mutating-bash
      // gate. buildReadOnlyReconProvider carries readOnlyBash + readOnlyMemory +
      // RECON; buildSkillRestrictedProvider does not. So the readOnly branch must
      // win even when a tools: list is also declared — otherwise `bash` (a builtin
      // gated by readOnlyBash, not routed through an executor) re-opens at the cap.
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'recon output' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const reconSpy = vi.spyOn(nestingModule, 'buildReadOnlyReconProvider');
      const restrictedSpy = vi.spyOn(nestingModule, 'buildSkillRestrictedProvider');

      // No childProviderFactory on the executor → buildForkedChildConfig takes
      // the depth-cap / no-factory branch.
      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
      });

      // Read-only skill that ALSO declares a tools: list including bash/write_file.
      const skillBody: PluginSkillBody = {
        body: 'You are a read-only auditor.',
        pluginPath: '/fake/plugin',
        // context: fork — required to reach the fork path post load-by-default flip.
        context: 'fork',
        readOnly: true,
        allowedTools: ['read_file', 'bash', 'write_file'],
      };
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['recon-skill', skillBody]]);

      const result = await executor.execute(makeCall({ name: 'recon-skill' }));

      expect(result.isError).toBeUndefined();
      // readOnly wins: the recon provider (which keeps readOnlyBash) is used, and
      // the bare restricted provider that would drop the bash gate is NOT.
      //
      // issue #499 finding 2: the cap path now threads the EFFECTIVE allowlist —
      // the RECON intersection of the declared `tools:` — as the third arg, so
      // the child is restricted to the declared subset (`write_file` dropped: not
      // in RECON) instead of silently receiving the full RECON superset. The
      // readOnlyBash + readOnlyMemory gates are still baked in by the builder.
      // Trailing args: ctx.workspaceStore (undefined, #4073), canUseTool (undefined),
      // isGroundState (false — this is a plain read-only skill, not ground-state, #5013).
      expect(reconSpy).toHaveBeenCalledWith('sonnet', undefined, ['read_file', 'bash'], undefined, undefined, false);
      expect(restrictedSpy).not.toHaveBeenCalled();
    });

    it('read-only skill with NO tools: at the depth cap gets the FULL RECON set (backward compat)', async () => {
      // issue #499 finding 2 (companion to the test above): a read-only skill
      // that declares no `tools:` must still get the whole RECON allowlist at
      // the cap — the narrowing only kicks in when a `tools:` list was declared.
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'recon output' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const reconSpy = vi.spyOn(nestingModule, 'buildReadOnlyReconProvider');

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        defaultModel: 'sonnet',
      });

      const skillBody: PluginSkillBody = {
        body: 'You are a read-only auditor.',
        pluginPath: '/fake/plugin',
        context: 'fork',
        readOnly: true,
        // no allowedTools — effectiveAllowed resolves to the full RECON set.
      };
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['recon-no-tools', skillBody]]);

      const result = await executor.execute(makeCall({ name: 'recon-no-tools' }));

      expect(result.isError).toBeUndefined();
      // Trailing args: ctx.workspaceStore (undefined), canUseTool (undefined),
      // isGroundState (false — plain read-only skill, not ground-state, #5013).
      expect(reconSpy).toHaveBeenCalledWith('sonnet', undefined, [...RECON_ALLOWED_TOOLS], undefined, undefined, false);
    });

    it('does NOT call buildSkillRestrictedProvider when allowedTools is absent', async () => {
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'full-access output' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const buildRestrictedSpy = vi.spyOn(nestingModule, 'buildSkillRestrictedProvider');

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      // Inject a PluginSkillBody WITHOUT allowedTools (backward-compatible path)
      const skillBody: PluginSkillBody = {
        body: 'Do anything.',
        pluginPath: '/fake/plugin',
        // context: fork so the skill actually forks (load-by-default since 2026-06);
        // otherwise this test would pass vacuously via the in-context load path.
        context: 'fork',
      };
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['unrestricted-skill', skillBody]]);

      await executor.execute(makeCall({ name: 'unrestricted-skill' }));

      // buildSkillRestrictedProvider must NOT be called for unrestricted skills
      expect(buildRestrictedSpy).not.toHaveBeenCalled();
    });

    it('passes the allowedTools list through to buildSkillRestrictedProvider verbatim', async () => {
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'ok' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const buildRestrictedSpy = vi.spyOn(nestingModule, 'buildSkillRestrictedProvider');

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      const narrowList = ['read_file', 'grep'];
      const skillBody: PluginSkillBody = {
        body: 'Read-only body.',
        pluginPath: '/p',
        // context: fork — required to reach the fork path post load-by-default flip.
        context: 'fork',
        allowedTools: narrowList,
      };
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['narrow-skill', skillBody]]);

      await executor.execute(makeCall({ name: 'narrow-skill' }));

      expect(buildRestrictedSpy).toHaveBeenCalledWith(
        ['read_file', 'grep'],
        'sonnet',
        false,
        undefined,
        undefined,
      );
    });
  });

  describe('plugin skill model: override (issue #499 finding 3)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function capturePluginFork(skillName: string, body: PluginSkillBody, ctx?: Partial<{ defaultModel: string; defaultSubagentModel: string }>) {
      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'ok' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(mockForkSubagent);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
        ...(ctx?.defaultModel !== undefined ? { defaultModel: ctx.defaultModel } : {}),
        defaultSubagentModel: ctx?.defaultSubagentModel ?? 'sonnet',
      });
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([[skillName, body]]);
      return { executor, mockForkSubagent };
    }

    it('forks the plugin skill on its declared model: override', async () => {
      // Before the fix, executePluginSkill resolved
      // `defaultSubagentModel ?? defaultModel ?? 'sonnet'` only — the SKILL.md
      // `model:` was silently ignored. It must now win, mirroring the registry
      // fork path (executeForkedRegistrySkill honors skill.model).
      const { executor, mockForkSubagent } = capturePluginFork(
        'pinned-plugin',
        { body: 'body', pluginPath: '/fake/plugin', context: 'fork', model: 'opus' },
        { defaultModel: 'sonnet', defaultSubagentModel: 'haiku' },
      );

      await executor.execute(makeCall({ name: 'pinned-plugin' }));

      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({ config: expect.objectContaining({ model: 'opus' }) }),
      );
    });

    it('falls back to defaultSubagentModel when the plugin skill declares no model:', async () => {
      const { executor, mockForkSubagent } = capturePluginFork(
        'no-model-plugin',
        { body: 'body', pluginPath: '/fake/plugin', context: 'fork' },
        { defaultModel: 'opus', defaultSubagentModel: 'haiku' },
      );

      await executor.execute(makeCall({ name: 'no-model-plugin' }));

      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({ config: expect.objectContaining({ model: 'haiku' }) }),
      );
    });

    it('uses defaultSubagentModel over defaultModel when the plugin skill declares no model:', async () => {
      // defaultSubagentModel is now required; it always wins over defaultModel
      // in the resolveChildModel precedence chain. This guards the cost
      // contract: a high-tier defaultModel must not silently spawn high-tier
      // plugin skill children when defaultSubagentModel is wired.
      const { executor, mockForkSubagent } = capturePluginFork(
        'default-model-plugin',
        { body: 'body', pluginPath: '/fake/plugin', context: 'fork' },
        { defaultModel: 'opus', defaultSubagentModel: 'sonnet' },
      );

      await executor.execute(makeCall({ name: 'default-model-plugin' }));

      expect(mockForkSubagent).toHaveBeenCalledWith(
        expect.objectContaining({ config: expect.objectContaining({ model: 'sonnet' }) }),
      );
    });
  });

  describe('$ARGUMENT / $ARGUMENTS substitution in plugin SKILL.md body', () => {
    /**
     * Pins the substituteSkillArgs behaviour: the body passed as systemPrompt
     * to the forked sub-agent must have $ARGUMENT/$ARGUMENTS replaced with the
     * caller-supplied args string before the fork is configured.
     *
     * If these tests fail, do NOT just update assertions — the substitution
     * is what allows plugin skills (checkpoint, ship, mint, spec, …) to detect
     * mode/args from the system prompt. Removing it silently breaks those skills.
     */

    function captureSystemPrompt(skillName: string, body: string) {
      const mockForkSubagent = vi.fn().mockResolvedValue({
        runToResult: vi.fn().mockResolvedValue({
          status: 'succeeded',
          message: { content: 'ok' },
        }),
        teardown: vi.fn().mockResolvedValue(undefined),
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(mockForkSubagent);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });

      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([[skillName, { body, pluginPath: '/fake/plugin', context: 'fork' }]]);

      return { executor, mockForkSubagent };
    }

    it('substitutes $ARGUMENT with args in the systemPrompt seen by the forked sub-agent', async () => {
      const body = 'Detect mode from `$ARGUMENT` and proceed.';
      const { executor, mockForkSubagent } = captureSystemPrompt('checkpoint', body);

      await executor.execute(makeCall({ name: 'checkpoint', arguments: 'save --label foo' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      const forkConfig = mockForkSubagent.mock.calls[0][0] as { config: { systemPrompt: string } };
      expect(forkConfig.config.systemPrompt).toBe(
        'Detect mode from `save --label foo` and proceed.',
      );
    });

    it('replaces $ARGUMENT with empty string when args is undefined', async () => {
      const body = 'Mode: $ARGUMENT — fallback to interactive if empty.';
      const { executor, mockForkSubagent } = captureSystemPrompt('checkpoint-no-args', body);

      await executor.execute(makeCall({ name: 'checkpoint-no-args' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      const forkConfig = mockForkSubagent.mock.calls[0][0] as { config: { systemPrompt: string } };
      expect(forkConfig.config.systemPrompt).toBe('Mode:  — fallback to interactive if empty.');
    });

    it('replaces $ARGUMENT with empty string when args is an empty string', async () => {
      const body = 'Args: [$ARGUMENT]';
      const { executor, mockForkSubagent } = captureSystemPrompt('checkpoint-empty', body);

      // `arguments: ''` reaches substituteSkillArgs as args='' — parseSkillInput
      // only treats `undefined` as absent, so this exercises the empty-string
      // branch. The args=undefined path is covered by the preceding test.
      await executor.execute(makeCall({ name: 'checkpoint-empty', arguments: '' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      const forkConfig = mockForkSubagent.mock.calls[0][0] as { config: { systemPrompt: string } };
      expect(forkConfig.config.systemPrompt).toBe('Args: []');
    });

    it('passes body through unchanged when it contains no $ARGUMENT placeholder', async () => {
      const body = 'This body has no placeholder — pass through verbatim.';
      const { executor, mockForkSubagent } = captureSystemPrompt('ship', body);

      await executor.execute(makeCall({ name: 'ship', arguments: 'some args' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      const forkConfig = mockForkSubagent.mock.calls[0][0] as { config: { systemPrompt: string } };
      expect(forkConfig.config.systemPrompt).toBe(body);
    });

    it('substitutes $ARGUMENTS (plural) as well as $ARGUMENT (singular)', async () => {
      const body = 'All args: $ARGUMENTS. First arg: $ARGUMENT.';
      const { executor, mockForkSubagent } = captureSystemPrompt('mint', body);

      await executor.execute(makeCall({ name: 'mint', arguments: 'approved' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      const forkConfig = mockForkSubagent.mock.calls[0][0] as { config: { systemPrompt: string } };
      expect(forkConfig.config.systemPrompt).toBe('All args: approved. First arg: approved.');
    });

    it('inserts args verbatim — $ sequences in args are not interpreted as replacement patterns', async () => {
      // Regression for the replacement-string footgun: String.prototype.replace
      // interprets $$, $&, $`, $', $n when the replacement is a STRING. args
      // must be substituted literally (function-form replacement), so a
      // commit-message-style arg containing `$&` / `$$` lands in the system
      // prompt unchanged rather than expanding to the matched token.
      const body = 'Mode: $ARGUMENT';
      const { executor, mockForkSubagent } = captureSystemPrompt('ship', body);

      await executor.execute(makeCall({ name: 'ship', arguments: '100% $& done $$ $1' }));

      expect(mockForkSubagent).toHaveBeenCalledOnce();
      const forkConfig = mockForkSubagent.mock.calls[0][0] as { config: { systemPrompt: string } };
      expect(forkConfig.config.systemPrompt).toBe('Mode: 100% $& done $$ $1');
    });

    it('does not alter the user-message fallback (named directive when no args)', async () => {
      // Regression guard: the substitution touches only the body/systemPrompt,
      // never the userMessage. The named-skill fallback must remain intact —
      // and free of any $ARGUMENT substitution — when args is absent.
      const body = 'Mode: $ARGUMENT';
      const mockRunToResult = vi.fn().mockResolvedValue({
        status: 'succeeded',
        message: { content: 'ok' },
      });
      vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue({
        runToResult: mockRunToResult,
        teardown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);

      const executor = new SkillExecutor({
        parentSession: {
          sessionId: 'test',
          getInputStreamRef: () => ({ pushUserMessage: () => {} }),
          abortSignal,
        },
      });
      (executor as unknown as { pluginBodies: Map<string, PluginSkillBody> | null }).pluginBodies =
        new Map([['plugin-no-args', { body, pluginPath: '/fake/plugin', context: 'fork' }]]);

      await executor.execute(makeCall({ name: 'plugin-no-args' }));

      expect(mockRunToResult).toHaveBeenCalledWith(
        'You are now executing the plugin-no-args skill. Its instructions are in your system prompt. Start the work directly with your tools; do not call the `skill` tool for plugin-no-args.',
      );
    });
  });

});

describe('SkillExecutor — hidden skills stay dispatchable (slash path round-trips through the skill tool)', () => {
  let tmpAfkHome: string;
  let tmpCwd: string;
  let origCwd: string;

  beforeEach(() => {
    _resetRegistry();
    tmpAfkHome = mkdtempSync(join(tmpdir(), 'skill-executor-hidden-afkhome-'));
    tmpCwd = mkdtempSync(join(tmpdir(), 'skill-executor-hidden-cwd-'));
    origCwd = process.cwd();
    vi.stubEnv('AFK_HOME', tmpAfkHome);
    process.chdir(tmpCwd);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.chdir(origCwd);
    try { rmSync(tmpAfkHome, { recursive: true }); } catch { /* non-fatal */ }
    try { rmSync(tmpCwd, { recursive: true }); } catch { /* non-fatal */ }
  });

  function makeExecutor() {
    return new SkillExecutor({
      parentSession: {
        sessionId: 'test',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });
  }

  it('dispatches a skill with disableModelInvocation:true (a /name slash command arrives this way)', async () => {
    const handler = vi.fn().mockResolvedValue('hidden output');
    registerSkill({
      name: 'no-model-skill',
      description: 'Hidden from model',
      handler,
      disableModelInvocation: true,
    });

    const executor = makeExecutor();
    const result = await executor.execute(makeCall({ name: 'no-model-skill' }));

    expect(result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('dispatches a skill hidden via skills.hidden config', async () => {
    mkdirSync(join(tmpAfkHome, 'config'), { recursive: true });
    writeFileSync(
      join(tmpAfkHome, 'config', 'afk.config.json'),
      JSON.stringify({ skills: { hidden: ['config-model-hidden'] } }),
    );
    const handler = vi.fn().mockResolvedValue('hidden output');
    registerSkill({
      name: 'config-model-hidden',
      description: 'Hidden via config',
      handler,
    });

    const executor = makeExecutor();
    const result = await executor.execute(makeCall({ name: 'config-model-hidden' }));

    expect(result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('non-hidden skills are still invocable by the model', async () => {
    registerSkill({
      name: 'model-ok-skill',
      description: 'Visible to model',
      handler: vi.fn().mockResolvedValue('output'),
    });

    const executor = makeExecutor();
    const result = await executor.execute(makeCall({ name: 'model-ok-skill' }));

    expect(result.isError).toBeUndefined();
  });
});

describe('inline skill ALS context (plugin peer API)', () => {
  // Regression: skill-executor.ts invoked skill.handler() INLINE without
  // wrapping in runWithPluginSessionContext, so pluginSessionContext.getStore()
  // returned undefined inside any inline handler that tried to call peer-API
  // methods (listSessions / sendToSession). The fix wraps the handler call in
  // runWithPluginSessionContext(parentSession.sessionId, ...) so the ALS
  // carries the correct session id for the duration of the handler.
  beforeEach(() => {
    _resetRegistry();
    clearTrustedSkillNamesForTesting();
  });
  afterEach(() => {
    clearTrustedSkillNamesForTesting();
  });

  it('pluginSessionContext.getStore() returns the parent sessionId inside an inline handler', async () => {
    const { pluginSessionContext } = await import('../plugins/plugin-session-context.js');

    let capturedStoreValue: string | undefined = 'NOT_SET';
    registerSkill({
      name: 'als-context-skill',
      description: 'test',
      handler: vi.fn().mockImplementation(async () => {
        capturedStoreValue = pluginSessionContext.getStore();
        return 'ok';
      }),
    });

    const executor = new SkillExecutor({
      parentSession: {
        sessionId: 'als-parent-session-id',
        getInputStreamRef: () => ({ pushUserMessage: () => {} }),
        abortSignal,
      },
    });

    const result = await executor.execute(makeCall({ name: 'als-context-skill' }));

    expect(result.isError).toBeUndefined();
    // The ALS must carry the parent session id, not undefined.
    expect(capturedStoreValue).toBe('als-parent-session-id');
  });

  it('pluginSessionContext.getStore() returns undefined outside any handler (baseline)', async () => {
    const { pluginSessionContext } = await import('../plugins/plugin-session-context.js');
    // Outside a runWithPluginSessionContext call, getStore() must be undefined —
    // proving the test above is not a false-positive from ambient ALS state.
    expect(pluginSessionContext.getStore()).toBeUndefined();
  });
});
