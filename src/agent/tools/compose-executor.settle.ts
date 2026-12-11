/**
 * Post-DAG settlement helpers for {@link ComposeExecutor}: wave-manifest
 * status updates and model-facing content assembly. Split out of
 * `compose-executor.ts` to keep `ComposeExecutor.execute` under the 200-line
 * function ceiling (#1865).
 *
 * @module agent/tools/compose-executor.settle
 */

import { updateWaveUnit } from '../manifest/write.js';
import { formatDAGResult, formatTruncationWarning } from './compose-executor.format.js';
import { prependUsageNotice } from './usage-notice.js';

type ComposeRunResult = Parameters<typeof formatDAGResult>[0];

/**
 * Wave manifest: update unit statuses based on DAG outcome. Fire-and-forget:
 * status update failures must never abort settlement.
 */
export function updateComposeWaveUnits(composeWaveId: string | undefined, result: ComposeRunResult): void {
  if (composeWaveId === undefined) return;
  try {
    for (const nodeId of Object.keys(result.outputs)) {
      updateWaveUnit(composeWaveId, nodeId, 'done');
    }
    for (const f of result.failed) {
      updateWaveUnit(composeWaveId, f.id, 'failed', {
        errorMessage: f.error.message.slice(0, 500),
      });
    }
    for (const nodeId of result.skipped) {
      updateWaveUnit(composeWaveId, nodeId, 'skipped');
    }
  } catch {
    // Fire-and-forget: status update failures must never abort settlement.
  }
}

/** Explicit inputs for {@link buildComposeResultContent}. */
export interface BuildComposeResultContentArgs {
  result: ComposeRunResult;
  spillSessionId: string;
  callId: string;
  parseWarnings: string[];
  usageNotice: Parameters<typeof prependUsageNotice>[0];
}

/**
 * Format the DAG result for the model, prefixing structural warnings and the
 * usage notice.
 */
export function buildComposeResultContent(args: BuildComposeResultContentArgs): string {
  const { result, spillSessionId, callId, parseWarnings, usageNotice } = args;
  // Fall back to a stable placeholder when the parent has no sessionId
  // yet (e.g. tests, or early-turn compose calls before the SDK assigns
  // one). Spill files still land in a predictable per-call directory.
  const { content: dagContent, truncations } = formatDAGResult(result, {
    sessionId: spillSessionId,
    callId,
  });
  // Prepend warnings so the model learns of any structural events that
  // would otherwise be silent: parse-time clamping (e.g. node_timeout_ms)
  // and per-node output truncation (with spill path so the parent can
  // call `read_file` to recover the full text). Truncation was historically
  // silent — the inline `… (truncated)` marker buried the loss in prose.
  // Surfacing it as a structured warning makes the data loss observable.
  const truncationWarnings = truncations.map(formatTruncationWarning);
  const allWarnings = [...parseWarnings, ...truncationWarnings];
  const warningPrefix = allWarnings.length > 0
    ? `> [compose warnings]\n${allWarnings.map((w) => `> - ${w}`).join('\n')}\n\n`
    : '';
  return prependUsageNotice(usageNotice, warningPrefix + dagContent);
}

/**
 * Compute which DAG nodes must be skipped because all of their incoming edges
 * come from pre-failed (attachment-error) nodes, and return the surviving
 * edge list (edges that touch neither a failed nor a newly-skipped node).
 *
 * This implements the schema's fail-fast contract: "On failure, downstream
 * nodes are skipped" (schemas.agent-tools.ts). The previous behaviour dropped
 * the edges entirely so dependents lost their inDegree=0 guard and ran with an
 * empty inputs object — violating the declared data dependency (#5551 L5-01).
 *
 * Algorithm (single transitive pass):
 *  1. Seed the failed set from attachment errors.
 *  2. Repeatedly expand: a node is newly-skipped when ALL of its incoming
 *     edges come from the current failed+skipped set (i.e. it has no other
 *     supplier).
 *  3. Remove every edge that touches the failed or skipped set.
 *
 * Note: nodes that have at least one surviving (non-failed) upstream edge are
 * NOT skipped — they still run, receiving outputs only from their healthy
 * upstreams (which is the correct partial-dependency semantics).
 */
export function filterComposeEdges<E extends { from: string; to: string }>(
  edges: E[] | undefined,
  attachmentErrors: Array<{ id: string }>,
  allNodeIds?: ReadonlyArray<string>,
): { filteredEdges: E[]; skippedNodeIds: string[] } {
  const failedIds = new Set(attachmentErrors.map((e) => e.id));

  if (failedIds.size === 0 || (edges ?? []).length === 0) {
    return { filteredEdges: edges ?? [], skippedNodeIds: [] };
  }

  const allEdges = edges ?? [];

  // Build incoming-edge index: nodeId -> Set of upstream nodeIds.
  const incomingFrom = new Map<string, Set<string>>();
  if (allNodeIds !== undefined) {
    for (const id of allNodeIds) incomingFrom.set(id, new Set());
  }
  for (const e of allEdges) {
    if (!incomingFrom.has(e.to)) incomingFrom.set(e.to, new Set());
    incomingFrom.get(e.to)!.add(e.from);
  }

  // Transitively expand the skip set: a downstream node is skipped when every
  // one of its declared upstream suppliers is in the failed+skipped set.
  const skippedIds = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [nodeId, upstreams] of incomingFrom) {
      if (failedIds.has(nodeId) || skippedIds.has(nodeId)) continue;
      // Only propagate skips through nodes that actually have declared upstreams.
      if (upstreams.size === 0) continue;
      const allUpstreamsBad = [...upstreams].every(
        (up) => failedIds.has(up) || skippedIds.has(up),
      );
      if (allUpstreamsBad) {
        skippedIds.add(nodeId);
        changed = true;
      }
    }
  }

  const badIds = new Set([...failedIds, ...skippedIds]);
  const filteredEdges = allEdges.filter((e) => !badIds.has(e.from) && !badIds.has(e.to));
  return { filteredEdges, skippedNodeIds: [...skippedIds] };
}

/**
 * Derive the runnable DAG node list and filtered edge list from the full node
 * build results, excluding nodes that failed attachment resolution and their
 * transitive dependents (#5551 L5-01).
 *
 * Extracted from {@link ComposeExecutor.execute} to keep that method under the
 * 200-line function ceiling (#1865).
 */
export function resolveRunnableNodes<N extends { id: string }, E extends { from: string; to: string }>(
  dagNodes: N[],
  edges: E[] | undefined,
  attachmentErrors: Array<{ id: string }>,
  allNodeIds: ReadonlyArray<string>,
): { runnableDagNodes: N[]; dagEdges: E[]; preSkippedNodeIds: string[] } {
  const { filteredEdges: dagEdges, skippedNodeIds: preSkippedNodeIds } = filterComposeEdges(
    edges,
    attachmentErrors,
    allNodeIds,
  );
  const runnableDagNodes = preSkippedNodeIds.length > 0
    ? dagNodes.filter((n) => !preSkippedNodeIds.includes(n.id))
    : dagNodes;
  return { runnableDagNodes, dagEdges, preSkippedNodeIds };
}

/**
 * Merge pre-failed attachment-error nodes and pre-skipped downstream nodes
 * into the DAG result so they appear in the formatted output alongside runtime
 * failures/skips (#5551 L5-01).
 *
 * Extracted from {@link ComposeExecutor.execute} to keep that method under the
 * 200-line function ceiling (#1865).
 */
export function mergePreFailures(
  dagResult: ComposeRunResult,
  attachmentErrors: Array<{ id: string; error: Error }>,
  preSkippedNodeIds: string[],
): ComposeRunResult {
  if (attachmentErrors.length === 0 && preSkippedNodeIds.length === 0) return dagResult;
  return {
    ...dagResult,
    failed: [...attachmentErrors, ...dagResult.failed],
    skipped: [...preSkippedNodeIds, ...dagResult.skipped],
  };
}
