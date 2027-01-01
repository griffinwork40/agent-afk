import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { runDAG, validateDAG, type DAGNode } from './dag.js';
import { saveCheckpoint, computeDAGHash } from './dag-checkpoint.js';
import { TimeoutError } from '../utils/errors.js';
import { DEFAULT_MAX_CONCURRENT_SUBAGENT_CALLS } from './concurrency-pool.js';

function node(id: string, fn?: (inputs: Record<string, unknown>) => unknown): DAGNode {
  return {
    id,
    run: vi.fn(async (inputs: Record<string, unknown>, _signal: AbortSignal) => {
      return fn ? fn(inputs) : id;
    }),
  };
}

function delayNode(id: string, ms: number, fn?: () => unknown): DAGNode {
  return {
    id,
    run: vi.fn(async (_inputs: Record<string, unknown>, signal: AbortSignal) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
      return fn ? fn() : id;
    }),
  };
}

function failNode(id: string, error?: Error): DAGNode {
  return {
    id,
    run: vi.fn(async () => {
      throw error ?? new Error(`${id} failed`);
    }),
  };
}

describe('validateDAG', () => {
  it('accepts empty graph', () => {
    expect(() => validateDAG({ nodes: [], edges: [] })).not.toThrow();
  });

  it('accepts single node', () => {
    expect(() => validateDAG({ nodes: [node('A')], edges: [] })).not.toThrow();
  });

  it('accepts linear chain', () => {
    expect(() =>
      validateDAG({
        nodes: [node('A'), node('B'), node('C')],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'B', to: 'C' },
        ],
      }),
    ).not.toThrow();
  });

  it('throws on duplicate node IDs', () => {
    expect(() =>
      validateDAG({ nodes: [node('A'), node('A')], edges: [] }),
    ).toThrow(/Duplicate node ID/);
  });

  it('throws on edge referencing non-existent node (from)', () => {
    expect(() =>
      validateDAG({ nodes: [node('A')], edges: [{ from: 'X', to: 'A' }] }),
    ).toThrow(/non-existent node.*X/);
  });

  it('throws on edge referencing non-existent node (to)', () => {
    expect(() =>
      validateDAG({ nodes: [node('A')], edges: [{ from: 'A', to: 'X' }] }),
    ).toThrow(/non-existent node.*X/);
  });

  it('throws on duplicate edges', () => {
    expect(() =>
      validateDAG({
        nodes: [node('A'), node('B')],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'A', to: 'B' },
        ],
      }),
    ).toThrow(/Duplicate edge/);
  });

  it('throws on self-loop', () => {
    expect(() =>
      validateDAG({ nodes: [node('A')], edges: [{ from: 'A', to: 'A' }] }),
    ).toThrow(/Cycle detected/);
  });

  it('throws on cycle A → B → A', () => {
    expect(() =>
      validateDAG({
        nodes: [node('A'), node('B')],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'B', to: 'A' },
        ],
      }),
    ).toThrow(/Cycle detected/);
  });

  it('throws on longer cycle A → B → C → A', () => {
    expect(() =>
      validateDAG({
        nodes: [node('A'), node('B'), node('C')],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'B', to: 'C' },
          { from: 'C', to: 'A' },
        ],
      }),
    ).toThrow(/Cycle detected/);
  });
});

describe('runDAG', () => {
  it('returns empty result for empty graph', async () => {
    const result = await runDAG({ nodes: [], edges: [] }, new AbortController().signal);
    expect(result).toEqual({ outputs: {}, failed: [], skipped: [], partial: [] });
  });

  it('executes single root node', async () => {
    const a = node('A', () => 42);
    const result = await runDAG({ nodes: [a], edges: [] }, new AbortController().signal);
    expect(result.outputs).toEqual({ A: 42 });
    expect(result.failed).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(a.run).toHaveBeenCalledOnce();
  });

  it('executes isolated node (no edges)', async () => {
    const a = node('A', () => 'alone');
    const result = await runDAG({ nodes: [a], edges: [] }, new AbortController().signal);
    expect(result.outputs['A']).toBe('alone');
  });

  it('executes linear chain A → B → C with input forwarding', async () => {
    const a = node('A', () => 10);
    const b = node('B', (inputs) => (inputs['A'] as number) + 5);
    const c = node('C', (inputs) => (inputs['B'] as number) * 2);

    const result = await runDAG(
      { nodes: [a, b, c], edges: [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }] },
      new AbortController().signal,
    );

    expect(result.outputs).toEqual({ A: 10, B: 15, C: 30 });
    expect(result.failed).toEqual([]);
  });

  it('executes diamond: A → B, A → C, B → D, C → D', async () => {
    const a = node('A', () => 1);
    const b = node('B', (inputs) => (inputs['A'] as number) + 10);
    const c = node('C', (inputs) => (inputs['A'] as number) + 100);
    const d = node('D', (inputs) => (inputs['B'] as number) + (inputs['C'] as number));

    const result = await runDAG(
      {
        nodes: [a, b, c, d],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'A', to: 'C' },
          { from: 'B', to: 'D' },
          { from: 'C', to: 'D' },
        ],
      },
      new AbortController().signal,
    );

    expect(result.outputs).toEqual({ A: 1, B: 11, C: 101, D: 112 });
  });

  it('D receives inputs keyed by upstream node IDs', async () => {
    const d = node('D', (inputs) => inputs);
    const result = await runDAG(
      {
        nodes: [node('B', () => 'from-B'), node('C', () => 'from-C'), d],
        edges: [
          { from: 'B', to: 'D' },
          { from: 'C', to: 'D' },
        ],
      },
      new AbortController().signal,
    );
    expect(result.outputs['D']).toEqual({ B: 'from-B', C: 'from-C' });
  });

  it('wide fan-out: A → B₁, B₂, B₃ run in same layer', async () => {
    const order: string[] = [];
    const a = node('A', () => { order.push('A'); return 1; });
    const b1 = delayNode('B1', 10, () => { order.push('B1'); return 'b1'; });
    const b2 = delayNode('B2', 10, () => { order.push('B2'); return 'b2'; });
    const b3 = delayNode('B3', 10, () => { order.push('B3'); return 'b3'; });

    const result = await runDAG(
      {
        nodes: [a, b1, b2, b3],
        edges: [
          { from: 'A', to: 'B1' },
          { from: 'A', to: 'B2' },
          { from: 'A', to: 'B3' },
        ],
      },
      new AbortController().signal,
    );

    expect(order[0]).toBe('A');
    expect(result.outputs).toMatchObject({ A: 1, B1: 'b1', B2: 'b2', B3: 'b3' });
  });

  it('fan-in: B₁, B₂ → C waits for all', async () => {
    const c = node('C', (inputs) => Object.keys(inputs).sort().join(','));
    const result = await runDAG(
      {
        nodes: [node('B1', () => 1), node('B2', () => 2), c],
        edges: [
          { from: 'B1', to: 'C' },
          { from: 'B2', to: 'C' },
        ],
      },
      new AbortController().signal,
    );
    expect(result.outputs['C']).toBe('B1,B2');
  });
});

describe('runDAG — fail-fast', () => {
  it('error in B aborts sibling C and skips downstream D', async () => {
    const cRun = vi.fn();
    const result = await runDAG(
      {
        nodes: [
          node('A', () => 1),
          failNode('B'),
          delayNode('C', 500, cRun),
          node('D'),
        ],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'A', to: 'C' },
          { from: 'B', to: 'D' },
          { from: 'C', to: 'D' },
        ],
      },
      new AbortController().signal,
      { failFast: true },
    );

    expect(result.failed.map((entry) => entry.id)).toEqual(['B', 'C']);
    expect(cRun).not.toHaveBeenCalled();
    expect(result.skipped).toContain('D');
    expect(result.outputs['A']).toBe(1);
    expect(result.outputs['D']).toBeUndefined();
  });

  it('failFast=false: B fails, C completes, D skipped', async () => {
    const result = await runDAG(
      {
        nodes: [
          node('A', () => 1),
          failNode('B'),
          node('C', () => 'c-ok'),
          node('D', (inputs) => inputs),
        ],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'A', to: 'C' },
          { from: 'B', to: 'D' },
          { from: 'C', to: 'D' },
        ],
      },
      new AbortController().signal,
      { failFast: false },
    );

    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe('B');
    expect(result.outputs['C']).toBe('c-ok');
    expect(result.skipped).toContain('D');
    expect(result.outputs['D']).toBeUndefined();
  });

  it('multiple nodes fail in same layer: all reported in failed[]', async () => {
    const result = await runDAG(
      {
        nodes: [
          node('A', () => 1),
          failNode('B'),
          failNode('C'),
          node('D', () => 'ok'),
        ],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'A', to: 'C' },
          { from: 'A', to: 'D' },
        ],
      },
      new AbortController().signal,
      { failFast: false },
    );

    expect(result.failed).toHaveLength(2);
    const failedIds = result.failed.map((f) => f.id);
    expect(failedIds).toContain('B');
    expect(failedIds).toContain('C');
    expect(result.outputs['D']).toBe('ok');
    expect(result.outputs['A']).toBe(1);
  });

  it('failFast=false: independent branches continue', async () => {
    // A → B (fails), C → D (independent)
    const result = await runDAG(
      {
        nodes: [
          node('A', () => 1),
          failNode('B'),
          node('C', () => 2),
          node('D', (inputs) => inputs['C']),
        ],
        edges: [
          { from: 'A', to: 'B' },
          { from: 'C', to: 'D' },
        ],
      },
      new AbortController().signal,
      { failFast: false },
    );

    expect(result.failed).toHaveLength(1);
    expect(result.outputs['D']).toBe(2);
    expect(result.skipped).toEqual([]);
  });
});

describe('runDAG — abort signal', () => {
  it('already-aborted signal returns immediately', async () => {
    const a = node('A');
    const result = await runDAG(
      { nodes: [a], edges: [] },
      AbortSignal.abort('pre-aborted'),
    );
    expect(a.run).not.toHaveBeenCalled();
    expect(result.outputs).toEqual({});
  });

  it('parent abort mid-layer cancels in-flight nodes', async () => {
    const controller = new AbortController();
    const started: string[] = [];

    const a: DAGNode = {
      id: 'A',
      run: async (_inputs, signal) => {
        started.push('A');
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 500);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
        return 'a';
      },
    };

    const resultPromise = runDAG({ nodes: [a], edges: [] }, controller.signal);
    await new Promise((r) => setTimeout(r, 20));
    controller.abort('test-abort');
    const result = await resultPromise;

    expect(started).toContain('A');
    expect(result.failed.length + result.skipped.length).toBeGreaterThan(0);
  });
});

describe('runDAG — stress', () => {
  it('wide layer: 50 parallel nodes complete correctly', async () => {
    const root = node('A', () => 'root');
    const fanOut = Array.from({ length: 50 }, (_, i) =>
      node(`B${i}`, () => i),
    );
    const edges = fanOut.map((n) => ({ from: 'A', to: n.id }));

    const result = await runDAG(
      { nodes: [root, ...fanOut], edges },
      new AbortController().signal,
    );

    expect(Object.keys(result.outputs)).toHaveLength(51);
    expect(result.outputs['A']).toBe('root');
    for (let i = 0; i < 50; i++) {
      expect(result.outputs[`B${i}`]).toBe(i);
    }
    expect(result.failed).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it('deep chain: 100-node sequential pipeline', async () => {
    const nodes = Array.from({ length: 100 }, (_, i) =>
      node(`N${i}`, (inputs) => {
        if (i === 0) return 0;
        return (inputs[`N${i - 1}`] as number) + 1;
      }),
    );
    const edges = nodes.slice(1).map((n, i) => ({ from: `N${i}`, to: n.id }));

    const result = await runDAG(
      { nodes, edges },
      new AbortController().signal,
    );

    expect(result.outputs['N99']).toBe(99);
    expect(Object.keys(result.outputs)).toHaveLength(100);
    expect(result.failed).toEqual([]);
    expect(result.skipped).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// runDAG — nodeTimeoutMs (per-node max-runtime policy).
//
// The DAG layer enforces wall-clock max runtime per node. The node's own
// AbortController is the abort source — siblings stay independent. Honest
// because the DAG cannot see intra-node progress; idle-detection would
// require new instrumentation (not added here on purpose).
// ---------------------------------------------------------------------------
describe('runDAG — nodeTimeoutMs', () => {
  it('aborts a slow node without affecting sibling progress', async () => {
    const slow = delayNode('slow', 5_000);
    let fastFinished = false;
    const fast: DAGNode = {
      id: 'fast',
      run: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        fastFinished = true;
        return 'fast-output';
      }),
    };

    const result = await runDAG(
      { nodes: [slow, fast], edges: [] },
      new AbortController().signal,
      { nodeTimeoutMs: 100, failFast: false },
    );

    expect(fastFinished).toBe(true);
    expect(result.outputs['fast']).toBe('fast-output');
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe('slow');
    expect(result.skipped).toEqual([]);
  });

  it('aborts with a TimeoutError reason on the node signal', async () => {
    let capturedReason: unknown;
    const slow: DAGNode = {
      id: 'slow',
      run: vi.fn(async (_inputs, signal) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => {
            capturedReason = signal.reason;
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }),
    };

    const result = await runDAG(
      { nodes: [slow], edges: [] },
      new AbortController().signal,
      { nodeTimeoutMs: 50 },
    );

    expect(result.failed).toHaveLength(1);
    expect(capturedReason).toBeInstanceOf(TimeoutError);
    const reason = capturedReason as TimeoutError;
    expect(reason.name).toBe('TimeoutError');
    expect(reason.timeoutMs).toBe(50);
    expect(reason.message).toContain('"slow"');
    expect(reason.message).toContain('50ms');
  });

  it('does not fire when a node completes before the deadline', async () => {
    const quick = delayNode('quick', 20);

    const result = await runDAG(
      { nodes: [quick], edges: [] },
      new AbortController().signal,
      { nodeTimeoutMs: 1_000 },
    );

    expect(result.outputs['quick']).toBe('quick');
    expect(result.failed).toEqual([]);
  });

  it('disabled (undefined) preserves prior behavior — no abort', async () => {
    const medium = delayNode('medium', 30);

    const result = await runDAG(
      { nodes: [medium], edges: [] },
      new AbortController().signal,
      // No nodeTimeoutMs — opt-in.
    );

    expect(result.outputs['medium']).toBe('medium');
    expect(result.failed).toEqual([]);
  });

  it('treats nodeTimeoutMs <= 0 as disabled (defensive)', async () => {
    const medium = delayNode('medium', 30);

    const result = await runDAG(
      { nodes: [medium], edges: [] },
      new AbortController().signal,
      { nodeTimeoutMs: 0 },
    );

    expect(result.outputs['medium']).toBe('medium');
    expect(result.failed).toEqual([]);
  });

  it('with failFast=true, timed-out node skips its downstream subtree', async () => {
    const slow = delayNode('slow', 5_000);
    const downstream = node('downstream');

    const result = await runDAG(
      { nodes: [slow, downstream], edges: [{ from: 'slow', to: 'downstream' }] },
      new AbortController().signal,
      { nodeTimeoutMs: 50, failFast: true },
    );

    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe('slow');
    expect(result.skipped).toContain('downstream');
    expect(result.outputs['downstream']).toBeUndefined();
  });

  it('with failFast=false, timed-out node still skips its own downstream subtree', async () => {
    // Downstream of a *failed* node is always skipped (it has no input).
    // failFast only controls whether sibling subtrees are cancelled.
    const slow = delayNode('slow', 5_000);
    const downstreamOfSlow = node('downstreamOfSlow');
    const independentSibling: DAGNode = {
      id: 'independent',
      run: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 40));
        return 'independent-output';
      }),
    };

    const result = await runDAG(
      {
        nodes: [slow, downstreamOfSlow, independentSibling],
        edges: [{ from: 'slow', to: 'downstreamOfSlow' }],
      },
      new AbortController().signal,
      { nodeTimeoutMs: 100, failFast: false },
    );

    expect(result.failed.map((f) => f.id)).toEqual(['slow']);
    expect(result.skipped).toContain('downstreamOfSlow');
    expect(result.outputs['independent']).toBe('independent-output');
  });

  it('clears its timer on completion — no stale abort observable after node returns', async () => {
    // If clearTimeout were missing, the timer would fire after the node had
    // already resolved. We can't directly observe the timer firing, but we
    // CAN observe that a subsequent node in the same DAG run completes
    // without its controller being aborted by a leaked timer.
    const fast = delayNode('fast', 10);
    const followUp = delayNode('followUp', 30);

    const result = await runDAG(
      { nodes: [fast, followUp], edges: [{ from: 'fast', to: 'followUp' }] },
      new AbortController().signal,
      { nodeTimeoutMs: 100 },
    );

    expect(result.outputs['fast']).toBe('fast');
    expect(result.outputs['followUp']).toBe('followUp');
    expect(result.failed).toEqual([]);
  });

  it('parent abort still cascades — independent of nodeTimeoutMs', async () => {
    const slow = delayNode('slow', 5_000);
    const outerController = new AbortController();

    const promise = runDAG(
      { nodes: [slow], edges: [] },
      outerController.signal,
      { nodeTimeoutMs: 10_000, failFast: true },
    );

    // Abort the parent before the node timeout would fire.
    setTimeout(() => outerController.abort('user-cancel'), 30);
    const result = await promise;

    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe('slow');
  });
});

// ---------------------------------------------------------------------------
// runDAG — maxConcurrency (bounded per-layer subagent fan-out).
// ---------------------------------------------------------------------------

describe('runDAG — maxConcurrency', () => {
  function trackedNode(id: string, ms: number, t: { live: number; peak: number }): DAGNode {
    return {
      id,
      run: vi.fn(async () => {
        t.live++;
        t.peak = Math.max(t.peak, t.live);
        await new Promise((r) => setTimeout(r, ms));
        t.live--;
        return id;
      }),
    };
  }

  it('runs at most maxConcurrency nodes per layer simultaneously', async () => {
    const t = { live: 0, peak: 0 };
    const nodes = ['a', 'b', 'c', 'd', 'e'].map((id) => trackedNode(id, 30, t));

    const result = await runDAG({ nodes, edges: [] }, new AbortController().signal, {
      maxConcurrency: 2,
    });

    // All five ran to completion (none throttled out) and concurrency never
    // exceeded the cap.
    expect(Object.keys(result.outputs).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(result.failed).toEqual([]);
    expect(t.peak).toBe(2);
  });

  it('zero-config default: no maxConcurrency and no env override does not throttle a typical layer', async () => {
    // Stubs NO env var — this is the true observed default-concurrency path
    // (DEFAULT_MAX_CONCURRENT_SUBAGENT_CALLS, currently 8), which is exactly
    // what silently regressed to 4 without CI catching it once the only
    // zero-config test was replaced by an env-stubbed one.
    const t = { live: 0, peak: 0 };
    const nodes = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => trackedNode(id, 20, t));

    // No maxConcurrency, no env override → defaults to
    // DEFAULT_MAX_CONCURRENT_SUBAGENT_CALLS, which sits at/above this 8-node
    // layer, so all eight run at once (peak === DEFAULT_MAX_CONCURRENT_SUBAGENT_CALLS).
    const result = await runDAG({ nodes, edges: [] }, new AbortController().signal);

    expect(result.failed).toEqual([]);
    expect(t.peak).toBe(DEFAULT_MAX_CONCURRENT_SUBAGENT_CALLS);
    expect(DEFAULT_MAX_CONCURRENT_SUBAGENT_CALLS).toBe(8);
  });

  it('uses the operator env ceiling when maxConcurrency is omitted', async () => {
    vi.stubEnv('AFK_MAX_CONCURRENT_SUBAGENT_CALLS', '2');
    try {
      const t = { live: 0, peak: 0 };
      const nodes = ['a', 'b', 'c', 'd'].map((id) => trackedNode(id, 20, t));
      const result = await runDAG({ nodes, edges: [] }, new AbortController().signal);

      expect(result.failed).toEqual([]);
      expect(t.peak).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not charge queue-wait against nodeTimeoutMs (timeout fairness)', async () => {
    // maxConcurrency=1 forces A then B to run strictly sequentially. Each node
    // runs 60ms; the per-node timeout is 100ms. B is dequeued only after A
    // (~60ms) finishes. Because the timeout is armed INSIDE the pool worker (on
    // dequeue), B's 100ms clock starts when B starts, so B completes (~120ms)
    // inside its own budget and does NOT time out. If the timer were armed at
    // enqueue (t=0) it would fire at 100ms while B was only ~40ms into its run,
    // spuriously failing it.
    const a = delayNode('a', 60);
    const b = delayNode('b', 60);

    const result = await runDAG({ nodes: [a, b], edges: [] }, new AbortController().signal, {
      maxConcurrency: 1,
      nodeTimeoutMs: 100,
    });

    expect(result.failed).toEqual([]);
    expect(result.outputs['a']).toBe('a');
    expect(result.outputs['b']).toBe('b');
  });
});



// ---------------------------------------------------------------------------
// runDAG — checkpoint resume (output type preservation + failed/skipped restore)
// ---------------------------------------------------------------------------

describe('runDAG — checkpoint resume', () => {
  let stateDir: string;
  let savedStateDir: string | undefined;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), `afk-dag-resume-test-${randomBytes(4).toString('hex')}-`));
    savedStateDir = process.env['AFK_STATE_DIR'];
    process.env['AFK_STATE_DIR'] = stateDir;
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env['AFK_STATE_DIR'];
    else process.env['AFK_STATE_DIR'] = savedStateDir;
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('restores object outputs correctly (does not return them as raw JSON strings)', async () => {
    // A node that outputs a plain object.
    const aOut = { answer: 42, nested: { x: true } };
    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => aOut) };
    const bNode: DAGNode = { id: 'b', run: vi.fn(async () => 'string-output') };

    const graph = { nodes: [aNode, bNode], edges: [{ from: 'a', to: 'b' }] };
    const dagId = `resume-obj-test-${randomBytes(4).toString('hex')}`;

    // First run: a completes, b completes, checkpoint saved then cleared.
    const result1 = await runDAG(graph, new AbortController().signal, { dagId });
    expect(result1.failed).toHaveLength(0);

    // Manually save a checkpoint simulating a mid-run crash after a completed.
    const hash = computeDAGHash(graph);
    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: ['a'],
      nodeOutputs: { a: JSON.stringify(aOut) }, // as serializeOutput stores it
      failedNodes: [],
      skippedNodes: [],
      timestamp: Date.now(),
    });

    // Second run resumes: a should be skipped; b runs with deserialized input.
    const bInputs: Record<string, unknown>[] = [];
    const resumeB: DAGNode = {
      id: 'b',
      run: vi.fn(async (inputs) => { bInputs.push(inputs); return 'b-out'; }),
    };
    const resumeGraph = { nodes: [aNode, resumeB], edges: [{ from: 'a', to: 'b' }] };
    const result2 = await runDAG(resumeGraph, new AbortController().signal, { dagId });

    expect(result2.failed).toHaveLength(0);
    // a must not have run again (checkpoint skipped it).
    expect(aNode.run).toHaveBeenCalledTimes(1); // only the first run
    // b ran once during resume and received the deserialized object — not a string.
    expect(bInputs).toHaveLength(1);
    expect(bInputs[0]!['a']).toEqual(aOut); // deep-equal object, not the JSON string
  });

  it('restores string outputs as strings (not double-parsed)', async () => {
    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => 'hello') };
    const bNode: DAGNode = { id: 'b', run: vi.fn(async () => 'world') };
    const graph = { nodes: [aNode, bNode], edges: [{ from: 'a', to: 'b' }] };
    const dagId = `resume-str-test-${randomBytes(4).toString('hex')}`;

    const hash = computeDAGHash(graph);
    // serializeOutput('hello') = 'hello' (not quoted JSON)
    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: ['a'],
      nodeOutputs: { a: 'hello' },
      failedNodes: [],
      skippedNodes: [],
      timestamp: Date.now(),
    });

    const bInputs: Record<string, unknown>[] = [];
    const resumeB: DAGNode = {
      id: 'b',
      run: vi.fn(async (inputs) => { bInputs.push(inputs); return 'world'; }),
    };
    const resumeGraph = { nodes: [aNode, resumeB], edges: [{ from: 'a', to: 'b' }] };
    await runDAG(resumeGraph, new AbortController().signal, { dagId });

    expect(bInputs[0]!['a']).toBe('hello'); // plain string, not further parsed
  });

  it('restores failed nodes on resume (failFast:false) — they are not re-run', async () => {
    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => { throw new Error('a failed'); }) };
    const bNode: DAGNode = { id: 'b', run: vi.fn(async () => 'b-out') };
    const cNode: DAGNode = { id: 'c', run: vi.fn(async (inputs) => inputs) };
    // a→c, b→c so c runs only when both a and b are done
    const graph = { nodes: [aNode, bNode, cNode], edges: [{ from: 'a', to: 'c' }, { from: 'b', to: 'c' }] };
    const dagId = `resume-fail-test-${randomBytes(4).toString('hex')}`;

    const hash = computeDAGHash(graph);
    // Simulate checkpoint after a failed, b succeeded, c was skipped
    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: ['b'],
      nodeOutputs: { b: 'b-out' },
      failedNodes: ['a'],
      skippedNodes: ['c'],
      timestamp: Date.now(),
    });

    const resumeA: DAGNode = { id: 'a', run: vi.fn(async () => 'a-new') };
    const resumeB: DAGNode = { id: 'b', run: vi.fn(async () => 'b-new') };
    const resumeC: DAGNode = { id: 'c', run: vi.fn(async (inputs) => inputs) };
    const resumeGraph = {
      nodes: [resumeA, resumeB, resumeC],
      edges: [{ from: 'a', to: 'c' }, { from: 'b', to: 'c' }],
    };

    const result = await runDAG(resumeGraph, new AbortController().signal, { dagId, failFast: false });

    // a and b were in checkpoint — neither should have run during resume.
    expect(resumeA.run).not.toHaveBeenCalled();
    expect(resumeB.run).not.toHaveBeenCalled();
    // c was skipped in checkpoint; with a still failed and c's upstream not all
    // completed-successfully it should remain skipped or not re-run.
    // The key invariant: failed array must include a (restored from checkpoint).
    expect(result.failed.map((f) => f.id)).toContain('a');
  });

  it('restores original error message from nodeErrors on resume', async () => {
    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => { throw new Error('original error msg'); }) };
    const bNode: DAGNode = { id: 'b', run: vi.fn(async () => 'b-out') };
    const graph = { nodes: [aNode, bNode], edges: [] };
    const dagId = `resume-err-test-${randomBytes(4).toString('hex')}`;

    const hash = computeDAGHash(graph);
    // Simulate checkpoint with nodeErrors populated (as saveCheckpoint now writes).
    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: ['b'],
      nodeOutputs: { b: 'b-out' },
      failedNodes: ['a'],
      nodeErrors: { a: 'original error msg' },
      skippedNodes: [],
      timestamp: Date.now(),
    });

    const resumeGraph = {
      nodes: [
        { id: 'a', run: vi.fn(async () => 'a-new') },
        { id: 'b', run: vi.fn(async () => 'b-new') },
      ],
      edges: [],
    };
    const result = await runDAG(resumeGraph, new AbortController().signal, { dagId, failFast: false });

    const aFailed = result.failed.find((f) => f.id === 'a');
    expect(aFailed).toBeDefined();
    // Must restore the original message, not the generic fallback.
    expect(aFailed!.error.message).toBe('original error msg');
  });

  it('re-runs a node whose checkpointed output was truncated (20 KB output)', async () => {
    // A node that produces a 20 KB string — well above the 10 KB checkpoint limit.
    const bigOutput = 'x'.repeat(20_000);
    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => bigOutput) };

    const bInputs: Record<string, unknown>[] = [];
    const bNode: DAGNode = {
      id: 'b',
      run: vi.fn(async (inputs) => { bInputs.push(inputs); return 'b-out'; }),
    };

    const graph = { nodes: [aNode, bNode], edges: [{ from: 'a', to: 'b' }] };
    const dagId = `resume-trunc-test-${randomBytes(4).toString('hex')}`;
    const hash = computeDAGHash(graph);

    // Simulate a checkpoint written after 'a' completed but with truncated output.
    // truncatedNodes marks 'a' so the resume path re-runs it.
    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: ['a'],
      nodeOutputs: { a: 'x'.repeat(10_240) }, // truncated copy
      truncatedNodes: ['a'],
      failedNodes: [],
      skippedNodes: [],
      timestamp: Date.now(),
    });

    // Resume: 'a' must be re-run (not skipped) so 'b' gets the full 20 KB string.
    const resumeA: DAGNode = { id: 'a', run: vi.fn(async () => bigOutput) };
    const resumeGraph = { nodes: [resumeA, bNode], edges: [{ from: 'a', to: 'b' }] };
    const result = await runDAG(resumeGraph, new AbortController().signal, { dagId });

    expect(result.failed).toHaveLength(0);
    // 'a' must have been re-run because its prior output was truncated.
    expect(resumeA.run).toHaveBeenCalledTimes(1);
    // 'b' must have received the full 20 KB output, not the 10 KB truncated copy.
    expect(bInputs).toHaveLength(1);
    expect(bInputs[0]!['a']).toBe(bigOutput);
    expect((bInputs[0]!['a'] as string).length).toBe(20_000);
  });

  it('falls back to generic sentinel when nodeErrors is absent (old checkpoint format)', async () => {
    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => { throw new Error('some error'); }) };
    const graph = { nodes: [aNode], edges: [] };
    const dagId = `resume-no-errs-test-${randomBytes(4).toString('hex')}`;

    const hash = computeDAGHash(graph);
    // Old checkpoint format without nodeErrors field.
    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: [],
      nodeOutputs: {},
      failedNodes: ['a'],
      // nodeErrors intentionally absent — tests backward-compat fallback
      skippedNodes: [],
      timestamp: Date.now(),
    });

    const resumeGraph = { nodes: [{ id: 'a', run: vi.fn(async () => 'a-new') }], edges: [] };
    const result = await runDAG(resumeGraph, new AbortController().signal, { dagId, failFast: false });

    const aFailed = result.failed.find((f) => f.id === 'a');
    expect(aFailed).toBeDefined();
    expect(aFailed!.error.message).toBe('restored from checkpoint');
  });

  it('re-runs transitive descendants of a truncated node (a→b, a→c, b→c graph)', async () => {
    // Graph: a→b, a→c, b→c. If 'a' was truncated and 'b' and 'c' were already
    // completed, 'b' and 'c' must both be re-run — restoring them with the old
    // truncated 'a' output would produce a silently wrong result (item 1).
    const bigOutput = 'y'.repeat(20_000);
    const dagId = `resume-transitive-test-${randomBytes(4).toString('hex')}`;

    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => bigOutput) };
    const bInputCapture: Record<string, unknown>[] = [];
    const cInputCapture: Record<string, unknown>[] = [];
    const bNode: DAGNode = { id: 'b', run: vi.fn(async (inputs) => { bInputCapture.push(inputs); return 'b-fresh'; }) };
    const cNode: DAGNode = { id: 'c', run: vi.fn(async (inputs) => { cInputCapture.push(inputs); return 'c-fresh'; }) };

    const graph = {
      nodes: [aNode, bNode, cNode],
      edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'c' }],
    };
    const hash = computeDAGHash(graph);

    // Simulate checkpoint: a was truncated, b and c completed with stale data.
    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: ['a', 'b', 'c'],
      nodeOutputs: { a: 'y'.repeat(10_240), b: 'b-stale', c: 'c-stale' },
      truncatedNodes: ['a'],
      failedNodes: [],
      skippedNodes: [],
      timestamp: Date.now(),
    });

    const resumeResult = await runDAG(graph, new AbortController().signal, { dagId });

    expect(resumeResult.failed).toHaveLength(0);
    // 'a' must have been re-run (truncated).
    expect(aNode.run).toHaveBeenCalledTimes(1);
    // 'b' must have been re-run (transitive descendant of truncated 'a').
    expect(bNode.run).toHaveBeenCalledTimes(1);
    // 'b' received the fresh full output from 'a', not the stale truncated copy.
    expect(bInputCapture[0]!['a']).toBe(bigOutput);
    // 'c' must have been re-run (transitive descendant of both 'a' and 'b').
    expect(cNode.run).toHaveBeenCalledTimes(1);
    // 'c' received both fresh 'a' and 'b' outputs.
    expect(cInputCapture[0]!['a']).toBe(bigOutput);
    expect(cInputCapture[0]!['b']).toBe('b-fresh');
    expect(resumeResult.outputs['c']).toBe('c-fresh');
  });

  it('unrelated completed nodes are restored and not re-run when a sibling is truncated', async () => {
    // Graph: a and d are independent roots; a→b. Only 'a' was truncated.
    // 'd' (unrelated, completed) must be restored from checkpoint, not re-run.
    const bigOutput = 'z'.repeat(20_000);
    const dagId = `resume-unrelated-test-${randomBytes(4).toString('hex')}`;

    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => bigOutput) };
    const bNode: DAGNode = { id: 'b', run: vi.fn(async () => 'b-fresh') };
    const dNode: DAGNode = { id: 'd', run: vi.fn(async () => 'd-restored') };

    const graph = {
      nodes: [aNode, bNode, dNode],
      edges: [{ from: 'a', to: 'b' }],
    };
    const hash = computeDAGHash(graph);

    await saveCheckpoint(dagId, {
      dagHash: hash,
      completedNodes: ['a', 'b', 'd'],
      nodeOutputs: { a: 'z'.repeat(10_240), b: 'b-stale', d: 'd-checkpoint' },
      truncatedNodes: ['a'],
      failedNodes: [],
      skippedNodes: [],
      timestamp: Date.now(),
    });

    const resumeResult = await runDAG(graph, new AbortController().signal, { dagId });

    expect(resumeResult.failed).toHaveLength(0);
    // 'd' is unrelated to the truncated 'a' — must be restored, not re-run.
    expect(dNode.run).not.toHaveBeenCalled();
    expect(resumeResult.outputs['d']).toBe('d-checkpoint');
    // 'a' and 'b' must have been re-run.
    expect(aNode.run).toHaveBeenCalledTimes(1);
    expect(bNode.run).toHaveBeenCalledTimes(1);
  });

  it('real runDAG run writes truncatedNodes when a node output exceeds 10 KB', async () => {
    // Item 2: verify that runDAG itself (not a hand-crafted checkpoint) populates
    // truncatedNodes when a node produces an oversized output.
    const bigOutput = 'w'.repeat(20_000);
    const dagId = `real-trunc-write-test-${randomBytes(4).toString('hex')}`;

    const aNode: DAGNode = { id: 'a', run: vi.fn(async () => bigOutput) };
    const bNode: DAGNode = { id: 'b', run: vi.fn(async () => { throw new Error('stop-after-a'); }) };

    // Run with failFast so the DAG checkpoints after layer 1 (a succeeds),
    // then b fails and the checkpoint is NOT cleared (non-zero failures).
    const graph = { nodes: [aNode, bNode], edges: [{ from: 'a', to: 'b' }] };
    const result1 = await runDAG(graph, new AbortController().signal, { dagId, failFast: true });
    expect(result1.failed).toHaveLength(1);

    // Now resume: 'a' must be re-run because truncatedNodes was written by the
    // first run and the resume path picks it up.
    const aResume: DAGNode = { id: 'a', run: vi.fn(async () => bigOutput) };
    const bResume: DAGNode = { id: 'b', run: vi.fn(async () => 'b-ok') };
    const resumeGraph = { nodes: [aResume, bResume], edges: [{ from: 'a', to: 'b' }] };
    const result2 = await runDAG(resumeGraph, new AbortController().signal, { dagId, failFast: true });

    expect(result2.failed).toHaveLength(0);
    // 'a' was re-run (truncated in checkpoint) — not restored.
    expect(aResume.run).toHaveBeenCalledTimes(1);
    // 'b' ran fresh with the full output from the re-run 'a'.
    expect(bResume.run).toHaveBeenCalledTimes(1);
  });
});
