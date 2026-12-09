/**
 * Regression guard: `elicitationKey` survives a cwd re-anchor rebuild on the
 * anthropic-direct provider path.
 *
 * `createCwdDependentsFactory` rebuilds the dispatcher (and system prompt)
 * when `setCwd()` is called mid-session. After the rebuild the new dispatcher
 * must still carry `config.elicitationKey` so a daemon `ask_question` issued
 * in the same session after a worktree switch still finds the per-session
 * handler.
 *
 * Mirrors `src/agent/daemon/scheduler.ask-question-key.test.ts` (added in
 * #5507) for the anthropic-direct cwd-rebuild path. Closes #5515 path 2.
 *
 * The same assertion as the scheduler test:
 *   - real default hook registry (createDefaultHookRegistry()),
 *   - real elicitationRouter,
 *   - per-session handler installed under `elicitationKey`,
 *   - no global handler (global slot not set → hasHandler('no-such-session') === false),
 *   - ask_question gate PASSES after a cwd re-anchor.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createCwdDependentsFactory, type CwdDependentsFactoryArgs } from './cwd-dependents.js';
import { buildStableSystemPrefix } from './system-prompt.js';
import { buildRuntimeStateSource } from '../../../awareness/index.js';
import { elicitationRouter } from '../../../elicitation-router.js';
import { ASK_QUESTION_GATE_REASON } from '../../../ask-question-gate.js';
import { createDefaultHookRegistry } from '../../../default-hook-registry.js';
import { buildDispatcher, type BuildDispatcherDeps } from '../build-dispatcher.js';
import type { AgentConfig } from '../../../types/config-types.js';
import type { AnthropicToolDef } from '../../../tools/types.js';
import type { ToolResult } from '../../../tools/types.js';

vi.mock('../../../awareness/workspace-source.js', () => ({
  gatherWorkspace: vi.fn(() => ({
    branch: 'afk/wt',
    headSha: 'abc1234',
    dirty: false,
    dirtyCount: 0,
    remoteUrl: null,
  })),
}));

const LAUNCH_CWD = '/repo';
const WORKTREE_CWD = '/repo/.afk-worktrees/feature';

/** Minimal BuildDispatcherDeps that wires a real hook registry. */
function makeDeps(hookRegistry: ReturnType<typeof createDefaultHookRegistry>['registry']): BuildDispatcherDeps {
  return {
    memoryStore: {} as never,
    surface: 'daemon',
    readOnlyMemory: true,
    readOnlyState: true,
    readOnlyBash: false,
    blockDestructiveGit: false,
    customTools: [],
    mcpManager: undefined,
    schemas: [],
    hookRegistry,
    permissions: undefined,
    canUseTool: undefined,
    subagentExecutor: undefined,
    skillExecutor: undefined,
    composeExecutor: undefined,
    sessionGrantManager: {} as never,
    getMcpToolsCache: () => null,
    setMcpToolsCache: () => {},
    getMcpHandlersCache: () => null,
    setMcpHandlersCache: () => {},
  } as unknown as BuildDispatcherDeps;
}

type BuildFn = CwdDependentsFactoryArgs['buildDispatcher'];

function makeFactory(
  config: Partial<AgentConfig>,
  resolvedSessionId: string | undefined,
  buildFn: BuildFn,
) {
  let currentCwd: string | undefined = LAUNCH_CWD;
  const runtimeStateSource = buildRuntimeStateSource({
    surface: 'daemon',
    getCwd: () => currentCwd ?? LAUNCH_CWD,
    modelName: 'claude-sonnet-4-5',
    providerName: 'anthropic-direct',
    permissionMode: 'bypassPermissions',
    getEnabledToolNames: () => [],
    getMcpTools: () => [] as AnthropicToolDef[],
    getMcpServerStates: () => [],
    getSubagents: () => ({ active: [], backgroundJobs: [] }),
  });

  return createCwdDependentsFactory({
    stableSystemPrefix: buildStableSystemPrefix({
      toolBase: 'TOOLBASE',
      memoryPrompt: '',
      workspacePrompt: '',
      hotMemory: '',
      manifest: '',
      userSystem: null,
    }),
    config: { cwd: LAUNCH_CWD, ...config } as AgentConfig,
    resolvedSessionId,
    surface: 'daemon',
    runtimeStateSource,
    getCurrentCwd: () => currentCwd,
    setCurrentCwd: (cwd) => { currentCwd = cwd; },
    getCurrentPermissionMode: () => 'bypassPermissions',
    sharedReadRoots: [LAUNCH_CWD],
    sharedWriteRoots: [LAUNCH_CWD],
    subagentExecutor: undefined,
    skillExecutor: undefined,
    composeExecutor: undefined,
    buildDispatcher: buildFn,
  });
}

// Per-test teardown handles the two tests that open a real memoryStore.
let _memoryStoreToClose: { close(): void } | undefined;
let _elicitationKeyToUninstall: string | undefined;

afterEach(() => {
  _memoryStoreToClose?.close();
  _memoryStoreToClose = undefined;
  if (_elicitationKeyToUninstall !== undefined) {
    elicitationRouter.uninstallForSession(_elicitationKeyToUninstall);
    _elicitationKeyToUninstall = undefined;
  }
});

describe('cwd-dependents elicitationKey threading after cwd re-anchor', () => {
  it('elicitationKey is forwarded to the rebuilt dispatcher opts', () => {
    const elicitationKey = 'ad-daemon-task-cwd-rebuild';
    const seen: Parameters<BuildFn>[1][] = [];
    const buildFn = vi.fn<BuildFn>((_mode, opts) => {
      seen.push(opts);
      return {} as never;
    });

    const factory = makeFactory({ elicitationKey }, 'session-abc', buildFn);
    factory(WORKTREE_CWD);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ elicitationKey });
  });

  it('elicitationKey is absent from rebuilt opts when not set on config', () => {
    const seen: Parameters<BuildFn>[1][] = [];
    const buildFn = vi.fn<BuildFn>((_mode, opts) => {
      seen.push(opts);
      return {} as never;
    });

    // No elicitationKey on config
    const factory = makeFactory({}, 'session-xyz', buildFn);
    factory(WORKTREE_CWD);

    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty('elicitationKey');
  });

  it('gate passes after cwd rebuild: per-session handler is reached via elicitationKey', async () => {
    const elicitationKey = 'ad-daemon-task-cwd-rebuild-gate';
    const { registry: hookRegistry, memoryStore } = createDefaultHookRegistry();
    _memoryStoreToClose = memoryStore;
    _elicitationKeyToUninstall = elicitationKey;
    const deps = makeDeps(hookRegistry);

    // Install a per-session handler under elicitationKey (scheduler pattern).
    // No global handler is installed — hasHandler('no-such-session') must be false.
    let handlerInvoked = false;
    elicitationRouter.installForSession(elicitationKey, async () => {
      handlerInvoked = true;
      return { action: 'accept' as const };
    });

    const globalHandlerSeen = elicitationRouter.hasHandler('no-such-session');

    // Build the factory with a real buildDispatcher so the hook registry and
    // elicitationKey are wired into the actual SessionToolDispatcher.
    const resolvedSessionId = 'rebuilt-session-id';
    const factory = makeFactory(
      { elicitationKey, hookRegistry },
      resolvedSessionId,
      (mode, opts) => buildDispatcher(deps, mode, { ...opts, sessionId: resolvedSessionId }),
    );

    // Simulate the cwd re-anchor: the factory returns a rebuilt dispatcher.
    const { dispatcher } = factory(WORKTREE_CWD);

    // Execute ask_question through the rebuilt dispatcher.
    const result = await dispatcher.execute({
      id: 'toolu_cwd_1',
      name: 'ask_question',
      input: { question: 'Deploy after cwd switch?', type: 'confirm' },
      signal: new AbortController().signal,
    });

    // 1. No global handler was present.
    expect(globalHandlerSeen).toBe(false);

    // 2. The gate did not block: elicitationKey reached the hook context.
    expect(result?.content).not.toContain(ASK_QUESTION_GATE_REASON);

    // 3. The per-session handler was invoked: elicitationKey reached the tool.
    expect(handlerInvoked).toBe(true);
  });

  it('gate blocks after cwd rebuild when elicitationKey is absent (control)', async () => {
    const { registry: hookRegistry, memoryStore } = createDefaultHookRegistry();
    _memoryStoreToClose = memoryStore;
    const deps = makeDeps(hookRegistry);

    // No handler, no elicitationKey — gate MUST block.
    const resolvedSessionId = 'rebuilt-no-key-session-id';
    const factory = makeFactory(
      { hookRegistry },
      resolvedSessionId,
      (mode, opts) => buildDispatcher(deps, mode, { ...opts, sessionId: resolvedSessionId }),
    );

    const { dispatcher } = factory(WORKTREE_CWD);

    const result = await dispatcher.execute({
      id: 'toolu_cwd_2',
      name: 'ask_question',
      input: { question: 'Deploy?', type: 'confirm' },
      signal: new AbortController().signal,
    });

    expect(result?.content).toContain(ASK_QUESTION_GATE_REASON);
  });
});
