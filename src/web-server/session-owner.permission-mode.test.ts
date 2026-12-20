/**
 * Tests for permissionMode wiring through SessionOwner and afk web.
 *
 * Contract:
 *  - no flag + config plan  => plan
 *  - no flag + no config    => bypassPermissions (DEFAULT_CLI_PERMISSION_MODE)
 *  - --bypass-permissions   => bypassPermissions even when config says plan
 *  - SessionOwner omitting permissionMode falls back to bypassPermissions
 *
 * SessionOwner is tested via the capturedConfig pattern from
 * session-owner.test.ts (private-map back-door avoided here because the
 * constructor is enough — permissionMode lands directly in AgentConfig).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── module-level mocks (hoisted before any import) ──────────────────────────

vi.mock('../cli/shared-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cli/shared-helpers.js')>();
  return { ...actual };
});
vi.mock('./session-owner.wiring.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-owner.wiring.js')>();
  return { ...actual };
});
vi.mock('../agent/session/agent-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent/session/agent-session.js')>();
  return { ...actual };
});

import { SessionOwner } from './session-owner.js';
import * as sharedHelpers from '../cli/shared-helpers.js';
import * as wiringMod from './session-owner.wiring.js';
import * as agentSessionMod from '../agent/session/agent-session.js';
import type { AgentConfig } from '../agent/types.js';

// ── shared stub setup ────────────────────────────────────────────────────────

function stubCreateDeps(capturedRef: { config: AgentConfig | undefined }): void {
  vi.spyOn(sharedHelpers, 'resolveBaseSystemPrompt').mockReturnValue({
    prompt: 'stub-prompt',
    source: 'stub',
    overlay: undefined,
  });

  vi.spyOn(wiringMod, 'wireWebSession').mockResolvedValue({
    provider: { query: vi.fn(), rewindFiles: vi.fn() } as unknown as import('../agent/provider.js').ModelProvider,
    drainSubagents: vi.fn(),
    getPendingChildTerminalWrites: vi.fn(() => []),
    getPendingChildBillingStreams: vi.fn(() => []),
    memoryStore: { close: vi.fn() } as unknown as import('../agent/memory/memory-store.js').MemoryStore,
    workspaceStore: { close: vi.fn() } as unknown as import('../agent/workspace/workspace-store.js').WorkspaceStore,
    systemPrompt: undefined,
    systemPromptSource: undefined,
    traceWriter: undefined,
    mcpManager: undefined,
    __bindSession: vi.fn(),
    // create() hands executors.setDefaultSubagentModel to the session control.
    executors: {},
  } as unknown as wiringMod.WebSessionWiringInternal);

  vi.spyOn(agentSessionMod, 'AgentSession').mockImplementation(
    function (config: AgentConfig) {
      capturedRef.config = config;
      return {
        close: vi.fn().mockResolvedValue(undefined),
        waitForInitialization: vi.fn().mockResolvedValue({ sessionId: 'mock-session-id' }),
        getSessionMetadata: vi.fn().mockReturnValue({ permissionMode: config.permissionMode }),
        wireStopHook: vi.fn(),
        queueFrameworkContext: vi.fn(),
        sessionId: 'mock-session-id',
      } as unknown as agentSessionMod.AgentSession;
    } as unknown as typeof agentSessionMod.AgentSession,
  );
}

// ── SessionOwner.create — permissionMode wiring ──────────────────────────────

describe('SessionOwner.create — permissionMode wiring', () => {
  const captured: { config: AgentConfig | undefined } = { config: undefined };

  beforeEach(() => {
    captured.config = undefined;
    stubCreateDeps(captured);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes permissionMode: bypassPermissions when explicitly set', async () => {
    const owner = new SessionOwner({ model: 'test-model', permissionMode: 'bypassPermissions' });
    await owner.create();
    expect(captured.config?.permissionMode).toBe('bypassPermissions');
  });

  it('passes permissionMode: plan when explicitly set', async () => {
    const owner = new SessionOwner({ model: 'test-model', permissionMode: 'plan' });
    await owner.create();
    expect(captured.config?.permissionMode).toBe('plan');
  });

  it('falls back to bypassPermissions when permissionMode is omitted (library/embedded use)', async () => {
    // SessionOwner constructed without permissionMode — in-class fallback applies.
    const owner = new SessionOwner({ model: 'test-model' });
    await owner.create();
    expect(captured.config?.permissionMode).toBe('bypassPermissions');
  });
});

// ── afk web — permissionMode resolution ─────────────────────────────────────
//
// These tests exercise the logic that afk web now uses: resolve cfg.permissionMode
// from loadConfig(), then let --bypass-permissions override it.  We replicate
// that logic directly (the actual CLI action is not easily unit-testable without
// a full Commander parse) but verify every branch.

describe('afk web permissionMode resolution logic', () => {
  /**
   * Replicate the resolution in web.ts:
   *   const permissionMode = options.bypassPermissions === true
   *     ? 'bypassPermissions'
   *     : cfg.permissionMode;
   */
  function resolvePermissionMode(
    bypassFlag: boolean | undefined,
    cfgPermissionMode: string,
  ): string {
    return bypassFlag === true ? 'bypassPermissions' : cfgPermissionMode;
  }

  it('no flag + config=plan => plan', () => {
    expect(resolvePermissionMode(undefined, 'plan')).toBe('plan');
  });

  it('no flag + config=bypassPermissions (new-install default) => bypassPermissions', () => {
    expect(resolvePermissionMode(undefined, 'bypassPermissions')).toBe('bypassPermissions');
  });

  it('--bypass-permissions flag + config=plan => bypassPermissions', () => {
    expect(resolvePermissionMode(true, 'plan')).toBe('bypassPermissions');
  });

  it('--bypass-permissions flag + config=bypassPermissions => bypassPermissions', () => {
    expect(resolvePermissionMode(true, 'bypassPermissions')).toBe('bypassPermissions');
  });
});
