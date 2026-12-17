/**
 * `afk tools dry-run`: bounded discovery preview of one user-selected executable.
 *
 * Contract:
 *   - Fails closed before discovery when no trusted interactive terminal is present.
 *   - Discovery spawns nothing until the injected consent returns exactly `true`, and
 *     then only the fixed --version / [subcommand...] --help plan the service enforces.
 *   - Never writes a definition or grant, never registers a tool, never runs examples.
 */
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { env } from '../../../config/env.js';
import { discoverCli, type DiscoveryReport, type ProbePlan, type ReviewedIdentity } from '../../../agent/tools/cli-import/discovery/index.js';
import { forbidden } from '../../../agent/tools/cli-import/policy.js';
import { getCliImportPaths } from '../../../paths.js';
import { commandViews, RISK_LABEL, type CommandView } from './view.js';

export type ProbeConsent = (identity: ReviewedIdentity, plan: ProbePlan) => Promise<boolean> | boolean;

export interface DryRunDeps {
  /** True only for a human at a real terminal (not piped, daemon, remote or agent child). */
  readonly trusted: () => boolean;
  readonly consent: ProbeConsent;
  /** Test seam: launch interpreted fixtures. Never exposed as a CLI flag. */
  readonly interpreter?: string;
  readonly cwd?: string;
}

export interface DryRunResult {
  readonly ok: boolean;
  readonly status: DiscoveryReport['status'] | 'untrusted' | 'unresolved' | 'invalid-namespace';
  readonly dryRun: true;
  readonly granted: false;
  readonly namespace: string | null;
  readonly identity: ReviewedIdentity | null;
  readonly version: string | null;
  readonly probes: readonly string[][];
  readonly proposed: readonly CommandView[];
  readonly quarantined: readonly { command: string; reasons: readonly string[]; recovery: string }[];
  readonly collisions: readonly string[];
  readonly notes: readonly string[];
  readonly riskLabel: string;
}

const NAMESPACE_RE = /^[a-z][a-z0-9_]{0,47}$/;

export function trustedTerminal(): boolean {
  const remote = env.AFK_REMOTE_DEPTH;
  if (remote && remote !== '0') return false;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY);
}

/** Interactive y/N on stderr; anything but an explicit yes denies. */
export async function terminalConsent(identity: ReviewedIdentity, plan: ProbePlan): Promise<boolean> {
  const lines = [
    'AFK will run ONLY these bounded probes against:',
    `  selected:  ${identity.selectedPath}`,
    `  canonical: ${identity.canonicalPath}`,
    `  sha256:    ${identity.sha256}`,
    `  probes:    ${plan.versionArgv.join(' ')}, then [subcommand...] ${plan.helpSuffix} (tokens match /${plan.tokenGrammar}/)`,
    `  limits:    depth ${plan.limits.maxDepth}, ${plan.limits.maxProbes} processes, ${plan.limits.probeTimeoutMs}ms each, ${plan.limits.maxOutputBytes} bytes each`,
    `  env:       ${Object.entries(plan.env).map(([k, v]) => `${k}=${v}`).join(' ')}`,
    ...plan.guarantees.map(g => `  - ${g}`),
  ];
  process.stderr.write(lines.join('\n') + '\n');
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    const answer = await rl.question('Run these probes? [y/N] ');
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Explicit paths resolve against cwd; bare names use absolute PATH entries and refuse ambiguity. */
export function resolveTarget(target: string, cwd: string): { path: string } | { error: string; candidates?: string[] } {
  if (!target || target.includes('\0')) return { error: 'Executable name or path is required.' };
  if (isAbsolute(target) || /[\\/]/.test(target)) {
    const path = resolve(cwd, target);
    return existsSync(path) ? { path } : { error: `No file at ${path}.` };
  }
  const candidates: string[] = [];
  const targets = new Set<string>();
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const path = join(dir, target);
    if (!executable(path)) continue;
    const real = realpathSync.native(path);
    if (targets.has(real)) continue;
    targets.add(real);
    candidates.push(path);
  }
  if (candidates.length === 1) return { path: candidates[0]! };
  if (candidates.length === 0) {
    return { error: `${target} was not found on PATH. Pass its absolute path. AFK never installs CLIs.` };
  }
  return { error: `${target} matches ${candidates.length} different executables on PATH. Pass the absolute path of the one to review.`, candidates };
}

export function defaultNamespace(path: string): string {
  const stem = basename(path).toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '');
  return stem.slice(0, 48);
}

function base(namespace: string | null, notes: string[] = []): DryRunResult {
  return {
    ok: false, status: 'failed', dryRun: true, granted: false, namespace, identity: null, version: null, probes: [],
    proposed: [], quarantined: [], collisions: [], notes, riskLabel: RISK_LABEL,
  };
}

function namespaceCollisions(namespace: string): string[] {
  const out: string[] = [];
  if (forbidden(namespace) || /^cli(?:_|$)/.test(namespace)) {
    out.push(`Namespace "${namespace}" is reserved or protected by runtime policy. Choose another with --namespace.`);
  }
  try {
    if (existsSync(getCliImportPaths(namespace).definition)) {
      out.push(`An import named "${namespace}" already exists. Replacing it will require reviewing the exact diff; use --namespace for a separate import.`);
    }
  } catch { /* Namespace already validated; an unreadable store is reported by `afk tools list`. */ }
  return out;
}

function quarantineRecovery(reasons: readonly string[]): string {
  if (reasons.some(r => /ambig|unknown|uncertain|undocumented/i.test(r))) {
    return 'Help is ambiguous for this command. Leave it out, or supply a reviewed definition file when file import is available.';
  }
  return 'Not proposed. Leave it out, or supply a reviewed definition file when file import is available.';
}

export async function dryRun(target: string, options: { namespace?: string }, deps: DryRunDeps): Promise<DryRunResult> {
  if (!deps.trusted()) {
    return { ...base(null, ['A trusted interactive terminal is required to approve probes. Nothing was run. Re-run `afk tools dry-run` directly in a terminal (not piped, scheduled, remote or from an agent).']), status: 'untrusted' };
  }
  const resolved = resolveTarget(target, deps.cwd ?? process.cwd());
  if ('error' in resolved) {
    return { ...base(null, [resolved.error, ...(resolved.candidates ?? []).map(c => `candidate: ${c}`)]), status: 'unresolved' };
  }
  const namespace = options.namespace ?? defaultNamespace(resolved.path);
  if (!NAMESPACE_RE.test(namespace)) {
    return { ...base(null, [`Cannot derive a valid namespace from "${basename(resolved.path)}". Pass --namespace matching ${NAMESPACE_RE.source}.`]), status: 'invalid-namespace' };
  }
  const report = await discoverCli({
    selectedPath: resolved.path, namespace, consent: { approveProbePlan: deps.consent },
    ...(deps.interpreter ? { interpreter: deps.interpreter } : {}),
  });
  const binary = report.identity?.canonicalPath ?? resolved.path;
  const proposed = report.manifest ? commandViews(report.manifest, binary) : [];
  return {
    ok: report.status === 'proposed', status: report.status, dryRun: true, granted: false, namespace,
    identity: report.identity, version: report.version, probes: report.probes.map(p => [...p.argv]), proposed,
    quarantined: report.quarantined.map(q => ({ command: q.path.join(' ') || '(root)', reasons: q.reasons, recovery: quarantineRecovery(q.reasons) })),
    collisions: namespaceCollisions(namespace),
    notes: [...report.notes, 'Dry run only: nothing was imported, granted or registered.'], riskLabel: RISK_LABEL,
  };
}
