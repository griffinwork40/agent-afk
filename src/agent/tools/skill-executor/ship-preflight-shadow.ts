/** Local-only experiment. Nothing here is an input to the skill or its caller. */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { env } from '../../../config/env.js';
import { getAgentFrameworkDir } from '../../../paths.js';
import type { SubagentHandle, SubagentResult, SubagentTrace } from '../../subagent.js';
import { isIncompleteStopReason } from '../../subagent/result.js';
import type { WorkspacePreflight } from '../../workspace-preflight.js';
import type { SkillExecutorInternals } from './types.js';

// Only framework-generated fork ids (fork-resolution.ts), never root labels,
// user-supplied tool ids, namespaced aliases or a descendant's inherited name.
const SHIP = /^skill-(?:fork-)?ship-\d{1,16}-\d{1,10}$/;
const GROUND = /^skill-(?:fork-)?ground-state-\d{1,16}-\d{1,10}$/;

interface Observation {
  shipId: string;
  groundingId?: string;
  startedAt: string;
  start: number;
}

// A new diagnostic must not silently become telemetry.
const LOCAL_REASONS = new Set<WorkspacePreflight['reasons'][number]>([
  'default-branch', 'detached', 'shallow', 'conflicts', 'operation-in-progress', 'dirty',
  'local-inspection-failed', 'unknown-default', 'unborn-head', 'submodules',
  'hidden-index-entries', 'concurrent-modification',
]);

function localSummary(sample: WorkspacePreflight) {
  const { verdict, reasons } = sample;
  if (sample.mode !== 'local' || !['PASS', 'BLOCK', 'ESCALATE'].includes(verdict) ||
      !Array.isArray(reasons) || reasons.length > LOCAL_REASONS.size ||
      !reasons.every(reason => LOCAL_REASONS.has(reason)) || (verdict === 'PASS') !== (reasons.length === 0)) {
    return { verdict: 'unknown', reasons: ['invalid-sample'] };
  }
  return { verdict, reasons: [...reasons] };
}

function count(n: number | undefined) {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function tokens(usage: SubagentTrace['usage']) {
  if (!usage) return null;
  // Legacy usage is only the most recent turn, not a run total (#3878).
  const b = usage.billing;
  if (b) return {
    scope: 'billing', uncachedInput: count(b.uncachedInput), output: count(b.output),
    cacheRead: count(b.cacheRead), cacheWrite: count(b.cacheWrite),
  };
  return {
    scope: 'latest-turn', input: count(usage.inputTokens), output: count(usage.outputTokens),
    cacheRead: count(usage.cacheReadTokens), cacheWrite: count(usage.cacheCreationTokens),
  };
}

function runSummary(result: SubagentResult | undefined) {
  const status = result?.status;
  return {
    lifecycle: !result ? 'threw' : status === 'succeeded' || status === 'failed' || status === 'cancelled'
      ? status : 'unknown',
    incomplete: isIncompleteStopReason(result?.stopReason),
    needsInput: result?.needsInput !== undefined,
    hasMessage: result?.message !== undefined,
    tokens: tokens(result?.trace?.usage),
  };
}

async function record(observation: Observation, fields: object) {
  if (env.VITEST || env.NODE_ENV === 'test') return;
  const { shipId, groundingId, startedAt, start } = observation;
  const line = JSON.stringify({
    version: 1, shipId, groundingId, startedAt, durationMs: Math.round(performance.now() - start), ...fields,
  }) + '\n';
  // Separate stream: no new routing rows or effects on routing aggregates.
  const dir = getAgentFrameworkDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await appendFile(join(dir, 'ship-preflight-shadow.jsonl'), line, { mode: 0o600 });
}

async function shadow(observation: Observation, cwd: string) {
  let summary;
  try {
    const { workspacePreflight } = await import('../../workspace-preflight.js');
    summary = localSummary(await workspacePreflight({ cwd, mode: 'local' }));
  } catch {
    summary = { verdict: 'unknown', reasons: ['observer-error'] };
  }
  await record(observation, { event: 'preflight', mode: 'local', ...summary, discrepancy: 'unknown' });
}

/** Attach after admission and fork, immediately before runToResult. The three
 * independent records can arrive in any order, including after teardown. */
export function observeShipFork(
  { ctx, currentCwd }: SkillExecutorInternals, label: string, handle: SubagentHandle,
): ((result?: SubagentResult) => void) | undefined {
  try {
    if (label !== 'ship' && label !== 'ground-state') return undefined;
    const shipId = label === 'ship' ? handle.id : ctx.parentSession.sessionId;
    if (!shipId || !SHIP.test(shipId)) return undefined;
    const observation: Observation = { shipId, startedAt: new Date().toISOString(), start: performance.now() };
    if (label === 'ground-state') {
      if (ctx.skillDispatchName !== 'ship' || !GROUND.test(handle.id)) return undefined;
      observation.groundingId = handle.id;
      // Mirror the actual child session's default when no worktree was set.
      const cwd = handle.session?.cwd ?? currentCwd ?? process.cwd();
      void shadow(observation, cwd).catch(() => {});
    }
    return result => {
      try {
        const outcome = label === 'ship' ? { shipOutcome: 'unknown' } : { groundingDecision: 'unknown' };
        void record(observation, { event: label, ...runSummary(result), ...outcome }).catch(() => {});
      } catch { /* Even a malformed trace must not change rendering or teardown. */ }
    };
  } catch { return undefined; }
}
