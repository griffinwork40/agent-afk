/**
 * Discovery orchestrator (#5775 Wave 2 E).
 *
 * Contract:
 *   1. Review the user-selected absolute path → {selectedPath, canonicalPath, sha256}.
 *   2. Obtain injected consent for that identity AND the fixed probe plan.
 *      Nothing is spawned before consent returns exactly `true`.
 *   3. Recheck identity (swap) and run the bounded --version / --help traversal.
 *   4. Parse locally; propose v1 entries for unambiguous leaves; quarantine the rest.
 *   5. Optionally, after a SEPARATE help-disclosure consent, ask an injected
 *      tool-free model callback about quarantined leaves and validate each
 *      reply against that command's observed tokens.
 *   6. Return a dry-run report. Nothing is registered, granted, or executed
 *      beyond the probe plan; documented examples are never run.
 *
 * @module agent/tools/cli-import/discovery/discover
 */

import { basename } from 'node:path';
import type { CliImportManifest, ManifestEntry } from '../manifest/index.js';
import { SCHEMA_VERSION, validateManifest } from '../manifest/index.js';
import { buildProbePlan, resolveLimits, sanitizeText } from './grammar.js';
import { identityUnchanged, reviewBinary } from './identity.js';
import { validateModelEntry } from './model-assist.js';
import { observedTokens } from './parse-help.js';
import { proposeLocal } from './propose.js';
import { traverse, type LeafPage } from './traverse.js';
import type {
  DiscoverOptions, DiscoveryReport, DiscoveryStatus, ModelAssist, ProposedEntry, QuarantinedCommand, ReviewedIdentity,
} from './types.js';

/** Cap on sanitized help characters disclosed to a model per command. */
const MAX_DISCLOSED_HELP_CHARS = 8 * 1024;

function emptyReport(status: DiscoveryStatus, notes: string[], identity: ReviewedIdentity | null = null): DiscoveryReport {
  return { status, dryRun: true, identity, plan: null, probes: [], version: null, manifest: null, proposed: [], quarantined: [], notes };
}

export async function discoverCli(opts: DiscoverOptions): Promise<DiscoveryReport> {
  const reviewed = await reviewBinary(opts.selectedPath);
  if (!reviewed.ok) return emptyReport('failed', [reviewed.error]);
  const identity = reviewed.identity;
  const plan = buildProbePlan(resolveLimits(opts.limits));

  if ((await safeConsent(() => opts.consent.approveProbePlan(identity, plan))) !== true) {
    return { ...emptyReport('denied', ['probe plan was not approved; nothing was run'], identity), plan };
  }
  if (!(await identityUnchanged(identity))) {
    return { ...emptyReport('swapped', ['binary changed after review; nothing was run'], identity), plan };
  }

  const walk = await traverse({ identity, limits: plan.limits, interpreter: opts.interpreter });
  const base = { dryRun: true as const, identity, plan, probes: walk.probes, version: walk.version };
  if (walk.swapped) {
    return { ...base, status: 'swapped', manifest: null, proposed: [], quarantined: walk.quarantined, notes: [...walk.notes, 'binary changed during discovery; results discarded'] };
  }

  const proposed: ProposedEntry[] = [];
  const quarantined: QuarantinedCommand[] = [...walk.quarantined];
  const pendingModel: LeafPage[] = [];
  for (const leaf of walk.leaves) {
    if (leaf.path.length === 0) { quarantined.push({ path: [], reasons: ['root command has no subcommand path'] }); continue; }
    const local = proposeLocal(leaf.path, leaf.help, leaf.listedDescription);
    if (local.ok) proposed.push({ path: leaf.path, source: 'local', entry: local.entry });
    else { quarantined.push({ path: leaf.path, reasons: local.reasons }); pendingModel.push(leaf); }
  }

  const notes = [...walk.notes];
  if (opts.modelAssist && pendingModel.length > 0) {
    await runModelAssist({ opts, identity, modelAssist: opts.modelAssist, pending: pendingModel, proposed, quarantined, notes });
  }

  const accepted = dropInvalidEntries(proposed, quarantined);
  const manifest = buildManifest(opts.namespace, identity, accepted, notes);
  return { ...base, status: 'proposed', manifest, proposed: accepted, quarantined, notes };
}

async function safeConsent(fn: () => Promise<boolean> | boolean): Promise<boolean> {
  try { return (await fn()) === true; } catch { return false; }
}

interface ModelAssistRun {
  readonly opts: DiscoverOptions;
  readonly identity: ReviewedIdentity;
  readonly modelAssist: ModelAssist;
  readonly pending: readonly LeafPage[];
  readonly proposed: ProposedEntry[];
  readonly quarantined: QuarantinedCommand[];
  readonly notes: string[];
}

async function runModelAssist(run: ModelAssistRun): Promise<void> {
  const approve = run.opts.consent.approveHelpDisclosure;
  const commands = run.pending.map(l => ({ path: l.path, sanitizedHelp: sanitizeText(l.sanitizedHelp, MAX_DISCLOSED_HELP_CHARS) }));
  if (!approve || !(await safeConsent(() => approve.call(run.opts.consent, { identity: run.identity, commands })))) {
    run.notes.push('help disclosure not approved; model assistance skipped');
    return;
  }
  for (const [i, leaf] of run.pending.entries()) {
    const sanitizedHelp = commands[i]?.sanitizedHelp ?? '';
    let candidate: unknown;
    try { candidate = await run.modelAssist({ path: leaf.path, sanitizedHelp }); } catch {
      appendReasons(run.quarantined, leaf.path, ['model assistance failed']);
      continue;
    }
    const local = proposeLocal(leaf.path, leaf.help, leaf.listedDescription);
    const result = validateModelEntry(candidate, {
      path: leaf.path,
      observed: observedTokens(leaf.help),
      riskFloor: local.ok ? local.entry.risk : (local.risk ?? 'write'),
      listedDescription: leaf.listedDescription,
      optionDescriptions: new Map(leaf.help.options.filter(o => o.description).map(o => [o.flag, o.description])),
    });
    if (!result.ok) { appendReasons(run.quarantined, leaf.path, result.reasons.map(r => `model proposal rejected: ${r}`)); continue; }
    removeQuarantine(run.quarantined, leaf.path);
    run.proposed.push({ path: leaf.path, source: 'model', entry: result.entry });
  }
}

function sameKey(a: readonly string[], b: readonly string[]): boolean { return a.join(' ') === b.join(' '); }

function appendReasons(q: QuarantinedCommand[], path: readonly string[], reasons: string[]): void {
  const i = q.findIndex(e => sameKey(e.path, path));
  const prior = i >= 0 ? q[i]?.reasons ?? [] : [];
  const merged = { path, reasons: [...prior, ...reasons] };
  if (i >= 0) q[i] = merged; else q.push(merged);
}

function removeQuarantine(q: QuarantinedCommand[], path: readonly string[]): void {
  const i = q.findIndex(e => sameKey(e.path, path));
  if (i >= 0) q.splice(i, 1);
}

/** Validate each proposal in isolation so one bad entry quarantines only itself. */
function dropInvalidEntries(proposed: readonly ProposedEntry[], quarantined: QuarantinedCommand[]): ProposedEntry[] {
  const accepted: ProposedEntry[] = [];
  for (const p of proposed) {
    const outcome = validateManifest({ schemaVersion: SCHEMA_VERSION, namespace: 'candidate', displayName: 'candidate', description: 'candidate', entries: [p.entry] });
    if (outcome.ok) accepted.push(p);
    else appendReasons(quarantined, p.path, outcome.errors.map(e => `proposal failed v1 validation: ${e}`));
  }
  return accepted;
}

function buildManifest(namespace: string, identity: ReviewedIdentity, proposed: ProposedEntry[], notes: string[]): CliImportManifest | null {
  if (proposed.length === 0) return null;
  const entries: ManifestEntry[] = proposed.map(p => p.entry);
  // marker:false — a basename over 64 chars must not gain a newline or the
  // "… (N more chars)" suffix in the manifest displayName. Control-character
  // stripping still applies.
  const name = sanitizeText(basename(identity.selectedPath), 64, { marker: false }) || namespace;
  const outcome = validateManifest({
    schemaVersion: SCHEMA_VERSION,
    namespace,
    displayName: name,
    description: `Draft tools discovered from ${name} help output. Requires manual review before use.`,
    entries,
  });
  if (outcome.ok) return outcome.manifest;
  notes.push(...outcome.errors.map(e => `draft manifest invalid: ${e}`));
  return null;
}
