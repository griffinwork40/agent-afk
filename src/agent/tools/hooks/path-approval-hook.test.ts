/**
 * Tests for `createPathApprovalHook` — typed file-tool gate that prompts
 * the user via `elicitationRouter` and translates the answer into grant
 * mutations + hook decisions.
 *
 * Coverage:
 *   - Typed file tools fire the prompt; other tools (bash) do not.
 *   - Paths inside the granted roots do NOT prompt.
 *   - `once` adds + records for post-cleanup; PostToolUse revokes.
 *   - `session` adds and caches; second call to same path does not re-prompt.
 *   - `persist` calls appendGrant.
 *   - `deny` returns block.
 *   - Cancel/decline → block with reason.
 *   - Concurrent calls to the same path dedupe (single prompt).
 *   - Failing-open when grant manager is not wired.
 */

import { describe, expect, it, beforeEach, vi } from 'vitest';
import { homedir } from 'os';
import { elicitationRouter } from '../../elicitation-router.js';
import { createPathApprovalHook } from './path-approval-hook.js';
import { resolveAndContain } from '../handlers/_cwd-utils.js';
import { _resetReadDenylistCacheForTests } from '../handlers/read-denylist.js';
import type { ToolHandlerContext } from '../types.js';
import type { GrantManager } from '../grant-manager.js';
import type { PreToolUseContext, PostToolUseContext } from '../../hooks.js';
import * as permissionsStore from '../../permissions-store.js';

const BASE = '/tmp/repo';

function makeMockGrantManager(initial?: {
  readRoots?: string[];
  writeRoots?: string[];
  /**
   * Pass `undefined` explicitly to model an UNCONFINED session (a plain
   * `afk i` with no worktree). Omitting the key entirely defaults to BASE
   * (a confined session), preserving every pre-existing caller unchanged.
   */
  resolveBase?: string | undefined;
  /** Session in bypassPermissions → getGrants().allowAll === true. */
  allowAll?: boolean;
}): GrantManager & {
  _readRoots: string[];
  _writeRoots: string[];
  _events: Array<{ op: string; path: string }>;
} {
  const readRoots = initial?.readRoots?.slice() ?? [BASE];
  const writeRoots = initial?.writeRoots?.slice() ?? [BASE];
  const resolveBase = initial && 'resolveBase' in initial ? initial.resolveBase : BASE;
  const allowAll = initial?.allowAll === true;
  const events: Array<{ op: string; path: string }> = [];

  return {
    _readRoots: readRoots,
    _writeRoots: writeRoots,
    _events: events,
    addReadRoot(p) {
      if (!readRoots.includes(p)) readRoots.push(p);
      events.push({ op: 'addRead', path: p });
    },
    addWriteRoot(p) {
      if (!readRoots.includes(p)) readRoots.push(p);
      if (!writeRoots.includes(p)) writeRoots.push(p);
      events.push({ op: 'addWrite', path: p });
    },
    revokeRoot(p) {
      const rIdx = readRoots.indexOf(p);
      if (rIdx !== -1) readRoots.splice(rIdx, 1);
      const wIdx = writeRoots.indexOf(p);
      if (wIdx !== -1) writeRoots.splice(wIdx, 1);
      events.push({ op: 'revoke', path: p });
    },
    getGrants() {
      return {
        resolveBase,
        readRoots: readRoots.slice(),
        writeRoots: writeRoots.slice(),
        ...(allowAll ? { allowAll: true } : {}),
      };
    },
  };
}

function preCtx(
  toolName: string,
  input: unknown,
  grantManager?: ReturnType<typeof makeMockGrantManager>,
): PreToolUseContext {
  return {
    event: 'PreToolUse',
    toolName,
    input,
    sessionId: 'sess-1',
    ...(grantManager !== undefined ? { grantManager } : {}),
  };
}

function postCtx(
  toolName: string,
  input: unknown,
  grantManager?: ReturnType<typeof makeMockGrantManager>,
): PostToolUseContext {
  return {
    event: 'PostToolUse',
    toolName,
    input,
    sessionId: 'sess-1',
    ...(grantManager !== undefined ? { grantManager } : {}),
  };
}



beforeEach(() => {
  elicitationRouter.uninstall();
  vi.restoreAllMocks();
});

describe('createPathApprovalHook — typed-tool gating', () => {
  it('does not prompt for tools outside the typed-file-tool set (e.g. bash)', async () => {
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse(preCtx('bash', { command: 'ls' }, mgr));
    expect(decision).toEqual({});
    expect(mgr._events).toHaveLength(0);
  });

  it('does not prompt for inside-cwd paths', async () => {
    const handler = vi.fn(async () => ({ action: 'accept', content: { choice: 'once' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse(
      preCtx('read_file', { file_path: '/tmp/repo/src/foo.ts' }, mgr),
    );
    expect(decision).toEqual({});
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('createPathApprovalHook — session-scoped grants via context.grantManager (#514)', () => {
  // #514: the dispatcher injects the EXECUTING session's provider as
  // context.grantManager. For a forked child that is the CHILD's own grant
  // manager (with its composed writeRoots) — NOT the process-global ref, which
  // is pinned to the top-level session. So a writeRoots-granted sibling write
  // must be ALLOWED even though the parent ref (opts.getGrantManager) does not
  // grant it. This is the interactive-surface gap PR 514 left open: it composed
  // writeRoots into the child config but the hook still checked the parent ref.
  const SIBLING = '/sibling/repo';

  it('ALLOWS a forked-child write to a path in its INJECTED writeRoots (parent ref would deny)', async () => {
    // Parent ref grants only BASE — on its own it would auto-deny the sibling.
    const parentRef = makeMockGrantManager({ writeRoots: [BASE] });
    // Child provider (injected via context) grants BASE + the sibling.
    const childMgr = makeMockGrantManager({ writeRoots: [BASE, SIBLING] });
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'write_file',
      input: { file_path: `${SIBLING}/out.txt`, content: 'x' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      grantManager: childMgr,
    });

    // Not blocked: the child's own grants permit the write, so the `!restricted`
    // early-return fires BEFORE the parentSessionId auto-deny. The remedy the
    // PR advertised is now real on interactive surfaces.
    expect(decision).toEqual({});
    // The parent ref was never consulted for the decision.
    expect(parentRef._events).toHaveLength(0);
  });

  it('STILL auto-denies a forked-child write OUTSIDE its injected grants (confinement preserved)', async () => {
    const childMgr = makeMockGrantManager({ writeRoots: [BASE] });
    const { preToolUse } = createPathApprovalHook({
      // Even a permissive parent ref must not widen the child.
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'write_file',
      input: { file_path: '/sibling/repo/hosts', content: 'x' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      grantManager: childMgr,
    });

    // The sibling path is outside the CHILD's writeRoots → fork auto-deny.
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('Sub-agent path access denied');
  });

  it('injected context.grantManager confines forked-child writes (restrictive injected manager denies out-of-root path)', async () => {
    // The injected (child) manager grants only BASE. A write to the sibling
    // path is outside those grants → restricted → auto-deny, regardless of
    // what any parent-level ref might permit. (No stale opts.getGrantManager
    // fallback exists; the hook reads context.grantManager directly.)
    const injectedMgr = makeMockGrantManager({ writeRoots: [BASE] });
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'write_file',
      input: { file_path: `${SIBLING}/out.txt`, content: 'x' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      grantManager: injectedMgr,
    });

    expect(decision.decision).toBe('block'); // the restrictive injected manager won
  });


});

describe('createPathApprovalHook — sub-agent auto-deny (PR1)', () => {
  // A forked sub-agent (parentSessionId set) must never prompt the operator for
  // out-of-root access — the prompt would surface on the parent's handler with
  // no attribution. The hook auto-denies instead; the sub-agent reports the
  // path requirement back to its parent.
  it('blocks an out-of-root path for a forked sub-agent without prompting', async () => {
    const handler = vi.fn(async () => ({ action: 'accept', content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'read_file',
      input: { file_path: '/etc/hosts' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      grantManager: mgr,
    });

    expect(decision.decision).toBe('block');
    // Never routed to the operator, never granted.
    expect(handler).not.toHaveBeenCalled();
    expect(mgr._events).toHaveLength(0);
  });

  // #435: the deny message must name the concrete remedy (mode-specific).
  it('mentions writeRoots in the deny reason for a write-mode fork', async () => {
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'write_file',
      input: { file_path: '/sibling/repo/hosts', content: 'x' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      grantManager: mgr,
    });

    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('Sub-agent path access denied');
    expect(decision.reason).toContain('write');
    expect(decision.reason).toContain('writeRoots');
  });

  it('mentions read roots in the deny reason for a read-mode fork', async () => {
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'read_file',
      input: { file_path: '/etc/hosts' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      grantManager: mgr,
    });

    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('Sub-agent path access denied');
    expect(decision.reason).toContain('read');
    // Read-mode remedy should NOT mention writeRoots.
    expect(decision.reason).not.toContain('writeRoots');
    // The read remedy must name the same concrete recovery vector the write
    // branch does — a re-dispatch carrying an explicit readRoots grant — rather
    // than vague "the parent can widen access" prose. A fork's roots are fixed
    // at dispatch, so a post-dispatch grant cannot reach it; wording contract
    // and rationale live in `fork-denial-remedy.ts`.
    expect(decision.reason).toContain('`agent` tool');
    expect(decision.reason).toContain('readRoots: ["/etc/hosts"]');
    expect(decision.reason).toContain('fixed at dispatch');
  });

  it('leaves inherited in-root access untouched for a sub-agent (no prompt, no block)', async () => {
    const handler = vi.fn(async () => ({ action: 'accept', content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    // In-root path: the `!restricted` check returns {} BEFORE the sub-agent
    // guard, so paths the parent already grants stay accessible to the child.
    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'read_file',
      input: { file_path: '/tmp/repo/src/foo.ts' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
    });

    expect(decision).toEqual({});
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('createPathApprovalHook — outcome mapping', () => {
  it('once: allows the call, records for post-cleanup; PostToolUse revokes', async () => {
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse, postToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse(
      preCtx('read_file', { file_path: '/etc/hosts' }, mgr),
    );
    expect(decision).toEqual({});
    expect(mgr._readRoots).toContain('/etc/hosts');

    // PostToolUse should revoke the once-grant.
    postToolUse(postCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(mgr._readRoots).not.toContain('/etc/hosts');
    expect(mgr._events.map((e) => e.op)).toEqual(['addRead', 'revoke']);
  });

  it('once: revoke targets the injected context.grantManager (#514)', async () => {
    // #514 PostToolUse mirror: the dispatcher injects the executing session's
    // provider as context.grantManager on BOTH Pre and Post. The "Once"-grant
    // must be added to — and revoked from — that SAME injected manager.
    // There is no process-global ref fallback (#2748 removed opts.getGrantManager);
    // the hook reads context.grantManager directly.
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const injectedMgr = makeMockGrantManager();
    const { preToolUse, postToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    // Pre: approve "once" against the INJECTED manager (context.grantManager).
    const decision = await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, injectedMgr));
    expect(decision).toEqual({});
    expect(injectedMgr._readRoots).toContain('/etc/hosts');

    // Post: revoke must land on the SAME injected manager the Pre check mutated.
    postToolUse(postCtx('read_file', { file_path: '/etc/hosts' }, injectedMgr));
    expect(injectedMgr._readRoots).not.toContain('/etc/hosts');
    expect(injectedMgr._events.map((e) => e.op)).toEqual(['addRead', 'revoke']);
  });

  it('session: adds to readRoots and caches; second call does not re-prompt', async () => {
    const handler = vi.fn(async () => ({ action: 'accept', content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(mgr._readRoots).toContain('/etc/hosts');
  });

  it('persist: calls appendGrant + adds to readRoots', async () => {
    const append = vi.spyOn(permissionsStore, 'appendGrant').mockImplementation(((body: unknown) => {
      return { ...(body as object), id: 'fake-ulid', grantedAt: 'now' };
    }) as never);
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'persist' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'telegram',
    });

    const decision = await preToolUse(
      preCtx('write_file', { file_path: '/sibling/repo/hosts', content: 'x' }, mgr),
    );

    expect(decision).toEqual({});
    expect(mgr._writeRoots).toContain('/sibling/repo/hosts');
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      path: '/sibling/repo/hosts',
      mode: 'write',
      decision: 'allow',
      source: 'elicit:telegram',
    });
  });

  // A browser-granted approval must be auditable AS a browser approval. It
  // persisted as `elicit:unknown` because the surface union gained 'web' but
  // this ternary did not, erasing the provenance of every web grant.
  it('persist: a web-surface grant records source elicit:web', async () => {
    const append = vi.spyOn(permissionsStore, 'appendGrant').mockImplementation(((body: unknown) => {
      return { ...(body as object), id: 'fake-ulid', grantedAt: 'now' };
    }) as never);
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'persist' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'web',
    });

    await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));

    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({ source: 'elicit:web' });
  });

  it('deny: returns block with descriptive reason', async () => {
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'deny' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse(
      preCtx('read_file', { file_path: '/etc/hosts' }, mgr),
    );
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('/etc/hosts');
    expect(mgr._events).toHaveLength(0);
  });

  it('decline → block', async () => {
    elicitationRouter.install(async () => ({ action: 'decline' }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });
    const decision = await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(decision.decision).toBe('block');
  });

  it('cancel → block with cancel-specific message', async () => {
    elicitationRouter.install(async () => ({ action: 'cancel' }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });
    const decision = await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('cancelled');
  });
});

describe('createPathApprovalHook — allowAll bypass (bypassPermissions, PR2)', () => {
  // When the provider reports allowAll (session in bypassPermissions), the hook
  // must NOT prompt for out-of-root paths — wouldBeRestricted returns
  // not-restricted, mirroring the handler's resolveAndContain which also admits
  // the path. This is what makes "bypass" actually skip the approval prompt.
  it('does not prompt for an out-of-root path when grants.allowAll is true', async () => {
    const handler = vi.fn(async () => ({ action: 'accept', content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const bypassMgr = { ...mgr, getGrants: () => ({ ...mgr.getGrants(), allowAll: true }) };
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, bypassMgr));
    expect(decision).toEqual({});
    expect(handler).not.toHaveBeenCalled();
    expect(mgr._events).toHaveLength(0);
  });
});

describe('createPathApprovalHook — concurrency dedup', () => {
  it('two concurrent calls to the same path produce one prompt', async () => {
    let resolveHandler: (() => void) | undefined;
    const handler = vi.fn(() =>
      new Promise<{ action: 'accept'; content: { choice: string } }>((res) => {
        resolveHandler = () => res({ action: 'accept', content: { choice: 'session' } });
      }),
    );
    elicitationRouter.install(handler as never);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    // Fire two concurrent calls for the SAME path.
    const a = preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    const b = preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));

    // Flush microtasks so the elicitation-router's serial queue fires the
    // handler (which sets resolveHandler) before we try to call it.
    await Promise.resolve();
    await Promise.resolve();

    // Resolve the single in-flight prompt.
    resolveHandler?.();
    await Promise.all([a, b]);

    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('createPathApprovalHook — turn-signal cancellation (F2 regression)', () => {
  it('forwards the turn signal so an abort cancels a pending prompt (no infinite hang)', async () => {
    // Handler mirrors the real REPL/Telegram handlers: it settles ONLY when
    // its signal aborts. Pre-fix the hook passed a throwaway signal, so this
    // prompt would hang forever and the test would time out.
    const handler = (_req: unknown, opts: { signal: AbortSignal }) =>
      new Promise((resolve) => {
        opts.signal.addEventListener('abort', () => resolve({ action: 'decline' }), {
          once: true,
        });
      });
    elicitationRouter.install(handler as never);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const controller = new AbortController();
    const pending = preToolUse(
      preCtx('read_file', { file_path: '/etc/hosts' }, mgr),
      controller.signal,
    );
    // Let the router enqueue and start awaiting the handler, then abort.
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();

    const decision = await pending;
    expect(decision.decision).toBe('block'); // router returns decline on abort → block
    expect(mgr._readRoots).not.toContain('/etc/hosts');
  });
});

describe('createPathApprovalHook — SessionEnd once-grant sweep (F3 regression)', () => {
  it('revokes a once-grant whose PostToolUse never ran (abort safety net)', async () => {
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse, sessionEnd } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    // Approve "once" — root added + recorded for cleanup.
    await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(mgr._readRoots).toContain('/etc/hosts');

    // PostToolUse never fires (the call's signal aborted). Without the sweep
    // the once-grant would leak into a full-session grant. SessionEnd cleans it.
    sessionEnd({ event: 'SessionEnd', sessionId: 'sess-1' });
    expect(mgr._readRoots).not.toContain('/etc/hosts');
    expect(mgr._events.map((e) => e.op)).toEqual(['addRead', 'revoke']);
  });

  it('is a no-op when no once-grants are outstanding', () => {
    const mgr = makeMockGrantManager();
    const { sessionEnd } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });
    sessionEnd({ event: 'SessionEnd', sessionId: 'sess-1' });
    expect(mgr._events).toHaveLength(0);
  });
});

describe('createPathApprovalHook — failsafe behavior', () => {
  it('fails open when no grant manager is wired (headless surfaces)', async () => {
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'deny' } }));
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'unknown',
    });

    const decision = await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }));
    // No grant manager → no pre-check; the handler's own resolveAndContain
    // will enforce containment as it does today.
    expect(decision).toEqual({});
  });
});

describe('createPathApprovalHook — M1: once-grant revoked on error path', () => {
  it('PostToolUse with isError result still revokes the once-grant', async () => {
    // The dispatcher catches handler throws and converts them to
    // { content, isError: true }, then calls firePostToolUse unconditionally.
    // This test verifies postToolUseImpl revokes regardless of error status
    // (the PostToolUseContext does not carry an error flag — revoke is
    // unconditional on PostToolUse, which is correct).
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse, postToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    // Pre: approve once — grant added.
    await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(mgr._readRoots).toContain('/etc/hosts');

    // Post fires even when the tool call produced an error result
    // (dispatcher calls firePostToolUse after its try/catch). Simulate by
    // calling postToolUse directly — the context carries no error flag.
    const postDecision = postToolUse(postCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(postDecision).toEqual({});

    // Grant must be revoked.
    expect(mgr._readRoots).not.toContain('/etc/hosts');
    expect(mgr._events.map((e) => e.op)).toEqual(['addRead', 'revoke']);
  });
});

describe('createPathApprovalHook — M1 cwd: stored-cwd revoke is cwd-drift-safe', () => {
  it('Post uses the cwd captured at Pre time even if getCwd() changes between calls', async () => {
    // Pre fires with cwd = /tmp/repo; between Pre and Post the cwd drifts to
    // /tmp/other. postToolUseImpl must still find and revoke the entry using
    // the stored pre-cwd, not the current (drifted) one.
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const mgr = makeMockGrantManager();

    let currentCwd = BASE; // mutable — simulates a cwd change mid-call.
    const { preToolUse, postToolUse } = createPathApprovalHook({
      getCwd: () => currentCwd,
      surface: 'repl',
    });

    // Pre fires while cwd is BASE.
    await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(mgr._readRoots).toContain('/etc/hosts');

    // Simulate cwd changing between Pre and Post (e.g. /cwd command).
    currentCwd = '/tmp/other-repo';

    // Post must still revoke using the Pre-captured cwd.
    postToolUse(postCtx('read_file', { file_path: '/etc/hosts' }, mgr));
    expect(mgr._readRoots).not.toContain('/etc/hosts');
    expect(mgr._events.map((e) => e.op)).toEqual(['addRead', 'revoke']);
  });
});

describe('createPathApprovalHook — M5: audit log line emitted per decision', () => {
  it('emits a [path-approval] log line on the "once" decision', async () => {
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await preToolUse(preCtx('read_file', { file_path: '/etc/hosts' }, mgr));

    const calls = spy.mock.calls.map((args) => String(args[0]));
    const logLine = calls.find((l) => l.startsWith('[path-approval]'));
    expect(logLine).toBeDefined();
    expect(logLine).toContain('surface=repl');
    expect(logLine).toContain('tool=read_file');
    expect(logLine).toContain('path=/etc/hosts');
    expect(logLine).toContain('outcome=once');
  });

  it('emits a [path-approval] log line on the "deny" decision', async () => {
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'deny' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'telegram',
    });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await preToolUse(preCtx('write_file', { file_path: '/sibling/repo/hosts', content: 'x' }, mgr));

    const calls = spy.mock.calls.map((args) => String(args[0]));
    const logLine = calls.find((l) => l.startsWith('[path-approval]'));
    expect(logLine).toBeDefined();
    expect(logLine).toContain('surface=telegram');
    expect(logLine).toContain('tool=write_file');
    expect(logLine).toContain('outcome=deny');
  });
});

describe('createPathApprovalHook — unconfined-session forks (deny-all regression)', () => {
  // Regression for the sub-agent deny-all bug. A plain `afk i` REPL (no -w, no
  // resume) is UNCONFINED: getGrants().resolveBase === undefined. But the REPL
  // wires getCwd to a CONCRETE dir (bootstrap.ts: effectiveCwd ?? process.cwd()).
  // A no-cwd fork of that session inherits an EMPTY readRoots. The old hook did
  // `resolveBase: grants.resolveBase ?? cwd` → concrete base + [] roots →
  // wouldBeRestricted flagged EVERY path (`[] ?? [base]` stays `[]`) → the fork
  // (which cannot prompt) auto-denied all reads. The HANDLER (resolveAndContain)
  // always ALLOWED these reads, so the two layers disagreed. These tests pin the
  // hook to the handler for the unconfined case.
  const REPO = '/tmp/unconfined-repo';

  it('does NOT block a fork reading a repo file when the parent is unconfined', async () => {
    const mgr = makeMockGrantManager({ resolveBase: undefined, readRoots: [] });
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => REPO, // REPL fabricates a concrete cwd even when unconfined
      surface: 'repl',
    });
    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'read_file',
      input: { file_path: `${REPO}/package.json` },
      sessionId: 'child-1',
      parentSessionId: 'parent-1', // a FORK
      grantManager: mgr,
    });
    expect(decision).toEqual({}); // allowed — the bug would have blocked it
  });

  it('does NOT block a fork glob/grep of an arbitrary absolute path when unconfined', async () => {
    const mgr = makeMockGrantManager({ resolveBase: undefined, readRoots: [] });
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => REPO,
      surface: 'repl',
    });
    for (const [tool, input] of [
      ['glob', { pattern: '**/*.ts', path: '/some/other/tree' }],
      ['grep', { pattern: 'x', path: '/yet/another/tree' }],
    ] as const) {
      const decision = await preToolUse({
        event: 'PreToolUse',
        toolName: tool,
        input,
        sessionId: 'child-1',
        parentSessionId: 'parent-1',
        grantManager: mgr,
      });
      expect(decision).toEqual({});
    }
  });

  it('does NOT block a fork reading ~/.afk/state (skill-preflight inputs — #554 must not regress)', async () => {
    const mgr = makeMockGrantManager({ resolveBase: undefined, readRoots: [] });
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => REPO,
      surface: 'repl',
    });
    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'read_file',
      input: { file_path: `${homedir()}/.afk/state/skill-preflight/s/pr-553.diff` },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',
      grantManager: mgr,
    });
    expect(decision).toEqual({});
  });
});

describe('createPathApprovalHook — read-denylist floor', () => {
  beforeEach(() => _resetReadDenylistCacheForTests());

  const CREDS = [
    `${homedir()}/.ssh/id_rsa`,
    `${homedir()}/.afk/config/afk.env`,
    `${homedir()}/.aws/credentials`,
  ];

  for (const p of CREDS) {
    it(`blocks a fork reading credential path ${p.replace(homedir(), '~')}`, async () => {
      const mgr = makeMockGrantManager({ resolveBase: undefined, readRoots: [] });
      const { preToolUse } = createPathApprovalHook({
        getCwd: () => '/tmp/x',
        surface: 'repl',
      });
      const decision = await preToolUse({
        event: 'PreToolUse',
        toolName: 'read_file',
        input: { file_path: p },
        sessionId: 'child-1',
        parentSessionId: 'parent-1',
        grantManager: mgr,
        // Forks are headless (fork-child-config defaults isNonInteractive).
        nonInteractive: true,
      });
      expect(decision.decision).toBe('block');
      expect(decision.reason).toContain('protected credential/secret path');
    });
  }

  it('interactive: a built-in credential path is not a credential refusal (bypass allows it)', async () => {
    const mgr = makeMockGrantManager({ allowAll: true });
    const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });
    const decision = await preToolUse(preCtx('read_file', { file_path: `${homedir()}/.ssh/id_rsa` }, mgr));
    expect(decision).toEqual({});
  });

  it('interactive: an out-of-root credential path goes to the normal approval prompt', async () => {
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'once' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });
    const decision = await preToolUse(preCtx('read_file', { file_path: `${homedir()}/.aws/credentials` }, mgr));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(decision).toEqual({});
  });

  it('interactive: an operator AFK_READ_DENYLIST entry is still a credential refusal', async () => {
    const extra = `${BASE}/operator-secret`;
    vi.stubEnv('AFK_READ_DENYLIST', extra);
    _resetReadDenylistCacheForTests();
    try {
      const mgr = makeMockGrantManager({ allowAll: true });
      const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });
      const decision = await preToolUse(preCtx('read_file', { file_path: `${extra}/x` }, mgr));
      expect(decision.decision).toBe('block');
      expect(decision.reason).toContain('protected credential/secret path');
    } finally {
      vi.unstubAllEnvs();
      _resetReadDenylistCacheForTests();
    }
  });

  it('headless: blocks a credential read even in bypass (allowAll) mode', async () => {
    const mgr = makeMockGrantManager({ allowAll: true });
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });
    const decision = await preToolUse({
      ...preCtx('read_file', { file_path: `${homedir()}/.ssh/id_rsa` }, mgr),
      nonInteractive: true,
    });
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('protected credential/secret path');
  });

  it('does NOT deny ~/.afk/state but DOES deny ~/.afk/config (handler floor)', () => {
    _resetReadDenylistCacheForTests();
    const unconfined = { resolveBase: undefined } as unknown as ToolHandlerContext;
    expect(() =>
      resolveAndContain(`${homedir()}/.afk/state/x/y.diff`, unconfined, 'read'),
    ).not.toThrow();
    expect(() =>
      resolveAndContain(`${homedir()}/.afk/config/afk.env`, unconfined, 'read'),
    ).toThrow(/credential\/secret/);
  });
});

describe('createPathApprovalHook — write credential floor', () => {
  for (const grants of [
    { allowAll: true },
    { resolveBase: undefined, writeRoots: [] },
    { writeRoots: [homedir()] },
  ]) {
    for (const [surface, target, nonInteractive] of [
      ['headless', `${homedir()}/.ssh/config`, true],
      ['interactive', `${homedir()}/.afk/config/afk.env`, false],
      ['interactive', `${homedir()}/Library/LaunchAgents/x.plist`, false],
    ] as const) {
      it(`${surface}: never prompts or grants protected writes to ${target.replace(homedir(), '~')}: ${JSON.stringify(grants)}`, async () => {
        const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
        elicitationRouter.install(handler);
        const mgr = makeMockGrantManager(grants);
        const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });
        for (const toolName of ['write_file', 'edit_file', 'patch_apply']) {
          const input = toolName === 'patch_apply'
            ? { changes: [{ path: target, content: 'bad' }] }
            : { file_path: target, content: 'bad' };
          const decision = await preToolUse({ ...preCtx(toolName, input, mgr), ...(nonInteractive ? { nonInteractive } : {}) });
          expect(decision.decision).toBe('block');
          expect(decision.reason).toContain('refusing to write to protected path');
        }
        expect(handler).not.toHaveBeenCalled();
        expect(mgr._events).toHaveLength(0);
      });
    }
  }

  it('interactive: a dropped credential-family write is not refused by the floor (bypass allows it)', async () => {
    const mgr = makeMockGrantManager({ allowAll: true });
    const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });
    const decision = await preToolUse(preCtx('write_file', { file_path: `${homedir()}/.ssh/config`, content: 'x' }, mgr));
    expect(decision).toEqual({});
  });
});

describe('createPathApprovalHook — patch_apply with JSON-string-encoded changes', () => {
  beforeEach(() => _resetReadDenylistCacheForTests());

  it('extractCandidatePath decodes JSON-string changes and prompts for approval', async () => {
    // `changes` is a JSON-encoded string (a shape some models emit). The hook
    // must decode it, find the out-of-root path, and elicit an approval prompt.
    // Use /sibling/outside/file.ts — outside BASE (/tmp/repo) and not in a
    // scratch root (/tmp), so the write-containment check fires normally.
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager(); // readRoots/writeRoots = [BASE], resolveBase = BASE
    const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });

    const input = {
      changes: JSON.stringify([{ path: '/sibling/outside/file.ts', edits: [] }]),
    };

    const decision = await preToolUse(preCtx('patch_apply', input, mgr));

    // The handler must have been called — extractCandidatePath decoded the
    // string and found an out-of-root path, triggering the approval flow.
    expect(handler).toHaveBeenCalledTimes(1);
    // Session grant was chosen → hook returns {} (allow).
    expect(decision).toEqual({});
  });

  it('extractAllPaths decodes JSON-string changes so all paths are gated', async () => {
    // A multi-entry JSON-string `changes` value. extractAllPaths must decode it
    // and surface both paths in the approval prompt (at minimum the handler fires).
    // Paths must be outside BASE and outside scratch (/tmp) so containment fires.
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });

    const input = {
      changes: JSON.stringify([
        { path: '/sibling/outside/a.ts', edits: [] },
        { path: '/sibling/outside/b.ts', edits: [] },
      ]),
    };

    const decision = await preToolUse(preCtx('patch_apply', input, mgr));

    expect(handler).toHaveBeenCalled();
    expect(decision).toEqual({});
  });

  it('JSON-string changes that are invalid JSON do not crash — hook passes through', async () => {
    // An unparseable string must not throw. extractCandidatePath returns
    // undefined (no array → no candidate path) so the hook short-circuits.
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });

    const input = { changes: 'not-valid-json' };

    const decision = await preToolUse(preCtx('patch_apply', input, mgr));

    // No crash, no block — hook returns {} because extractCandidatePath yields
    // undefined for a non-array changes value.
    expect(decision).toEqual({});
    expect(handler).not.toHaveBeenCalled();
  });

  it('JSON-string changes that decode to non-array do not crash — hook passes through', async () => {
    // A string that IS valid JSON but decodes to an object (not an array) must
    // not crash. Array.isArray guard is enforced after decode.
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({ getCwd: () => BASE, surface: 'repl' });

    const input = { changes: JSON.stringify({ path: '/tmp/x.ts' }) };

    const decision = await preToolUse(preCtx('patch_apply', input, mgr));

    expect(decision).toEqual({});
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('path-approval hook ↔ handler parity (the divergence six PRs kept re-introducing)', () => {
  // Invariant: the hook's read verdict must match the handler's resolveAndContain
  // verdict. The bug was a DIVERGENCE — the hook blocked reads the handler would
  // allow. This matrix turns "the two layers must agree" into a CI tripwire.
  beforeEach(() => _resetReadDenylistCacheForTests());

  const CWD = '/tmp/matrix-repo';
  type Grants = {
    resolveBase: string | undefined;
    readRoots: string[];
    writeRoots: string[];
    allowAll?: boolean;
  };
  const cases: Array<{ name: string; grants: Grants; path: string }> = [
    { name: 'unconfined + empty roots (the bug), repo file', grants: { resolveBase: undefined, readRoots: [], writeRoots: [] }, path: `${CWD}/pkg.json` },
    { name: 'unconfined + empty roots, /etc/hosts', grants: { resolveBase: undefined, readRoots: [], writeRoots: [] }, path: '/etc/hosts' },
    { name: 'confined, path inside root', grants: { resolveBase: CWD, readRoots: [CWD], writeRoots: [CWD] }, path: `${CWD}/src/a.ts` },
    { name: 'confined, path OUTSIDE root', grants: { resolveBase: CWD, readRoots: [CWD], writeRoots: [CWD] }, path: '/tmp/other/x.ts' },
    { name: 'bypass mode, out-of-root path', grants: { resolveBase: CWD, readRoots: [CWD], writeRoots: [CWD], allowAll: true }, path: '/var/log/x' },
    // SSH public-key pattern carve-out: both layers must agree on allow/deny.
    { name: 'bypass mode, ssh public key', grants: { resolveBase: CWD, readRoots: [CWD], writeRoots: [CWD], allowAll: true }, path: `${homedir()}/.ssh/id_ed25519.pub` },
    { name: 'bypass mode, ssh private key', grants: { resolveBase: CWD, readRoots: [CWD], writeRoots: [CWD], allowAll: true }, path: `${homedir()}/.ssh/id_ed25519` },
    { name: 'bypass mode, nested .pub under ssh', grants: { resolveBase: CWD, readRoots: [CWD], writeRoots: [CWD], allowAll: true }, path: `${homedir()}/.ssh/keys/x.pub` },
  ];

  for (const c of cases) for (const interactive of [false, true]) {
    it(`hook allows iff handler allows — ${interactive ? 'interactive' : 'headless'}, ${c.name}`, async () => {
      const mgr = makeMockGrantManager({
        resolveBase: c.grants.resolveBase,
        readRoots: c.grants.readRoots,
        writeRoots: c.grants.writeRoots,
        ...(c.grants.allowAll ? { allowAll: true } : {}),
      });
      const { preToolUse } = createPathApprovalHook({
        getCwd: () => CWD,
        surface: 'repl',
      });

      // Handler verdict: does resolveAndContain throw?
      const handlerCtx = {
        resolveBase: c.grants.resolveBase,
        readRoots: c.grants.readRoots,
        writeRoots: c.grants.writeRoots,
        ...(c.grants.allowAll ? { allowAll: true } : {}),
        ...(interactive ? { interactive: true } : {}),
      } as unknown as ToolHandlerContext;
      let handlerAllows = true;
      try {
        resolveAndContain(c.path, handlerCtx, 'read');
      } catch {
        handlerAllows = false;
      }

      // Hook verdict for a FORK (deterministic: no prompt — allow ⇒ {}, restrict ⇒ block).
      const decision = await preToolUse({
        event: 'PreToolUse',
        toolName: 'read_file',
        input: { file_path: c.path },
        sessionId: 'child-1',
        parentSessionId: 'parent-1',
        grantManager: mgr,
        ...(interactive ? {} : { nonInteractive: true }),
      });
      const hookAllows = Object.keys(decision).length === 0;

      expect(hookAllows).toBe(handlerAllows);
    });
  }
});

describe('createPathApprovalHook — model_complete input_path', () => {
  // model_complete is in TYPED_FILE_TOOLS and extractCandidatePath returns the
  // `input_path` field. An outside-root input_path must trigger the approval
  // prompt just like read_file would. A model_complete call without input_path
  // must be a no-op (no candidate path → hook returns {} immediately).

  it('prompts for approval when input_path is outside the session read roots', async () => {
    // The elicitation handler grants session access — we care that it WAS called
    // (i.e. the hook forwarded model_complete + input_path to the prompt flow).
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager(); // roots: [BASE]
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse(
      preCtx('model_complete', { prompt: 'summarise', input_path: '/etc/passwd' }, mgr),
    );

    // The hook must have routed the prompt and granted access (session choice).
    expect(decision).toEqual({});
    expect(handler).toHaveBeenCalledTimes(1);
    // Grant was added to the read roots.
    expect(mgr._readRoots).toContain('/etc/passwd');
    expect(mgr._writeRoots).not.toContain('/etc/passwd');
  });

  it('does NOT prompt when input_path is absent (no-file model_complete call)', async () => {
    // A model_complete call without input_path reads no file; extractCandidatePath
    // returns undefined, so the hook short-circuits before any containment check.
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager();
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse(
      preCtx('model_complete', { prompt: 'what is 2+2?' }, mgr),
    );

    // Hook must pass through without any grant mutation or prompt.
    expect(decision).toEqual({});
    expect(handler).not.toHaveBeenCalled();
    expect(mgr._events).toHaveLength(0);
  });

  it('once grant: allows the call, records for post-cleanup; PostToolUse revokes the temporary read root', async () => {
    // The "once" choice grants single-use read access — the root is added
    // before the tool call and revoked by PostToolUse. Verify the full lifecycle
    // works for model_complete + input_path, mirroring the read_file once tests.
    elicitationRouter.install(async () => ({ action: 'accept' as const, content: { choice: 'once' } }));
    const mgr = makeMockGrantManager();
    const { preToolUse, postToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    // PreToolUse: outside-root input_path must be approved once.
    const decision = await preToolUse(
      preCtx('model_complete', { prompt: 'summarise', input_path: '/etc/hosts' }, mgr),
    );
    expect(decision).toEqual({});
    // The once-grant must have added the path to readRoots temporarily.
    expect(mgr._readRoots).toContain('/etc/hosts');
    expect(mgr._events.map((e) => e.op)).toEqual(['addRead']);

    // PostToolUse: the once-grant must be revoked after the tool completes.
    postToolUse(postCtx('model_complete', { prompt: 'summarise', input_path: '/etc/hosts' }, mgr));
    expect(mgr._readRoots).not.toContain('/etc/hosts');
    expect(mgr._events.map((e) => e.op)).toEqual(['addRead', 'revoke']);
  });

  it('subagent auto-deny: blocks an out-of-root input_path inside a fork without prompting', async () => {
    // A forked sub-agent (parentSessionId set) must never elicit a prompt.
    // Instead the hook auto-denies and returns a block decision so the fork
    // reports the path requirement back to its parent (path-approval-hook.ts:301).
    const handler = vi.fn(async () => ({ action: 'accept' as const, content: { choice: 'session' } }));
    elicitationRouter.install(handler);
    const mgr = makeMockGrantManager(); // roots: [BASE]
    const { preToolUse } = createPathApprovalHook({
      getCwd: () => BASE,
      surface: 'repl',
    });

    const decision = await preToolUse({
      event: 'PreToolUse',
      toolName: 'model_complete',
      input: { prompt: 'summarise', input_path: '/etc/passwd' },
      sessionId: 'child-1',
      parentSessionId: 'parent-1',   // marks this as a fork
      grantManager: mgr,
    });

    // Must be a hard block — never pass through, never prompt the operator.
    expect(decision).toMatchObject({ decision: 'block' });
    expect(handler).not.toHaveBeenCalled();
    // No grant mutations: the denied path must not have been added to the roots.
    expect(mgr._readRoots).not.toContain('/etc/passwd');
    expect(mgr._events).toHaveLength(0);
  });

});
