/**
 * Bounded breadth-first `--help` traversal. Every spawn is preceded by a
 * budget check (count, total time) and an identity recheck; any change to the
 * selected binary aborts the traversal as a swap.
 *
 * @module agent/tools/cli-import/discovery/traverse
 */

import { identityUnchanged } from './identity.js';
import { isSubcommandToken } from './grammar.js';
import { parseHelp, type ParsedHelp } from './parse-help.js';
import { runProbe } from './probe.js';
import type { ProbeLimits, ProbeRecord, QuarantinedCommand, ReviewedIdentity } from './types.js';

export interface LeafPage {
  readonly path: readonly string[];
  readonly help: ParsedHelp;
  readonly sanitizedHelp: string;
  readonly listedDescription: string;
}

export interface TraversalResult {
  readonly swapped: boolean;
  version: string | null;
  readonly probes: ProbeRecord[];
  readonly leaves: LeafPage[];
  readonly quarantined: QuarantinedCommand[];
  readonly notes: string[];
}

interface Pending { readonly path: readonly string[]; readonly listedDescription: string }

export interface TraversalInput {
  readonly identity: ReviewedIdentity;
  readonly limits: ProbeLimits;
  readonly interpreter?: string;
}

export async function traverse(input: TraversalInput): Promise<TraversalResult> {
  const { identity, limits } = input;
  const out: TraversalResult = { swapped: false, version: null, probes: [], leaves: [], quarantined: [], notes: [] };
  const deadline = Date.now() + limits.totalTimeoutMs;
  const probe = async (argv: readonly string[]): Promise<ProbeRecord | 'swapped' | 'budget'> => {
    const remaining = deadline - Date.now();
    if (out.probes.length >= limits.maxProbes || remaining <= 0) return 'budget';
    // Check-then-spawn: the swap window is narrowed to the gap between hash and exec.
    if (!(await identityUnchanged(identity))) return 'swapped';
    const record = await runProbe({
      canonicalPath: identity.canonicalPath, argv, interpreter: input.interpreter,
      timeoutMs: Math.min(limits.probeTimeoutMs, remaining), maxOutputBytes: limits.maxOutputBytes,
    });
    out.probes.push(record);
    return record;
  };

  const version = await probe(['--version']);
  if (version === 'swapped') return { ...out, swapped: true };
  if (version !== 'budget' && version.exitCode === 0 && !version.timedOut && !version.truncated) {
    out.version = version.stdout.split('\n')[0]?.trim().slice(0, 128) || null;
  } else out.notes.push('version probe did not succeed');

  const queue: Pending[] = [{ path: [], listedDescription: '' }];
  while (queue.length > 0) {
    const next = queue.shift() as Pending;
    const record = await probe([...next.path, '--help']);
    if (record === 'swapped') return { ...out, swapped: true };
    if (record === 'budget') {
      out.quarantined.push(...[next, ...queue].map(p => ({ path: p.path, reasons: ['probe budget exhausted (count or time)'] })));
      break;
    }
    const failure = probeFailure(record);
    if (failure) { out.quarantined.push({ path: next.path, reasons: [failure] }); continue; }
    const help = parseHelp(record.stdout);
    if (help.commands.length === 0) {
      out.leaves.push({ path: next.path, help, sanitizedHelp: record.stdout, listedDescription: next.listedDescription });
      continue;
    }
    enqueueChildren(next.path, help, limits.maxDepth, queue, out.quarantined);
  }
  if (!(await identityUnchanged(identity))) return { ...out, swapped: true };
  return out;
}

function probeFailure(record: ProbeRecord): string | null {
  if (record.timedOut) return 'help probe timed out';
  if (record.truncated) return 'help output exceeded byte cap';
  if (record.exitCode !== 0) return `help probe exited with ${record.exitCode ?? 'spawn error'}`;
  return null;
}

function enqueueChildren(
  parent: readonly string[], help: ParsedHelp, maxDepth: number,
  queue: Pending[], quarantined: QuarantinedCommand[],
): void {
  const seen = new Set<string>();
  for (const cmd of help.commands) {
    const path = [...parent, cmd.name];
    if (!isSubcommandToken(cmd.name)) { quarantined.push({ path, reasons: ['subcommand token violates fixed grammar; not probed'] }); continue; }
    if (cmd.name === 'help') continue;
    if (seen.has(cmd.name)) { quarantined.push({ path, reasons: ['duplicate subcommand listing'] }); continue; }
    seen.add(cmd.name);
    if (path.length > maxDepth) { quarantined.push({ path, reasons: ['maximum traversal depth reached; not probed'] }); continue; }
    queue.push({ path, listedDescription: cmd.description });
  }
}
