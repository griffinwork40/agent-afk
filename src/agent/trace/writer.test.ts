/**
 * Tests for TraceWriter implementations.
 *
 * Covers the invariants from `docs/philosophy/afk-contract.md`:
 *
 *   - append-only, ordered by monotonic seq
 *   - serialized concurrent writes
 *   - seal is terminal (post-seal writes reject)
 *   - witness memory full-fidelity preserved for compaction
 *   - sidecar integrity (sha256 + size + path)
 *   - sealed-clean state is distinguishable from sealed-crashed
 */

import { mkdtemp, readdir, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  InMemoryTraceWriter,
  NdjsonTraceWriter,
} from './writer.js';
import type { TraceEvent } from './types.js';

async function readTrace(path: string): Promise<TraceEvent[]> {
  const body = await readFile(path, 'utf8');
  return body
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as TraceEvent);
}

// ---------------------------------------------------------------------------
// NdjsonTraceWriter — file-backed
// ---------------------------------------------------------------------------

describe('NdjsonTraceWriter', () => {
  let traceDir: string;

  beforeEach(async () => {
    traceDir = await mkdtemp(join(tmpdir(), 'afk-trace-test-'));
  });

  afterEach(async () => {
    await rm(traceDir, { recursive: true, force: true });
  });

  it('writes events as one JSONL line each with monotonic seq', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });

    await writer.write({
      kind: 'tool_call',
      payload: {
        phase: 'started',
        toolUseId: 't1',
        name: 'bash',
        inputBytes: 42,
        argsFingerprint: 'a'.repeat(64),
      },
    });
    await writer.write({
      kind: 'tool_call',
      payload: {
        phase: 'completed',
        toolUseId: 't1',
        name: 'bash',
        resultBytes: 100,
        isError: false,
        truncated: false,
        durationMs: 12,
      },
    });
    await writer.close();

    const events = await readTrace(writer.getTracePath());
    expect(events).toHaveLength(2);
    expect(events[0]?.seq).toBe(0);
    expect(events[1]?.seq).toBe(1);
    expect(events[0]?.kind).toBe('tool_call');
    expect(events[1]?.kind).toBe('tool_call');
  });

  it('serializes concurrent writes — seq order matches arrival order', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    const N = 25;

    const promises: Promise<void>[] = [];
    for (let i = 0; i < N; i++) {
      promises.push(
        writer.write({
          kind: 'claim',
          payload: {
            source: `agent-${i}`,
            assertion: `claim ${i}`,
            evidence: [],
            confidence: 0.5,
          },
        }),
      );
    }
    await Promise.all(promises);
    await writer.close();

    const events = await readTrace(writer.getTracePath());
    expect(events).toHaveLength(N);
    // Seq must be strictly increasing and contiguous.
    for (let i = 0; i < N; i++) {
      expect(events[i]?.seq).toBe(i);
    }
  });

  it('seal() writes a session_sealed record and rejects subsequent writes', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    await writer.write({
      kind: 'hook_decision',
      payload: { hookEvent: 'PreToolUse', decision: 'block', reason: 'denied' },
    });
    await writer.seal({
      status: 'succeeded',
      finalCostUsd: 0.42,
      finalTurnCount: 3,
      closedAt: new Date().toISOString(),
    });

    const events = await readTrace(writer.getTracePath());
    expect(events).toHaveLength(2);
    expect(events[1]?.kind).toBe('session_sealed');

    await expect(
      writer.write({
        kind: 'claim',
        payload: {
          source: 'x',
          assertion: 'late',
          evidence: [],
          confidence: 0.5,
        },
      }),
    ).rejects.toThrow(/sealed/i);
  });

  it('seal() is idempotent — second call is a no-op', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    const sealPayload = {
      status: 'succeeded' as const,
      finalCostUsd: 0,
      finalTurnCount: 0,
      closedAt: new Date().toISOString(),
    };
    await writer.seal(sealPayload);
    await writer.seal(sealPayload);
    const events = await readTrace(writer.getTracePath());
    expect(events.filter((e) => e.kind === 'session_sealed')).toHaveLength(1);
  });

  it('close() without seal leaves the trace unsealed (sealed-crashed state)', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    await writer.write({
      kind: 'budget',
      payload: {
        kind: 'monetary',
        subKind: 'stop',
        runningCostUsd: 0.5,
        maxBudgetUsd: 1.0,
        lastTurnCostUsd: 0.1,
      },
    });
    await writer.close();
    const events = await readTrace(writer.getTracePath());
    expect(events).toHaveLength(1);
    expect(events.some((e) => e.kind === 'session_sealed')).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Process-exit seal backstop: a trace that emitted events but never sealed
  // (crash / early-EOF / process.exit bypassing close()) must not be orphaned.
  // ---------------------------------------------------------------------------

  it('sealOnProcessExit() seals an unsealed trace as failed + incomplete', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    await writer.write({
      kind: 'session_phase',
      payload: { phase: 'session_init_done', durationMs: 10 },
    });
    // Simulate the synchronous exit-handler path (no close()/seal() ran).
    writer.sealOnProcessExit();

    const events = await readTrace(writer.getTracePath());
    const seals = events.filter((e) => e.kind === 'session_sealed');
    expect(seals).toHaveLength(1);
    const seal = seals[0];
    if (seal?.kind !== 'session_sealed') throw new Error('unreachable');
    expect(seal.payload.status).toBe('failed');
    expect(seal.payload.incomplete).toBe(true);
    expect(seal.seq).toBe(1); // continues the monotonic seq after the phase event
  });

  it('#171: exit backstop defers to seal() once sealing is in progress (no duplicate record)', async () => {
    // Updated for the `sealing` guard (#3834): previously the backstop gated
    // only on `sealRecordPersisted`, which meant a process-exit signal arriving
    // during seal()'s async pending-writes wait (sealing=true, sealed=false,
    // sealRecordPersisted=false) produced a spurious failed/incomplete record.
    // The `sealing` guard closes that window: once seal() has started, the
    // backstop is a no-op and seal() completes normally.
    const writer = new NdjsonTraceWriter({ traceDir });
    await writer.write({
      kind: 'session_phase',
      payload: { phase: 'session_init_done', durationMs: 10 },
    });

    // Start seal() — this synchronously sets sealing=true before any await.
    const sealPromise = writer.seal({
      status: 'succeeded',
      finalCostUsd: 0.02,
      finalTurnCount: 2,
      closedAt: new Date().toISOString(),
    });

    // Fire the synchronous process-exit path while sealing=true.
    // With the sealing guard, this is now a no-op: seal() wins the race.
    writer.sealOnProcessExit();

    await sealPromise;

    const events = await readTrace(writer.getTracePath());
    const seals = events.filter((e) => e.kind === 'session_sealed');
    // Exactly one seal record — no spurious duplicate from the backstop.
    expect(seals).toHaveLength(1);
    const seal = seals[0];
    if (seal?.kind !== 'session_sealed') throw new Error('unreachable');
    // seal() won — the intended succeeded payload is preserved.
    expect(seal.payload.status).toBe('succeeded');
    expect(seal.payload.incomplete).toBeUndefined();
  });

  it('sealOnProcessExit() is a no-op after a normal seal() (no double seal)', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    await writer.write({
      kind: 'session_phase',
      payload: { phase: 'session_init_done', durationMs: 10 },
    });
    await writer.seal({
      status: 'succeeded',
      finalCostUsd: 0.01,
      finalTurnCount: 1,
      closedAt: new Date().toISOString(),
    });
    writer.sealOnProcessExit(); // must not append a second seal

    const events = await readTrace(writer.getTracePath());
    const seals = events.filter((e) => e.kind === 'session_sealed');
    expect(seals).toHaveLength(1);
    const seal = seals[0];
    if (seal?.kind !== 'session_sealed') throw new Error('unreachable');
    expect(seal.payload.status).toBe('succeeded');
    expect(seal.payload.incomplete).toBeUndefined();
  });

  it('sealOnProcessExit() is a no-op when nothing was written (no orphan file)', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    // Never opened the file — must neither throw nor create a trace.
    expect(() => writer.sealOnProcessExit()).not.toThrow();
    await expect(readFile(writer.getTracePath(), 'utf8')).rejects.toThrow();
  });

  it('sealOnProcessExit() is a no-op while seal() is in progress (sealing=true)', async () => {
    // Simulates the window where seal() has started its async work but has not
    // yet flipped sealRecordPersisted. Without the `sealing` guard, a concurrent
    // process-exit signal would write a duplicate session_sealed with status:
    // 'failed', producing a false crash marker in the trace.
    const writer = new NdjsonTraceWriter({ traceDir });
    await writer.write({
      kind: 'session_phase',
      payload: { phase: 'session_init_done', durationMs: 10 },
    });
    // Reach into the private state to replicate mid-seal conditions:
    // sealing=true means seal() is in progress; sealed=false / sealRecordPersisted=false
    // means it has not yet finished. This is the exact window the bug covered.
    (writer as unknown as Record<string, unknown>)['sealing'] = true;
    (writer as unknown as Record<string, unknown>)['sealed'] = false;
    (writer as unknown as Record<string, unknown>)['sealRecordPersisted'] = false;

    writer.sealOnProcessExit(); // must be a no-op — seal() is already in flight

    // File has only the one event written above; no second session_sealed appended.
    const events = await readTrace(writer.getTracePath());
    const seals = events.filter((e) => e.kind === 'session_sealed');
    expect(seals).toHaveLength(0);
  });

  it('process-exit backstop seals a real crashed subprocess (end-to-end wiring)', async () => {
    // Spawns a child via `node --import tsx/esm` rather than the tsx binary
    // shim. This avoids two Windows-specific pitfalls:
    //   1. pnpm/npm produce a .cmd shim on Windows that requires shell:true to
    //      execute, and PowerShell's handling of .cmd + spawnSync is fragile.
    //   2. shell:true opens an environment-variable injection surface.
    // Using process.execPath + the Node loader API keeps the invocation
    // identical on every platform: no shell, no shim, no extension lookup.
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath, pathToFileURL } = await import('node:url');
    const { writeFile: writeFileAsync } = await import('node:fs/promises');
    const here = dirname(fileURLToPath(import.meta.url));
    const writerSrc = join(here, 'writer.ts');

    // Contract: the import specifier for writer.ts in the generated child
    // script must be a file:// URL, not a bare Windows path.  On Windows,
    // join() produces backslash-separated paths (e.g. C:\...\writer.ts) which
    // are NOT valid ESM import specifiers — Node's ESM resolver only accepts
    // file:// URLs, relative paths (./...), or package names.  A raw Windows
    // path passed to import() triggers ERR_UNSUPPORTED_ESM_URL_SCHEME and the
    // child process exits without writing any trace events.  pathToFileURL()
    // converts the path to a proper file:// URL on every platform.  See #703 L8a.
    const writerUrl = pathToFileURL(writerSrc).href;

    // Child: open a writer, write one event (flushed), then throw uncaught.
    // The throw must escape with no handler so Node fires 'exit' and the
    // module-level backstop seals the trace synchronously.
    const childPath = join(traceDir, 'crash-child.mts');
    await writeFileAsync(
      childPath,
      [
        `import { NdjsonTraceWriter } from ${JSON.stringify(writerUrl)};`,
        `const w = new NdjsonTraceWriter({ traceDir: process.env.CHILD_TRACE_DIR });`,
        `await w.write({ kind: 'session_phase', payload: { phase: 'session_init_done', durationMs: 7 } });`,
        `setTimeout(() => { throw new Error('simulated uncaught crash'); }, 5);`,
      ].join('\n'),
      'utf8',
    );

    const childTraceDir = join(traceDir, 'child-trace');
    const res = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', childPath],
      {
        env: { ...process.env, CHILD_TRACE_DIR: childTraceDir },
        encoding: 'utf8',
        timeout: 30_000,
        // No shell: node is a real executable on every platform. shell:true
        // is never needed here and would widen the env-injection surface.
        shell: false,
      },
    );
    expect(res.status).toBe(1); // crashed (uncaught exception)

    const events = await readTrace(join(childTraceDir, 'trace.jsonl'));
    // Phase event landed, then the backstop appended the terminal seal.
    expect(events.some((e) => e.kind === 'session_phase')).toBe(true);
    const seal = events.find((e) => e.kind === 'session_sealed');
    expect(seal).toBeDefined();
    if (seal?.kind !== 'session_sealed') throw new Error('expected session_sealed');
    expect(seal.payload.status).toBe('failed');
    expect(seal.payload.incomplete).toBe(true);
  }, 35_000);

  it('compaction event writes a sidecar with sha256 + size and embeds the reference', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    const preCompactionMessages = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'second' },
    ];

    await writer.write({
      kind: 'compaction',
      payload: {
        trigger: 'manual',
        preCompactionMessages,
        summary: 'summary text',
        summarizerInputCharsDropped: 901,
        keptTailCount: 1,
        keepLastNConfig: 3,
        messagesBefore: 4,
        messagesAfter: 2,
      },
    });
    await writer.close();

    const events = await readTrace(writer.getTracePath());
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.kind).toBe('compaction');
    if (event?.kind !== 'compaction') throw new Error('unreachable');
    expect(event.payload.summarizerInputCharsDropped).toBe(901);
    const ref = event.payload.preCompactionMessagesRef;
    expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ref.sizeBytes).toBeGreaterThan(0);

    // Sidecar must exist and round-trip the original messages.
    const sidecarBody = await readFile(ref.path, 'utf8');
    expect(JSON.parse(sidecarBody)).toEqual(preCompactionMessages);
    expect(Buffer.byteLength(sidecarBody, 'utf8')).toBe(ref.sizeBytes);
  });

  it('compaction sidecar filename embeds seq and is sortable', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    for (let i = 0; i < 3; i++) {
      await writer.write({
        kind: 'compaction',
        payload: {
          trigger: 'manual',
          preCompactionMessages: [{ i }],
          summary: `summary-${i}`,
          keptTailCount: 0,
          keepLastNConfig: 3,
          messagesBefore: 1,
          messagesAfter: 0,
        },
      });
    }
    await writer.close();

    const entries = await readdir(traceDir);
    const sidecars = entries.filter((n) => n.endsWith('-pre-compaction.json'));
    expect(sidecars).toHaveLength(3);
    // Sorted lexicographically should match emission order (seq prefix).
    const sorted = [...sidecars].sort();
    expect(sorted[0]?.startsWith('000000-')).toBe(true);
    expect(sorted[1]?.startsWith('000001-')).toBe(true);
    expect(sorted[2]?.startsWith('000002-')).toBe(true);
  });

  it('rejects malformed events at the write boundary', async () => {
    const writer = new NdjsonTraceWriter({ traceDir });
    await expect(
      // @ts-expect-error — intentionally malformed: missing payload fields
      writer.write({ kind: 'tool_call', payload: { phase: 'started' } }),
    ).rejects.toThrow();
    await writer.close();
  });

  it('lazy directory creation — never writes until first event', async () => {
    const subdir = join(traceDir, 'nested', 'session-id');
    const writer = new NdjsonTraceWriter({ traceDir: subdir });
    // No write yet — subdir should not exist.
    await expect(readdir(subdir)).rejects.toThrow();
    await writer.write({
      kind: 'claim',
      payload: {
        source: 'x',
        assertion: 'y',
        evidence: [],
        confidence: 1,
      },
    });
    await writer.close();
    const entries = await readdir(subdir);
    expect(entries).toContain('trace.jsonl');
  });
});

// ---------------------------------------------------------------------------
// InMemoryTraceWriter — test sink
// ---------------------------------------------------------------------------

describe('InMemoryTraceWriter', () => {
  it('accumulates events with monotonic seq', async () => {
    const writer = new InMemoryTraceWriter();
    await writer.write({
      kind: 'abort',
      payload: { origin: 'user_signal', cascadedTo: ['a', 'b'] },
    });
    await writer.write({
      kind: 'closure',
      payload: {
        reason: 'abort',
        finalTurnCount: 2,
        finalCostUsd: 0.1,
        finalTokens: {},
      },
    });
    expect(writer.events).toHaveLength(2);
    expect(writer.events[0]?.seq).toBe(0);
    expect(writer.events[1]?.seq).toBe(1);
  });

  it('rejects post-seal writes', async () => {
    const writer = new InMemoryTraceWriter();
    await writer.seal({
      status: 'succeeded',
      finalCostUsd: 0,
      finalTurnCount: 0,
      closedAt: new Date().toISOString(),
    });
    await expect(
      writer.write({
        kind: 'claim',
        payload: {
          source: 'x',
          assertion: 'y',
          evidence: [],
          confidence: 1,
        },
      }),
    ).rejects.toThrow(/sealed/i);
  });

  it('preserves inline compaction payload via side-channel for tests', async () => {
    const writer = new InMemoryTraceWriter();
    const messages = [{ role: 'user', content: 'hello' }];
    await writer.write({
      kind: 'compaction',
      payload: {
        trigger: 'manual',
        preCompactionMessages: messages,
        summary: 's',
        keptTailCount: 0,
        keepLastNConfig: 3,
        messagesBefore: 1,
        messagesAfter: 0,
      },
    });
    const event = writer.events[0];
    expect(event?.kind).toBe('compaction');
    if (event?.kind !== 'compaction') throw new Error('unreachable');
    const inline = writer.getInlineCompactionPayload(event.seq);
    expect(inline?.preCompactionMessages).toEqual(messages);
    // Persisted form has the reference, not the inline messages.
    expect(event.payload.preCompactionMessagesRef.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('seal appends a session_sealed event and is idempotent', async () => {
    const writer = new InMemoryTraceWriter();
    const sealPayload = {
      status: 'cancelled' as const,
      finalCostUsd: 0.05,
      finalTurnCount: 1,
      closedAt: new Date().toISOString(),
    };
    await writer.seal(sealPayload);
    await writer.seal(sealPayload);
    const sealEvents = writer.events.filter((e) => e.kind === 'session_sealed');
    expect(sealEvents).toHaveLength(1);
  });
});
