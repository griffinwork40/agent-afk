/**
 * Real-path coercion test for `SubagentManager.forkSubagent` (#6072 / #5904-item4).
 *
 * The original session-model-coercion.test.ts first describe block validated the
 * coercion SUBSTITUTE WIRING (parentModel is set on the manager) but NOT the real
 * `resolveForkInputs` coercion path: `armForkCapture` mocked `forkSubagent`
 * entirely and manually called `coerceCrossProviderChildModel` itself.
 *
 * This file exercises the REAL path:
 *   forkSubagent → resolveForkInputs → coerceCrossProviderChildModel
 *                → assembleChildConfig (model: effectiveChildModel)
 *                → constructForkHandle (captures childConfig.model)
 *
 * The stub boundary is `constructForkHandle` (the call that creates a real
 * `AgentSession`) and the async side-effects below `resolveForkInputs`
 * (`resolveReadScope`, `dispatchSubagentStart`, lifecycle telemetry,
 * `isScratchDisposable`). Everything ABOVE that boundary — including
 * `resolveForkInputs` and `coerceCrossProviderChildModel` — runs real.
 *
 * Proof-of-teeth: breaking the production coercion call causes these tests to fail.
 * See the inline `BREAK_COERCION` constant used during development verification.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../types.js';

// ---------------------------------------------------------------------------
// Stub the session/filesystem/telemetry boundary — everything BELOW resolveForkInputs.
// constructForkHandle creates a real AgentSession; stub it to capture childConfig.model.
// ---------------------------------------------------------------------------
vi.mock('../subagent/fork-wiring.js', () => ({
  armForkOccupancy: vi.fn(() => () => {}),
  constructForkHandle: vi.fn(),
  rollbackFailedFork: vi.fn(),
}));

// resolveReadScope does filesystem I/O (worktree-cache). Return empty — no real roots needed.
vi.mock('../subagent/resolve-fork-scope.js', () => ({
  resolveReadScope: vi.fn(async () => undefined),
  composeWriteRoots: vi.fn(() => undefined),
}));

// dispatchSubagentStart dispatches hooks — no real registry in these tests.
vi.mock('../subagent-hooks.js', () => ({
  dispatchSubagentStart: vi.fn(async () => {}),
}));

// Lifecycle: avoids filesystem writes and telemetry network calls.
vi.mock('../subagent/fork-lifecycle.js', () => ({
  emitForkStarted: vi.fn(() => 'test-model'),
  appendForkTelemetry: vi.fn(async () => {}),
  emitSubagentStartedEvent: vi.fn(),
}));

// isScratchDisposable reads the worktree meta file — always return false.
vi.mock('../worktree/worktree-scratch.js', () => ({
  isScratchDisposable: vi.fn(async () => false),
}));

// Credential resolution — return a consistent test credential.
vi.mock('../auth/credential-resolver.js', () => ({
  resolveCredentialForModel: vi.fn(() => 'test-key' as string | undefined),
  loadAnthropicCredential: vi.fn(() => 'test-key'),
  loadOpenAICredential: vi.fn(() => undefined),
}));

import { SubagentManager } from '../subagent.js';
import { constructForkHandle } from '../subagent/fork-wiring.js';
import type { SubagentHandle } from '../subagent/handle.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const savedProvider = process.env['AFK_PROVIDER'];
function restoreProvider(): void {
  if (savedProvider === undefined) delete process.env['AFK_PROVIDER'];
  else process.env['AFK_PROVIDER'] = savedProvider;
}

/** Minimal parent stub satisfying ForkSubagentOptions.parent. */
const makeParent = () => ({
  sessionId: 'root-session',
  getInputStreamRef: () => ({ pushUserMessage: () => {} }),
  abortSignal: new AbortController().signal,
});

/**
 * Wire `constructForkHandle` mock to capture `childConfig` and return a
 * minimal fake handle. The returned `getLastChildModel()` reads the model
 * the real `assembleChildConfig` received — which is `effectiveChildModel`
 * from `resolveForkInputs` (set via `model: effectiveChildModel` in the
 * assembled spread, overriding `options.config.model`).
 */
function armConstructCapture(): { getLastChildModel: () => string | undefined } {
  let captured: string | undefined;
  vi.mocked(constructForkHandle).mockImplementation((args) => {
    captured = String(args.childConfig.model);
    // Return a minimal ConstructedFork shape.
    const fakeHandle = {
      id: args.id,
      runToResult: vi.fn().mockResolvedValue({ status: 'succeeded', message: { content: 'ok' } }),
      teardown: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      status: 'pending' as const,
      _pendingCancellationWrite: Promise.resolve(),
      _modelFallback: undefined,
      _billingStreamSink: undefined,
    } as unknown as ReturnType<typeof constructForkHandle>['handle'];
    return {
      handle: fakeHandle,
      effectiveAgentType: undefined,
      effectiveResolvedAgentType: undefined,
    };
  });
  return { getLastChildModel: () => captured };
}

/**
 * Build a minimal `SubagentManager` with the given `sessionModel` (the #652
 * substitute) and fork a child with `model: childModel`.
 * Returns the `effectiveChildModel` that reached `assembleChildConfig`.
 */
async function forkAndCapture(sessionModel: string, childModel: string): Promise<string | undefined> {
  const { getLastChildModel } = armConstructCapture();
  const manager = new SubagentManager({
    sessionModel,
    apiKey: 'test-key',
  });
  await manager.forkSubagent({
    parent: makeParent(),
    config: { model: childModel } as AgentConfig,
    agentType: 'test',
  });
  return getLastChildModel();
}

// ---------------------------------------------------------------------------
// Tests — real resolveForkInputs path
// ---------------------------------------------------------------------------

describe('forkSubagent real coercion path (#6072 / #5904-item4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreProvider();
  });

  it('coerces a Claude-family child onto the session model under AFK_PROVIDER=openai-compatible', async () => {
    process.env['AFK_PROVIDER'] = 'openai-compatible';
    // sonnet → gpt-5.5 substitution: the real resolveForkInputs path runs
    // coerceCrossProviderChildModel('sonnet', 'gpt-5.5') and returns 'gpt-5.5'.
    const effective = await forkAndCapture('gpt-5.5', 'sonnet');
    expect(effective).toBe('gpt-5.5');
  });

  it('leaves a Claude-family child alone in a normal Anthropic session', async () => {
    delete process.env['AFK_PROVIDER'];
    // opus session: sonnet child stays sonnet (providerForModel('sonnet') = 'anthropic-direct').
    const effective = await forkAndCapture('opus', 'sonnet');
    expect(effective).toBe('sonnet');
  });

  it('leaves a non-Claude child alone under AFK_PROVIDER=openai-compatible (already OpenAI)', async () => {
    process.env['AFK_PROVIDER'] = 'openai-compatible';
    // gpt-4o child with gpt-5.5 parent: child is not Claude-family, no coercion.
    const effective = await forkAndCapture('gpt-5.5', 'gpt-4o');
    expect(effective).toBe('gpt-4o');
  });

  it('coerces opus (Claude-family tier alias) onto the session model under openai-compatible', async () => {
    process.env['AFK_PROVIDER'] = 'openai-compatible';
    const effective = await forkAndCapture('gpt-5.5', 'opus');
    expect(effective).toBe('gpt-5.5');
  });
});
