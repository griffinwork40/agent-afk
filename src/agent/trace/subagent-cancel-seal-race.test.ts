/**
 * Scenario 1 (#3714): cancellation terminal row survives an immediate seal.
 *
 * The fix in #3714 (commit 6f391479d, `fix(#3714): await pending child
 * cancellation writes inside TraceWriter.seal()`) stored the cancellation
 * trace emit in `SubagentHandleImpl._pendingCancellationWrite` so the drain
 * (`abortAllAndDrainImpl`) can await it within the timeout bound before the
 * owning session seals.
 *
 * Without the fix: `cancel()` fired `emitSubagentLifecycle(...)` void
 * (fire-and-forget). When the trace writer's `write()` was async (real
 * sink latency, OS flush, or any delayed write path), the emit promise was
 * still in-flight when the drain returned. The session then immediately
 * sealed the writer (`sealed = true`), causing the deferred write to throw
 * `'trace is sealed; write() rejected'` — swallowed by emitSubagentLifecycle
 * — leaving the trace with a `started` row and no `cancelled` row.
 *
 * The existing M1 test (`subagent-terminal-seal-race.test.ts`) covers the
 * **succeeded** path through `runToResult`. This file covers the
 * **cancellation** path: `handle.cancel()` → `_pendingCancellationWrite`
 * → seal — the specific seam the #3714 fix targets.
 *
 * Test strategy
 * -------------
 * Reuse the `DeferringTraceWriter` pattern from `subagent-terminal-seal-
 * race.test.ts`: a thin proxy whose `write()` yields to a macrotask before
 * delegating. Under this proxy:
 *
 *   - **Buggy** (fire-and-forget): `cancel()` returns before the deferred
 *     write lands; the drain sees an already-resolved `_pendingCancellationWrite`
 *     (the initial `Promise.resolve()`), seals immediately, and the late
 *     `write()` is rejected + swallowed → event LOST.
 *   - **Fixed** (stored promise): `cancel()` stores the real emit promise in
 *     `_pendingCancellationWrite`; the drain awaits it before sealing → event
 *     PRESENT.
 *
 * The test drives the FIXED path: await `_pendingCancellationWrite` before
 * sealing (mirroring `abortAllAndDrainImpl`), then assert the `cancelled`
 * row is present and precedes `session_sealed`.
 *
 * Suite rules: local, deterministic, no model calls, no network, no sleeps.
 * Explicit synchronization via `_pendingCancellationWrite` (the promise the
 * drain awaits) — no `setTimeout` polling.
 *
 * Refs: #3714
 */

import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { IAgentSession, Message, OutputEvent } from '../types.js';
import { SubagentHandleImpl } from '../subagent/handle.js';
import { AbortGraph } from '../abort-graph.js';
import { NdjsonTraceWriter } from './writer.js';
import type { TraceWriter } from './writer.js';
import { emitSubagentLifecycle } from './emit.js';
import type { SessionSealedPayload, TraceEventInput } from './types.js';

// ---------------------------------------------------------------------------
// DeferringTraceWriter — reproduces the production timing gap deterministically
// ---------------------------------------------------------------------------

/**
 * Wraps a real {@link NdjsonTraceWriter} but defers each `write()` to a
 * macrotask before delegating. Models the production timing gap: the
 * cancellation write reaches the writer AFTER the caller's synchronous
 * continuation (and, in the buggy fire-and-forget path, the owning session's
 * immediate seal) runs. `seal()`/`close()` are NOT deferred so a promptly
 * sealing parent correctly races the deferred write.
 */
class DeferringTraceWriter implements TraceWriter {
  constructor(private readonly inner: NdjsonTraceWriter) {}

  async write(event: TraceEventInput): Promise<void> {
    // Yield to a macrotask — caller's synchronous continuation (and an
    // immediate seal) runs before the real write is even attempted.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return this.inner.write(event);
  }

  getTracePath(): string {
    return this.inner.getTracePath();
  }

  async seal(payload: SessionSealedPayload, pendingWrites?: readonly Promise<void>[]): Promise<void> {
    return this.inner.seal(payload, pendingWrites);
  }

  async close(): Promise<void> {
    return this.inner.close();
  }
}

// ---------------------------------------------------------------------------
// Mock session — cancel() does not await an in-flight run; a minimal stub
// that satisfies SubagentHandleImpl's constructor and cancel() path.
// ---------------------------------------------------------------------------

function mockIdleSession(): IAgentSession {
  return {
    sessionId: 'mock-cancel-session',
    state: 'idle',
    abortSignal: new AbortController().signal,
    async sendMessage() {
      return { role: 'assistant', content: '', timestamp: new Date() } as Message;
    },
    async *sendMessageStream() {},
    async interrupt() {},
    async close() {},
    async reset() {},
    async setModel() {},
    async setPermissionMode() {},
    waitForInitialization: async () => ({
      sessionId: 'mock-cancel-session',
      model: 'test-model',
      persistSession: true,
    }),
    getSessionIdentity: () => ({ persistSession: true }),
    getSessionMetadata: () => ({
      sessionId: 'mock-cancel-session',
      model: 'test-model',
      persistSession: true,
    }),
    getQuery: () => { throw new Error('not implemented'); },
    getLastResponseMetadata: () => null,
    getOutputStream: async function* () {},
    getInputStreamRef: () => ({ pushUserMessage: vi.fn() }),
    supportedCommands: async () => [],
    supportedModels: async () => [],
    supportedAgents: async () => [],
    getContextUsage: async () => ({ contextLimitTokens: 0, contextUsedTokens: 0 }),
    mcpServerStatus: async () => [],
    accountInfo: async () => ({ name: 'test', email: 'test@example.com' }),
  } as unknown as IAgentSession;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Scenario 1 (#3714) — cancellation terminal row survives an immediate seal', () => {
  /**
   * Core invariant: `handle.cancel()` stores its trace emit in
   * `_pendingCancellationWrite`. The drain awaits that promise before sealing
   * so the `cancelled` lifecycle row is durable even when the writer's
   * `write()` is async (DeferringTraceWriter). Mirrors the production path in
   * `abortAllAndDrainImpl` (subagent.drain.ts:85-88).
   */
  it('persists the cancelled event before the owning session seals (deferred-write race)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-cancel-seal-race-'));
    try {
      const inner = new NdjsonTraceWriter({ traceDir: dir });
      const writer = new DeferringTraceWriter(inner);

      const graph = new AbortGraph();
      const controller = new AbortController();
      graph.register('root', controller);

      const handle = new SubagentHandleImpl(
        'sa-cancel-seal-race',
        mockIdleSession(),
        controller,
        graph,
        undefined, // outputSchema
        5000,      // timeoutMs
        undefined, // hookRegistry
        vi.fn(),   // onTerminal
        undefined, // parentInputStreamRef
        undefined, // parentAbortSignal
        undefined, // agentType
        undefined, // progressSink
        undefined, // parentId
        writer,    // traceWriter
      );

      // The drain pattern from abortAllAndDrainImpl (subagent.drain.ts:82-89):
      // cancel() fires the emit and stores its promise in _pendingCancellationWrite.
      await handle.cancel();
      // The drain explicitly awaits _pendingCancellationWrite within its timeout
      // bound. Without this await (the pre-fix path), the deferred write would
      // still be in-flight when the seal fires, losing the row.
      await handle._pendingCancellationWrite;

      // Owning session seals immediately after the drain returns — same window
      // that the #3714 fix closes.
      await writer.seal({
        status: 'cancelled',
        finalCostUsd: 0,
        finalTurnCount: 0,
        closedAt: new Date().toISOString(),
      });

      const content = await readFile(join(dir, 'trace.jsonl'), 'utf8');
      const lines = content
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { kind: string; payload: Record<string, unknown> });

      // The `cancelled` lifecycle row must be present.
      const cancelled = lines.find(
        (l) =>
          l.kind === 'subagent_lifecycle' &&
          l.payload['transition'] === 'cancelled',
      );
      expect(
        cancelled,
        'subagent_lifecycle.cancelled must be persisted before the seal (#3714 regression)',
      ).toBeDefined();
      expect(cancelled?.payload['subagentId']).toBe('sa-cancel-seal-race');
      expect(cancelled?.payload['source']).toBe('explicit');

      // The `cancelled` row must precede `session_sealed` on disk.
      const cancelledIdx = lines.findIndex(
        (l) =>
          l.kind === 'subagent_lifecycle' &&
          l.payload['transition'] === 'cancelled',
      );
      const sealedIdx = lines.findIndex((l) => l.kind === 'session_sealed');
      expect(cancelledIdx).toBeGreaterThanOrEqual(0);
      expect(sealedIdx).toBeGreaterThan(cancelledIdx);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * Structural contract: `_pendingCancellationWrite` is initialized to
   * `Promise.resolve()` and replaced by a real emit promise only after
   * `cancel()` fires. The drain awaits whatever promise is stored — the
   * initial resolved promise is a no-op; the post-cancel promise blocks
   * until the deferred write completes.
   *
   * This test asserts that after `cancel()`, the stored promise is NOT the
   * initial resolved sentinel but the actual emit promise (i.e. it does not
   * resolve synchronously before the deferred write can land).
   */
  it('_pendingCancellationWrite resolves only after the deferred write completes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-cancel-seal-race-2-'));
    try {
      const inner = new NdjsonTraceWriter({ traceDir: dir });
      const writer = new DeferringTraceWriter(inner);

      const graph = new AbortGraph();
      const controller = new AbortController();
      graph.register('root', controller);

      const handle = new SubagentHandleImpl(
        'sa-cancel-write-order',
        mockIdleSession(),
        controller,
        graph,
        undefined, undefined, undefined,
        vi.fn(), undefined, undefined, undefined, undefined, undefined,
        writer,
      );

      // Capture the initial sentinel promise BEFORE cancel().
      const initialPromise = handle._pendingCancellationWrite;

      await handle.cancel();

      // After cancel(), the stored promise must be a DIFFERENT object — the
      // real emit promise, not the initial sentinel.
      expect(handle._pendingCancellationWrite).not.toBe(initialPromise);

      // Awaiting it must succeed (write delivered to the deferring writer).
      await expect(handle._pendingCancellationWrite).resolves.toBeUndefined();

      // The trace file must now contain the cancelled row.
      const content = await readFile(join(dir, 'trace.jsonl'), 'utf8');
      expect(content).toContain('"cancelled"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 2 (#5826): DeferringTraceWriter.seal() forwards pendingWrites
// ---------------------------------------------------------------------------

/**
 * Scenario 2 (#5826): `DeferringTraceWriter.seal(payload, pendingWrites)`
 * must forward the `pendingWrites` array to the inner writer so that in-flight
 * child terminal emits land ahead of `session_sealed` even when `seal()` is
 * called through the deferring proxy.
 *
 * The fix in #5788 added the `pendingWrites` parameter to
 * `DeferringTraceWriter.seal()` and forwarded it to `inner.seal()`. Without
 * the forwarding, a non-empty `pendingWrites` array passed to the proxy is
 * silently dropped — `inner.seal()` receives no pending array, closes the
 * write gate immediately, and any late-arriving child write is rejected and
 * lost.
 *
 * Test strategy
 * -------------
 * Reuse `DeferringTraceWriter` from Scenario 1. Create a child-sink that
 * gates its `write()` on a manually-controlled promise, emit a cancelled
 * lifecycle row through it (producing a `pending` promise), pass that promise
 * to `DeferringTraceWriter.seal()`, then open the gate and await the seal.
 * Assert:
 *   1. The `cancelled` row is present in the trace.
 *   2. The `cancelled` row precedes `session_sealed`.
 *   3. Exactly one `session_sealed` row was written.
 *
 * The gate also verifies the forwarding contract: if `pendingWrites` were
 * NOT forwarded, `inner.seal()` would close the write gate before the
 * pending write fires — the deferred `writer.write()` would then throw
 * `'trace is sealed'` and the `cancelled` row would be absent.
 */
describe('Scenario 2 (#5826) — DeferringTraceWriter.seal() forwards pendingWrites', () => {
  /**
   * Core invariant: a `pendingWrites` array passed to `DeferringTraceWriter.
   * seal()` is forwarded to `NdjsonTraceWriter.seal()` so the inner writer
   * keeps its write gate open while the pending child emit is in-flight.
   */
  it('forwards pendingWrites so a late child cancelled row lands before session_sealed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-pending-writes-fwd-'));
    try {
      const inner = new NdjsonTraceWriter({ traceDir: dir });
      const writer = new DeferringTraceWriter(inner);

      // Write a started row so the trace has at least one event before seal.
      await writer.write({
        kind: 'subagent_lifecycle',
        payload: { transition: 'started', subagentId: 'sa-fwd', parentId: 'parent', model: 'test' },
      });

      // A gate-controlled child sink: the cancelled write reaches the inner
      // writer only after `gate` resolves — i.e. after seal() is already in
      // flight. This reproduces the async-sink timing the forwarding fixes.
      let gateResolve!: () => void;
      const gate = new Promise<void>((res) => { gateResolve = res; });
      const gatedSink = {
        getTracePath: () => writer.getTracePath(),
        async write(event: TraceEventInput): Promise<void> {
          await gate;
          await writer.write(event);
        },
      };

      // Fire the cancelled emit through the gated sink — produces the promise
      // the drain would collect into pendingWrites.
      const pending = emitSubagentLifecycle(gatedSink, {
        transition: 'cancelled',
        subagentId: 'sa-fwd',
        source: 'explicit',
      });

      // Start the seal with pendingWrites forwarded — keep the write gate open
      // until `pending` settles. If forwarding is broken (pendingWrites
      // silently dropped), inner.seal() seals immediately and the late
      // writer.write() inside gatedSink throws 'trace is sealed'.
      const sealing = writer.seal(
        {
          status: 'cancelled',
          finalCostUsd: 0,
          finalTurnCount: 0,
          closedAt: new Date().toISOString(),
        },
        [pending],
      );

      // Open the gate: the pending write now reaches writer.write() which
      // delegates to inner.write(). With correct forwarding the write gate is
      // still open and the row lands before session_sealed.
      gateResolve();
      await sealing;

      const content = await readFile(join(dir, 'trace.jsonl'), 'utf8');
      const lines = content
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { kind: string; payload: Record<string, unknown> });

      // 1. The cancelled row must be present.
      const cancelledIdx = lines.findIndex(
        (l) =>
          l.kind === 'subagent_lifecycle' &&
          l.payload['transition'] === 'cancelled',
      );
      expect(
        cancelledIdx,
        'subagent_lifecycle.cancelled must be present — pendingWrites forwarding dropped it (#5826)',
      ).toBeGreaterThanOrEqual(0);

      // 2. The cancelled row must precede session_sealed.
      const sealedIdx = lines.findIndex((l) => l.kind === 'session_sealed');
      expect(sealedIdx).toBeGreaterThan(cancelledIdx);

      // 3. Exactly one session_sealed.
      expect(lines.filter((l) => l.kind === 'session_sealed')).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * Regression guard: `DeferringTraceWriter.seal()` with an EMPTY
   * `pendingWrites` array must still seal cleanly (no hang, no extra rows).
   * Ensures the forwarding path does not break the zero-pending-writes case.
   */
  it('seals cleanly when pendingWrites is an empty array', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-pending-writes-empty-'));
    try {
      const inner = new NdjsonTraceWriter({ traceDir: dir });
      const writer = new DeferringTraceWriter(inner);

      await writer.write({
        kind: 'subagent_lifecycle',
        payload: { transition: 'started', subagentId: 'sa-empty', parentId: 'parent', model: 'test' },
      });

      await writer.seal(
        {
          status: 'cancelled',
          finalCostUsd: 0,
          finalTurnCount: 0,
          closedAt: new Date().toISOString(),
        },
        [], // empty — must not hang or throw
      );

      const content = await readFile(join(dir, 'trace.jsonl'), 'utf8');
      const lines = content
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { kind: string });

      expect(lines[lines.length - 1]?.kind).toBe('session_sealed');
      expect(lines.filter((l) => l.kind === 'session_sealed')).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
