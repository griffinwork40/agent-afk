/**
 * Workflow DAG executor — Phase 2.
 *
 * Layer-by-layer Kahn execution: nodes with satisfied dependencies run in
 * parallel per layer (bounded by {@link DAGRunOptions.maxConcurrency} — each
 * node may fork an AgentSession), then the next layer starts. Layer boundaries
 * are the natural drain points; the per-layer limiter is a fresh, per-call pool
 * (never a shared/tree-wide semaphore), so a node that forks a nested compose
 * cannot deadlock waiting on its own ancestor's permits.
 *
 * @module agent/dag
 */

import { TimeoutError, ensureError } from '../utils/errors.js';
import { forwardAbortSignal } from '../utils/abort.js';
import { settleWithConcurrencyLimit, resolveMaxConcurrentSubagentCalls } from './concurrency-pool.js';
import {
  computeDAGHash,
  saveCheckpoint,
  loadCheckpoint,
  clearCheckpoint,
  serializeOutput,
  isSerializedTruncated,
  type DAGCheckpoint,
} from './dag-checkpoint.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DAGNode {
  id: string;
  run: (inputs: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}

export interface DAGEdge {
  from: string;
  to: string;
}

export interface DAGGraph {
  nodes: DAGNode[];
  edges: DAGEdge[];
}

export interface DAGRunOptions {
  /**
   * Optional stable identifier for this DAG execution.
   * When provided, the executor checkpoints completed layers to
   * `~/.afk/state/dag-checkpoints/<dagId>.json` so a restart can resume
   * from the last durable layer without re-running completed nodes.
   * The dagId must match `[A-Za-z0-9_-]+` (the isSafeLedgerSessionId charset).
   * Omit to disable checkpointing (default, no behavioural change).
   */
  dagId?: string;
  /** Cancel unstarted + in-flight nodes on first failure. Default: true. */
  failFast?: boolean;
  /**
   * Per-node max runtime in milliseconds. When a node exceeds the deadline,
   * its controller is aborted with a {@link TimeoutError} reason. Siblings
   * keep running (each node has its own controller); downstream is gated
   * by {@link DAGRunOptions.failFast} as usual.
   *
   * Honest wall-clock timeout — not idle-detection. The DAG cannot see
   * intra-node progress, so an idle policy would be fake; max-runtime is
   * the only policy this layer can enforce truthfully.
   *
   * Undefined (default) or non-positive = no timeout, matching prior behavior.
   */
  nodeTimeoutMs?: number;
  /**
   * Max nodes executed concurrently within a single layer. Each node typically
   * forks an `AgentSession` (compose), so an unbounded layer can exhaust memory
   * or storm the provider rate limit. The layer drains through a bounded pool;
   * per-node results and their order are unaffected (the post-layer processing
   * still keys off `ready` order). Default:
   * {@link DEFAULT_MAX_CONCURRENT_SUBAGENT_CALLS}; floored at 1. Injected by
   * tests to assert the cap.
   */
  maxConcurrency?: number;
}

export interface DAGRunResult {
  outputs: Record<string, unknown>;
  failed: Array<{ id: string; error: Error }>;
  skipped: string[];
  /**
   * Nodes that completed with `status: 'succeeded'` but produced only a
   * partial result (e.g. soft-deadline wind-down, tool-use iteration cap).
   * Their output is still in `outputs` (behaviour-preserving — downstream DAG
   * nodes can use it), but callers like the compose executor can surface the
   * partial status to the parent model and to the facet.
   *
   * Populated by layers above `runDAG` (e.g. `dag-subagent.ts`) that have
   * domain knowledge of what "partial" means for a subagent result. The core
   * DAG executor itself always returns an empty array here; it has no concept
   * of partial outputs. Seeded by `runSubagentDAG` for nodes with an
   * incomplete `stopReason` (e.g. `SOFT_DEADLINE_WIND_DOWN`).
   */
  partial: Array<{ id: string; stopReason: string }>;
  /** Per-node worktree setup failure notices, keyed by node ID. */
  setupNotices?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateDAG(graph: DAGGraph): void {
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) throw new Error(`Duplicate node ID: ${node.id}`);
    nodeIds.add(node.id);
  }

  const edgeKeys = new Set<string>();
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.from)) throw new Error(`Edge references non-existent node: ${edge.from}`);
    if (!nodeIds.has(edge.to)) throw new Error(`Edge references non-existent node: ${edge.to}`);
    const key = `${edge.from}->${edge.to}`;
    if (edgeKeys.has(key)) throw new Error(`Duplicate edge: ${edge.from} -> ${edge.to}`);
    edgeKeys.add(key);
  }

  // Cycle detection via Kahn's in-degree drain using pre-built adjacency.
  const adj = buildAdjacency(graph);
  const inDegree = new Map(adj.inDegree);
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited += 1;
    for (const child of adj.downstream.get(id) ?? []) {
      const newDeg = inDegree.get(child)! - 1;
      inDegree.set(child, newDeg);
      if (newDeg === 0) queue.push(child);
    }
  }
  if (visited !== nodeIds.size) throw new Error('Cycle detected in DAG');
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

interface Adjacency {
  downstream: Map<string, Set<string>>;
  upstream: Map<string, Set<string>>;
  inDegree: Map<string, number>;
}

function buildAdjacency(graph: DAGGraph): Adjacency {
  const downstream = new Map<string, Set<string>>();
  const upstream = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const node of graph.nodes) {
    downstream.set(node.id, new Set());
    upstream.set(node.id, new Set());
    inDegree.set(node.id, 0);
  }
  for (const edge of graph.edges) {
    downstream.get(edge.from)!.add(edge.to);
    upstream.get(edge.to)!.add(edge.from);
    inDegree.set(edge.to, inDegree.get(edge.to)! + 1);
  }
  return { downstream, upstream, inDegree };
}

function markTransitiveSkipped(
  nodeId: string,
  downstream: Map<string, Set<string>>,
  skipped: Set<string>,
): void {
  const queue = [nodeId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of downstream.get(current) ?? []) {
      if (!skipped.has(child)) {
        skipped.add(child);
        queue.push(child);
      }
    }
  }
}

/**
 * Re-hydrate execution state from a loaded checkpoint so completed layers are
 * skipped on resume. Mutates `outputs`, `completed`, `inDegree`, `failed`, and
 * `skipped` in place.
 *
 * Extracted from `runDAG` to keep that function within the 200-line ceiling.
 */
function applyCheckpoint(
  prior: DAGCheckpoint,
  adj: Adjacency,
  outputs: Record<string, unknown>,
  completed: Set<string>,
  inDegree: Map<string, number>,
  failed: Array<{ id: string; error: Error }>,
  skipped: Set<string>,
): void {
  // Nodes whose output was truncated must be re-run so downstream receives
  // a complete value. Any transitive descendant of a truncated node must
  // also be re-run — restoring it with inputs built from the old (truncated)
  // output would produce a silently wrong result (item 1).
  const truncatedSet = new Set(prior.truncatedNodes ?? []);
  const rerunSet = new Set(truncatedSet);
  for (const id of truncatedSet) {
    for (const desc of adj.downstream.get(id) ?? []) {
      if (!rerunSet.has(desc)) {
        rerunSet.add(desc);
        const q = [desc];
        while (q.length > 0) {
          const cur = q.shift()!;
          for (const ch of adj.downstream.get(cur) ?? []) {
            if (!rerunSet.has(ch)) { rerunSet.add(ch); q.push(ch); }
          }
        }
      }
    }
  }
  for (const nodeId of prior.completedNodes) {
    if (rerunSet.has(nodeId)) continue; // re-run this node and its descendants
    const storedOutput = prior.nodeOutputs[nodeId];
    // Deserialize: serializeOutput JSON-stringifies objects so a stored
    // value may be a JSON string that represents the original object.
    // Try to parse it back; fall back to the raw string for values that
    // were already strings when serialized (no double-parse risk because
    // valid JSON strings are quoted, so JSON.parse would return them
    // without the outer quotes, which is wrong — hence the try/catch).
    let deserialized: unknown = storedOutput;
    if (storedOutput !== undefined) {
      try { deserialized = JSON.parse(storedOutput); }
      catch { deserialized = storedOutput; }
    }
    outputs[nodeId] = deserialized;
    completed.add(nodeId);
    inDegree.delete(nodeId);
    for (const downId of adj.downstream.get(nodeId) ?? []) {
      // Only decrement nodes still tracked in inDegree; a node already
      // restored (deleted from the map) must not be decremented to NaN
      // (item 4). rerunSet nodes were never added, so they remain.
      if (inDegree.has(downId)) inDegree.set(downId, inDegree.get(downId)! - 1);
    }
  }
  // Restore failed nodes: mark them completed (so they are not re-run) and
  // record them in the failed array so callers see the same outcome as the
  // original run. Use the stored error message when available; fall back to
  // the generic sentinel only for checkpoints written before nodeErrors.
  for (const nodeId of prior.failedNodes) {
    const msg = prior.nodeErrors?.[nodeId] ?? 'restored from checkpoint';
    failed.push({ id: nodeId, error: new Error(msg) });
    completed.add(nodeId);
    inDegree.delete(nodeId);
  }
  for (const nodeId of prior.skippedNodes) {
    skipped.add(nodeId);
  }
}

/**
 * Build a {@link DAGCheckpoint} from the current in-flight execution state.
 *
 * Extracted from `runDAG` to keep that function within the 200-line ceiling.
 */
function buildCheckpoint(
  dagHash: string,
  completed: Set<string>,
  outputs: Record<string, unknown>,
  failed: Array<{ id: string; error: Error }>,
  skipped: Set<string>,
): DAGCheckpoint {
  // Serialize each output once; derive truncation from the serialized form to
  // avoid a second JSON.stringify pass inside isOutputTruncated (item 3).
  const serialized = Object.fromEntries(
    Object.entries(outputs).map(([id, val]) => [id, serializeOutput(val)]),
  );
  return {
    dagHash,
    completedNodes: Array.from(completed).filter((id) => !failed.some((f) => f.id === id)),
    nodeOutputs: serialized,
    truncatedNodes: Object.entries(serialized)
      .filter(([id, str]) => id in outputs && isSerializedTruncated(outputs[id], str))
      .map(([id]) => id),
    failedNodes: failed.map((f) => f.id),
    nodeErrors: Object.fromEntries(failed.map((f) => [f.id, f.error.message])),
    skippedNodes: Array.from(skipped),
    timestamp: Date.now(),
  };
}

export async function runDAG(
  graph: DAGGraph,
  signal: AbortSignal,
  options: DAGRunOptions = {},
): Promise<DAGRunResult> {
  if (graph.nodes.length === 0) return { outputs: {}, failed: [], skipped: [], partial: [] };

  validateDAG(graph);

  const { dagId, failFast = true, nodeTimeoutMs, maxConcurrency = resolveMaxConcurrentSubagentCalls() } = options;
  const nodeTimeoutEnabled =
    nodeTimeoutMs !== undefined && Number.isFinite(nodeTimeoutMs) && nodeTimeoutMs > 0;
  const adj = buildAdjacency(graph);
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const outputs: Record<string, unknown> = {};
  const failed: Array<{ id: string; error: Error }> = [];
  const skipped = new Set<string>();
  const completed = new Set<string>();
  const inDegree = new Map(adj.inDegree);

  // Checkpoint: attempt to resume from a previous partial run.
  const dagHash = dagId !== undefined ? computeDAGHash(graph) : '';
  if (dagId !== undefined) {
    const prior = await loadCheckpoint(dagId, dagHash);
    if (prior !== null) {
      applyCheckpoint(prior, adj, outputs, completed, inDegree, failed, skipped);
    }
  }

  // Use forwardAbortSignal so we can remove the listener in the finally block,
  // preventing a listener leak when the DAG completes before the outer
  // signal is ever aborted (C8 fix).
  const dagController = new AbortController();
  const cleanupDagAbort = forwardAbortSignal(signal, dagController);

  try {
    while (!dagController.signal.aborted) {
      const ready: string[] = [];
      for (const [id, deg] of inDegree) {
        if (deg === 0 && !completed.has(id) && !skipped.has(id)) ready.push(id);
      }
      if (ready.length === 0) break;

      // Bounded per-layer fan-out: at most `maxConcurrency` nodes run at once,
      // so a wide layer (e.g. a 20-node compose) cannot fork an unbounded burst
      // of AgentSessions. Within the cap this is identical to the prior
      // `Promise.allSettled(ready.map(...))` — results stay in `ready` order.
      // The whole per-node closure (AbortController + abort listener + timeout
      // arming, below) is the pool `worker`, and the pool invokes it lazily on
      // dequeue — so a node queued behind the cap does NOT arm its timeout while
      // waiting (queue-wait is never charged against nodeTimeoutMs).
      const layerResults = await settleWithConcurrencyLimit(
        ready,
        maxConcurrency,
        async (id) => {
          const node = nodeMap.get(id)!;
          const nodeController = new AbortController();

          // Forward dagController abort to nodeController, and clean up the
          // listener when the node finishes to avoid per-node leaks.
          const cleanupNodeAbort = forwardAbortSignal(dagController.signal, nodeController);

          // Per-node max-runtime timer. Aborts the node's own controller with
          // a labeled TimeoutError so consumers (dag-subagent) can surface
          // the cause distinct from a generic cancel/cascade. Sibling
          // controllers are independent — this never propagates upward.
          let nodeTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
          if (nodeTimeoutEnabled && !nodeController.signal.aborted) {
            nodeTimeoutHandle = setTimeout(() => {
              if (!nodeController.signal.aborted) {
                nodeController.abort(
                  new TimeoutError(
                    `DAG node "${id}" exceeded nodeTimeoutMs of ${nodeTimeoutMs}ms`,
                    nodeTimeoutMs as number,
                  ),
                );
              }
            }, nodeTimeoutMs as number);
          }


          const inputs: Record<string, unknown> = {};
          for (const upId of adj.upstream.get(id) ?? []) {
            inputs[upId] = outputs[upId];
          }

          try {
            const result = await node.run(inputs, nodeController.signal);
            return { id, result };
          } catch (error) {
            // Invariant: fail-fast cancels siblings as soon as a node fails,
            // not after allSettled, so a sibling cannot replay during the gap.
            if (failFast) dagController.abort('fail-fast');
            throw error;
          } finally {
            // Clear the timer before any other cleanup so a fire-after-resolve
            // race can't leak into the next layer's controllers. Synchronous
            // in the await-microtask chain — no event-loop window for the
            // timer to fire between node.run resolving and clearTimeout.
            if (nodeTimeoutHandle !== undefined) clearTimeout(nodeTimeoutHandle);
            cleanupNodeAbort();
          }
        },
      );

      for (let i = 0; i < layerResults.length; i++) {
        const settled = layerResults[i]!;
        if (settled.status === 'fulfilled') {
          const { id, result } = settled.value;
          outputs[id] = result;
          completed.add(id);
          inDegree.delete(id);
          for (const downId of adj.downstream.get(id) ?? []) {
            inDegree.set(downId, inDegree.get(downId)! - 1);
          }
        } else {
          const err = ensureError(settled.reason);
          const nodeId = ready[i]!;
          failed.push({ id: nodeId, error: err });
          completed.add(nodeId);
          inDegree.delete(nodeId);
          markTransitiveSkipped(nodeId, adj.downstream, skipped);
          if (failFast) dagController.abort('fail-fast');
        }
      }

      // Checkpoint after each layer so a restart can skip completed work.
      if (dagId !== undefined && !dagController.signal.aborted) {
        const checkpoint = buildCheckpoint(dagHash, completed, outputs, failed, skipped);
        await saveCheckpoint(dagId, checkpoint).catch(() => { /* non-fatal */ });
      }
    }
  } finally {
    // Always run cleanup; safe to call even if already fired.
    cleanupDagAbort();
  }

  // On complete success (no failures), clear the checkpoint.
  if (dagId !== undefined && failed.length === 0) {
    await clearCheckpoint(dagId).catch(() => { /* non-fatal */ });
  }

  return { outputs, failed, skipped: Array.from(skipped), partial: [] };
}
