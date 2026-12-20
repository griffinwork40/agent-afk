/**
 * Tests for `SessionOwner` — the class that owns every `AgentSession` this
 * `afk web` process can actually drive.
 *
 * Constraint: `SessionOwner.create()` constructs a real `AgentSession`, which
 * needs a model API key and network access. This file deliberately never
 * calls `create()`. Most cases cover what is reachable with zero owned
 * sessions: `submitPrompt`/`interrupt` on an unknown id, `list()` on a fresh
 * owner, `isBusy()` for an unknown id, and `closeAll()` on an empty owner.
 *
 * The final case reaches a fake session into the private `sessions` map to
 * pin the one behaviour that is not observable from the outside and that
 * `handlePrompt`'s 409 depends on: `isBusy` rising synchronously on accept.
 * Reaching into a private is the lesser evil against widening the class's
 * public surface purely for a test. What still is NOT covered is a real turn
 * streaming real provider events — that needs network.
 *
 * AFK_FRAMEWORK_PROMPT_FILE error-containment (#2388):
 * `SessionOwner.create()` catches the throw from `resolveBaseSystemPrompt()`
 * when `AFK_FRAMEWORK_PROMPT_FILE` is set to a bad path and re-throws an
 * actionable message so the HTTP layer can 500 just that request. The test
 * verifies (a) the rejection message is actionable and (b) no bundled-prompt
 * fallback happens — the error propagates, not a silent success.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Assert that `v` is non-nullish and return it, or throw with `msg`.
 *
 * Replaces the inline `?? (() => { throw new Error('...') })()` pattern that
 * appeared 5× in this file (issue #4664 finding 2).
 */
function required<T>(v: T | null | undefined, msg: string): T {
  if (v == null) throw new Error(msg);
  return v;
}

// Mock shared-helpers BEFORE importing SessionOwner so the module resolution
// is intercepted. The mock is controlled per-test via `vi.mocked`.
vi.mock('../cli/shared-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cli/shared-helpers.js')>();
  return { ...actual };
});
// Mocked to avoid heavy provider/MCP wiring in create() tests (#4271).
vi.mock('./session-owner.wiring.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-owner.wiring.js')>();
  return { ...actual };
});
// Mocked so create() can be called without a real API key (#4271).
vi.mock('../agent/session/agent-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent/session/agent-session.js')>();
  return { ...actual };
});

import { SessionOwner } from './session-owner.js';
import * as sharedHelpers from '../cli/shared-helpers.js';
import * as wiringMod from './session-owner.wiring.js';
import * as agentSessionMod from '../agent/session/agent-session.js';
import type { AgentConfig } from '../agent/types.js';

function freshOwner(): SessionOwner {
  return new SessionOwner({ model: 'test-model' });
}

describe('SessionOwner — construction', () => {
  it('starts with no owned sessions', () => {
    const owner = freshOwner();
    expect(owner.owned.size).toBe(0);
    expect(owner.list()).toEqual([]);
  });
});

describe('SessionOwner — submitPrompt on an unknown id', () => {
  it('throws rather than silently no-op-ing', () => {
    const owner = freshOwner();
    expect(() => owner.submitPrompt('nope', 'hi')).toThrow(
      /nope.*not owned by this process/,
    );
  });
});

describe('SessionOwner — submitSkillMessage on an unknown id', () => {
  it('throws rather than silently no-op-ing', () => {
    const owner = freshOwner();
    expect(() =>
      owner.submitSkillMessage('nope', [{ type: 'text', text: 'mock' }]),
    ).toThrow(/nope.*not owned by this process/);
  });
});

describe('SessionOwner — getSessionCwd on an unknown id', () => {
  it('returns undefined rather than throwing', () => {
    const owner = freshOwner();
    expect(owner.getSessionCwd('nope')).toBeUndefined();
  });
});

describe('SessionOwner — getProviderSessionId on an unknown id', () => {
  it('returns undefined rather than throwing', () => {
    const owner = freshOwner();
    expect(owner.getProviderSessionId('nope')).toBeUndefined();
  });
});

describe('SessionOwner — interrupt on an unknown id', () => {
  it('rejects rather than silently no-op-ing', async () => {
    const owner = freshOwner();
    await expect(owner.interrupt('nope')).rejects.toThrow(/nope.*not owned by this process/);
  });
});

describe('SessionOwner — isBusy on an unknown id', () => {
  it('reports false rather than throwing', () => {
    const owner = freshOwner();
    expect(owner.isBusy('nope')).toBe(false);
  });
});

describe('SessionOwner — list on a fresh owner', () => {
  it('returns an empty array', () => {
    expect(freshOwner().list()).toEqual([]);
  });
});

describe('SessionOwner — closeAll on an empty owner', () => {
  it('resolves without throwing and leaves state empty', async () => {
    const owner = freshOwner();
    await expect(owner.closeAll()).resolves.toBeUndefined();
    expect(owner.owned.size).toBe(0);
    expect(owner.list()).toEqual([]);
  });

  it('is safe to call twice in a row', async () => {
    const owner = freshOwner();
    await owner.closeAll();
    await expect(owner.closeAll()).resolves.toBeUndefined();
  });
});

/**
 * closeAll() ordering invariant (#4444):
 * sessions close BEFORE controls, controls BEFORE MCP disconnect — a closing
 * session may emit a final tool call that needs the MCP transport alive, and
 * control.close() must not race ahead of session teardown.
 *
 * Uses the private-map back-door to inject fake sessions/controls/mcpManagers
 * with tracked call-order, then flushes microtasks and asserts the sequence.
 */
describe('SessionOwner — closeAll() closes in session → control → MCP order (#4444)', () => {
  interface CloseAllInternals {
    sessions: Map<string, { close: () => Promise<void> }>;
    controls: Map<string, { close: () => Promise<void> }>;
    mcpManagers: Map<string, { disconnectAll: () => Promise<void> }>;
  }

  it('calls session.close() before control.close() before mcp.disconnectAll()', async () => {
    const owner = freshOwner();
    const internals = owner as unknown as CloseAllInternals;
    const id = 'close-all-order-1';

    const sessionClose = vi.fn().mockResolvedValue(undefined);
    const controlClose = vi.fn().mockResolvedValue(undefined);
    const mcpDisconnect = vi.fn().mockResolvedValue(undefined);

    internals.sessions.set(id, { close: sessionClose });
    internals.controls.set(id, { close: controlClose });
    internals.mcpManagers.set(id, { disconnectAll: mcpDisconnect });

    await owner.closeAll();

    expect(sessionClose).toHaveBeenCalledOnce();
    expect(controlClose).toHaveBeenCalledOnce();
    expect(mcpDisconnect).toHaveBeenCalledOnce();

    const sessionOrder = required(sessionClose.mock.invocationCallOrder[0], 'sessionClose not called');
    const controlOrder = required(controlClose.mock.invocationCallOrder[0], 'controlClose not called');
    const mcpOrder = required(mcpDisconnect.mock.invocationCallOrder[0], 'mcpDisconnect not called');

    expect(sessionOrder).toBeLessThan(controlOrder);
    expect(controlOrder).toBeLessThan(mcpOrder);
  });

  /**
   * Wave-settlement ordering: each wave must fully settle before the next begins.
   *
   * Finding 1 from issue #4664: the previous test only checked `invocationCallOrder`,
   * which a refactor collapsing three waves into a single `Promise.all` would
   * still pass (JS array iteration invokes all three in order). This test uses
   * deferred promises that only resolve when explicitly released, so the assert
   * can distinguish "all three called before any settled" from
   * "each wave settled before the next wave's call".
   */
  it('each wave fully settles before the next wave begins', async () => {
    const owner = freshOwner();
    const internals = owner as unknown as CloseAllInternals;
    const id = 'close-all-wave-settle';

    // Track when each closer was CALLED and when it SETTLED.
    const events: string[] = [];

    // Deferred helpers.
    type Release = () => void;
    function deferred(): [Promise<void>, Release] {
      let release!: Release;
      const p = new Promise<void>((res) => { release = res; });
      return [p, release];
    }

    const [sessionDone, releaseSession] = deferred();
    const [controlDone, releaseControl] = deferred();
    const [mcpDone, releaseMcp] = deferred();

    internals.sessions.set(id, {
      close: vi.fn(async () => {
        events.push('session:called');
        await sessionDone;
        events.push('session:settled');
      }),
    });
    internals.controls.set(id, {
      close: vi.fn(async () => {
        events.push('control:called');
        await controlDone;
        events.push('control:settled');
      }),
    });
    internals.mcpManagers.set(id, {
      disconnectAll: vi.fn(async () => {
        events.push('mcp:called');
        await mcpDone;
        events.push('mcp:settled');
      }),
    });

    // Drain the full microtask queue (setTimeout(0) flushes all pending
    // microtasks before the macro-task fires, which is sufficient here).
    const flush = () => new Promise<void>((r) => setTimeout(r, 0));

    // Fire closeAll without awaiting — it will block at Wave 1.
    const closing = owner.closeAll();

    // Flush microtasks: Wave 1 (sessions) should have been called.
    await flush();
    expect(events).toContain('session:called');
    expect(events).not.toContain('control:called');
    expect(events).not.toContain('mcp:called');

    // Let Wave 1 settle → Wave 2 (controls) should start but not Wave 3.
    releaseSession();
    await flush();
    expect(events).toContain('session:settled');
    expect(events).toContain('control:called');
    expect(events).not.toContain('mcp:called');

    // Let Wave 2 settle → Wave 3 (mcp) should start.
    releaseControl();
    await flush();
    expect(events).toContain('control:settled');
    expect(events).toContain('mcp:called');

    // Let Wave 3 settle → closeAll resolves.
    releaseMcp();
    await closing;
    expect(events).toContain('mcp:settled');

    // Full expected order.
    expect(events).toEqual([
      'session:called', 'session:settled',
      'control:called', 'control:settled',
      'mcp:called',     'mcp:settled',
    ]);
  });

  /**
   * Rejection-isolation: a rejection in Wave 1 must not suppress Waves 2 and 3.
   *
   * Finding 3 from issue #4664: `closeAll` wraps each wave call in `.catch(() => {})`
   * but no test asserted that a throwing Wave 1 close leaves Waves 2 and 3 intact.
   */
  it('a rejection in Wave 1 does not suppress Waves 2 and 3', async () => {
    const owner = freshOwner();
    const internals = owner as unknown as CloseAllInternals;
    const id = 'close-all-rejection';

    const sessionClose = vi.fn().mockRejectedValue(new Error('session boom'));
    const controlClose = vi.fn().mockResolvedValue(undefined);
    const mcpDisconnect = vi.fn().mockResolvedValue(undefined);

    internals.sessions.set(id, { close: sessionClose });
    internals.controls.set(id, { close: controlClose });
    internals.mcpManagers.set(id, { disconnectAll: mcpDisconnect });

    // closeAll must resolve (not reject) even when Wave 1 throws.
    await expect(owner.closeAll()).resolves.toBeUndefined();

    // All three waves must have been attempted.
    expect(sessionClose).toHaveBeenCalledOnce();
    expect(controlClose).toHaveBeenCalledOnce();
    expect(mcpDisconnect).toHaveBeenCalledOnce();
  });
});

/**
 * Invariant: `isBusy` must flip true SYNCHRONOUSLY inside `submitPrompt`,
 * before it returns — not from inside the chained `.then()` that actually
 * runs the turn.
 *
 * `handlePrompt` (routes.ts) 409s on `isBusy` before calling `submitPrompt`.
 * If the flag were raised on a later microtask, two POSTs arriving in that
 * window would both read `isBusy === false`, both clear the gate, and both
 * chain — the unbounded chaining the 409 exists to stop. Asserting without an
 * intervening `await` is what makes this test able to fail: any deferral of
 * the marking, by even one microtask, turns the first expectation red.
 *
 * A fake session is reached into `SessionOwner`'s private map because the only
 * public path to a driveable session is `create()`, which constructs a real
 * `AgentSession` and needs a model API key plus network.
 */
describe('SessionOwner — isBusy is raised synchronously on accept', () => {
  interface OwnerInternals {
    sessions: Map<string, { sendMessageStream: (text: string) => AsyncIterable<unknown> }>;
  }

  it('reports busy before submitPrompt resolves, and idle after the turn drains', async () => {
    const owner = freshOwner();
    let releaseTurn: () => void = () => {};
    const turnFinished = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    (owner as unknown as OwnerInternals).sessions.set('s1', {
      // eslint-disable-next-line require-yield
      async *sendMessageStream(): AsyncIterable<unknown> {
        await turnFinished;
      },
    });

    expect(owner.isBusy('s1')).toBe(false);

    // Deliberately NOT awaited: the flag must already be up on return.
    const accepted = owner.submitPrompt('s1', 'hello');
    expect(owner.isBusy('s1')).toBe(true);

    await accepted;
    expect(owner.isBusy('s1')).toBe(true);

    releaseTurn();
    await new Promise((r) => setTimeout(r, 0));
    expect(owner.isBusy('s1')).toBe(false);
  });
});

/**
 * Invariant: `reserveTurn` / `releaseTurn` correctly manage the pending
 * counter for the backpressure gap fix (Item 4).
 *
 * `reserveTurn` claims a slot synchronously before an async slash dispatch.
 * `releaseTurn` releases it on non-turn paths, keeping the net count at 0.
 * When a skill turn IS queued, `submitSkillMessage` increments pending itself
 * and then `releaseTurn` is called — net count stays 1 (the real turn).
 */
describe('SessionOwner — reserveTurn / releaseTurn', () => {
  it('makes isBusy true after reserve and false after release', () => {
    const owner = freshOwner();
    expect(owner.isBusy('s1')).toBe(false);
    owner.reserveTurn('s1');
    expect(owner.isBusy('s1')).toBe(true);
    owner.releaseTurn('s1');
    expect(owner.isBusy('s1')).toBe(false);
  });

  it('is safe to releaseTurn on an unknown id (floors at 0)', () => {
    const owner = freshOwner();
    // Should not throw; isBusy stays false.
    owner.releaseTurn('unknown');
    expect(owner.isBusy('unknown')).toBe(false);
  });

  it('reserve then release nets to zero (non-turn path)', () => {
    const owner = freshOwner();
    owner.reserveTurn('s2');
    expect(owner.isBusy('s2')).toBe(true);
    owner.releaseTurn('s2');
    expect(owner.isBusy('s2')).toBe(false);
  });

  it('reserve + submitPrompt increment + release nets to 1 (skill-turn path simulation)', () => {
    const owner = freshOwner();
    // Simulate: reserve (count=1), then submitSkillMessage increments
    // (count=2), then releaseTurn releases the reservation (count=1).
    owner.reserveTurn('s3');         // count = 1
    owner.reserveTurn('s3');         // simulate submitSkillMessage increment → count = 2
    owner.releaseTurn('s3');         // release reservation → count = 1
    expect(owner.isBusy('s3')).toBe(true); // real turn still in flight
  });
});

/**
 * Issue #2388 — AFK_FRAMEWORK_PROMPT_FILE error containment in create().
 *
 * When `resolveBaseSystemPrompt()` throws (bad path in env), `SessionOwner.create()`
 * must surface an actionable rejection — NOT crash the server, NOT fall back to
 * the bundled prompt. Other sessions must remain alive.
 */
describe('SessionOwner.create — bad AFK_FRAMEWORK_PROMPT_FILE (issue #2388)', () => {
  beforeEach(() => {
    vi.spyOn(sharedHelpers, 'resolveBaseSystemPrompt').mockImplementation(() => {
      throw new Error('AFK_FRAMEWORK_PROMPT_FILE="/relative/path" must be an absolute path (got a relative path).');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects create() with an actionable message', async () => {
    const owner = new SessionOwner({ model: 'test-model' });
    await expect(owner.create()).rejects.toThrow(/AFK_FRAMEWORK_PROMPT_FILE error/);
  });

  it('does not fall back silently (error propagates, not undefined)', async () => {
    const owner = new SessionOwner({ model: 'test-model' });
    // Must reject — a silent fallback would return a session, not throw.
    const result = owner.create();
    await expect(result).rejects.toThrow();
  });

  it('keeps the owner alive — owned set stays empty after the failure', async () => {
    const owner = new SessionOwner({ model: 'test-model' });
    await owner.create().catch(() => {});
    expect(owner.owned.size).toBe(0);
    expect(owner.list()).toEqual([]);
  });
});

/**
 * retire() — direct unit test on the real SessionOwner class.
 *
 * Covers issue #4394 item 2: lifecycle tests only mock `retire`; this test
 * exercises the real implementation via the private-map back-door pattern
 * established above (avoid widening the public surface for test-only access).
 *
 * Three behaviours are pinned:
 *   a) Every owned-session map entry for the id is cleared after retire().
 *   b) A WebSessionControl present in the controls map has close() called.
 *   c) retire() on an unknown id does not throw.
 */
describe('SessionOwner — retire()', () => {
  interface RetireInternals {
    owned: Set<string>;
    sessions: Map<string, unknown>;
    info: Map<string, unknown>;
    controls: Map<string, { close: () => Promise<void> }>;
    pending: Map<string, number>;
    turns: Map<string, unknown>;
    autosavers: Map<string, unknown>;
    mcpManagers: Map<string, unknown>;
  }

  function asInternals(owner: SessionOwner): RetireInternals {
    return owner as unknown as RetireInternals;
  }

  it('removes the id from every owner map', () => {
    const owner = freshOwner();
    const internals = asInternals(owner);
    const id = 'retire-test-1';

    // Seed all maps with a stub entry for the id.
    internals.owned.add(id);
    internals.sessions.set(id, { close: vi.fn().mockResolvedValue(undefined) });
    internals.info.set(id, {});
    internals.controls.set(id, { close: vi.fn().mockResolvedValue(undefined) });
    internals.pending.set(id, 0);
    internals.turns.set(id, Promise.resolve());
    internals.autosavers.set(id, { close: vi.fn() });
    internals.mcpManagers.set(id, { disconnectAll: vi.fn().mockResolvedValue(undefined) });

    owner.retire(id);

    expect(internals.owned.has(id)).toBe(false);
    expect(internals.sessions.has(id)).toBe(false);
    expect(internals.info.has(id)).toBe(false);
    expect(internals.controls.has(id)).toBe(false);
    expect(internals.pending.has(id)).toBe(false);
    expect(internals.turns.has(id)).toBe(false);
    expect(internals.autosavers.has(id)).toBe(false);
    expect(internals.mcpManagers.has(id)).toBe(false);
  });

  it('calls session.close() before control.close() during retire (#4394, #4444)', async () => {
    const owner = freshOwner();
    const internals = asInternals(owner);
    const id = 'retire-test-2';

    const sessionClose = vi.fn().mockResolvedValue(undefined);
    const controlClose = vi.fn().mockResolvedValue(undefined);
    internals.sessions.set(id, { close: sessionClose });
    internals.controls.set(id, { close: controlClose });

    owner.retire(id);

    // close() is fire-and-forget — flush the microtask queue.
    await new Promise((r) => setTimeout(r, 0));
    expect(sessionClose).toHaveBeenCalledOnce();
    expect(controlClose).toHaveBeenCalledOnce();
    // session.close() must be invoked before control.close().
    const sessionOrder = required(sessionClose.mock.invocationCallOrder[0], 'sessionClose not called');
    const controlOrder = required(controlClose.mock.invocationCallOrder[0], 'controlClose not called');
    expect(sessionOrder).toBeLessThan(controlOrder);
  });

  it('does not throw when called for an unknown id', () => {
    const owner = freshOwner();
    expect(() => owner.retire('does-not-exist')).not.toThrow();
  });
});

describe('SessionOwner — completed turns are saved to the session sidecar', () => {
  interface Internals {
    sessions: Map<string, { sendMessageStream: (c: unknown) => AsyncIterable<unknown> }>;
    autosavers: Map<string, { stats: unknown; saveTurn: (...a: unknown[]) => void }>;
    turns: Map<string, Promise<void>>;
  }

  it('routes both prompt and skill turns through the per-session autosaver', async () => {
    const owner = freshOwner();
    const internals = owner as unknown as Internals;
    const saveTurn = vi.fn();
    internals.autosavers.set('s1', { stats: {}, saveTurn, close: vi.fn() });
    internals.sessions.set('s1', {
      async *sendMessageStream() {
        yield { type: 'message', message: { role: 'assistant', content: 'reply' } };
        yield { type: 'done', metadata: { totalCostUsd: 0 } };
      },
    });

    await owner.submitPrompt('s1', 'hello');
    await internals.turns.get('s1');
    await owner.submitSkillMessage('s1', [
      { type: 'text', text: '<command-name>/review</command-name><command-args>9</command-args>' },
    ]);
    await internals.turns.get('s1');

    expect(saveTurn.mock.calls.map((c) => c[0])).toEqual(['hello', '/review 9']);
  });
});

/**
 * SessionOwner.create() — enableFileCheckpointing wiring (#4271).
 *
 * Verifies that the AgentConfig passed to AgentSession carries
 * `enableFileCheckpointing: true` by default and `false` when the owner is
 * constructed with `fileCheckpoints: false`.
 *
 * Both `wireWebSession` (session-owner.wiring.js) and `AgentSession`
 * (agent-session.js) are mocked at the top-level so create() runs without a
 * real API key or network. The mocked modules are imported as `wiringMod` and
 * `agentSessionMod` at the top of this file.
 */
describe('SessionOwner.create — enableFileCheckpointing wiring (#4271)', () => {
  let capturedConfig: AgentConfig | undefined;

  beforeEach(() => {
    capturedConfig = undefined;

    // Stub resolveBaseSystemPrompt to avoid filesystem/env reads.
    vi.spyOn(sharedHelpers, 'resolveBaseSystemPrompt').mockReturnValue({
      prompt: 'stub-prompt',
      source: 'stub',
      overlay: undefined,
    });

    // Stub wireWebSession to return a minimal wiring object that satisfies create().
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
      // create() hands executors.setDefaultSubagentModel to the session control.
      executors: {},
      __bindSession: vi.fn(),
    } as unknown as wiringMod.WebSessionWiringInternal);

    // Stub AgentSession to capture the config and avoid real initialization.
    vi.spyOn(agentSessionMod, 'AgentSession').mockImplementation(
      function (config: AgentConfig) {
        capturedConfig = config;
        return {
          close: vi.fn().mockResolvedValue(undefined),
          waitForInitialization: vi.fn().mockResolvedValue({ sessionId: 'mock-session-id' }),
          getSessionMetadata: vi.fn().mockReturnValue({ permissionMode: 'bypassPermissions' }),
          wireStopHook: vi.fn(),
          queueFrameworkContext: vi.fn(),
          sessionId: 'mock-session-id',
        } as unknown as agentSessionMod.AgentSession;
      } as unknown as typeof agentSessionMod.AgentSession,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults enableFileCheckpointing to true when fileCheckpoints is not set', async () => {
    const owner = new SessionOwner({ model: 'test-model' });
    await owner.create();
    expect(capturedConfig?.enableFileCheckpointing).toBe(true);
  });

  it('sets enableFileCheckpointing to false when fileCheckpoints: false is passed', async () => {
    const owner = new SessionOwner({ model: 'test-model', fileCheckpoints: false });
    await owner.create();
    expect(capturedConfig?.enableFileCheckpointing).toBe(false);
  });
});

