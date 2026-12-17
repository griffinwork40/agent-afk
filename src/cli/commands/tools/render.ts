/** Human-readable text for `afk tools`. JSON output bypasses this module entirely. */
import { palette } from '../../palette.js';
import type { DryRunResult } from './dry-run.js';
import type { CommandView, ImportView } from './view.js';

const quote = (token: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(token) ? token : `'${token.replace(/'/g, `'\\''`)}'`);
export const preview = (argv: readonly string[]) => argv.map(quote).join(' ');

function diagnostics(view: Pick<ImportView, 'diagnostics' | 'notes'>, indent: string): string[] {
  return [
    ...view.diagnostics.map(d => `${indent}${palette.warning('!')} ${d.reason}: ${d.guidance}`),
    ...view.notes.map(n => `${indent}${palette.warning('!')} ${n}`),
  ];
}

export function renderList(imports: readonly ImportView[], storeDiagnostics: ImportView['diagnostics']): string {
  const lines: string[] = [];
  for (const d of storeDiagnostics) lines.push(`${palette.warning('!')} ${d.reason}: ${d.guidance}`);
  if (imports.length === 0) {
    lines.push('No imported CLI tools.', palette.dim('Preview one with `afk tools dry-run <binary|path>` (nothing is granted).'));
    return lines.join('\n') + '\n';
  }
  for (const view of imports) {
    const status = view.status === 'enabled' ? palette.success('enabled') : view.status === 'disabled' ? palette.dim('disabled') : palette.error('invalid');
    lines.push(`${palette.bold(view.namespace)}  ${status}  binding: ${view.binding}`);
    if (view.binary) lines.push(`  binary:   ${view.binary.canonicalPath}`, `  sha256:   ${view.binary.sha256}`);
    if (view.commands.length) {
      const selected = view.selected.length ? view.selected.join(', ') : 'none';
      lines.push(`  commands: ${view.commands.map(c => c.name).join(', ')}`, `  granted:  ${selected}`);
    }
    lines.push(...diagnostics(view, '  '));
  }
  return lines.join('\n') + '\n';
}

function renderCommand(command: CommandView, showSelection: boolean): string[] {
  const flags = [
    showSelection ? (command.selected ? palette.success('granted') : palette.dim('not granted')) : '',
    command.persistentRead ? 'persistent read' : '',
    command.policyEligible ? '' : palette.error('blocked by runtime policy'),
  ].filter(Boolean).join(', ');
  const lines = [
    `  ${palette.bold(command.name)}${flags ? `  (${flags})` : ''}`,
    `    ${command.description}`,
    `    argv:   ${command.argv ? preview(command.argv) : palette.error(command.argvError ?? 'unavailable')}`,
    `    output: ${command.outputMode}   suggested risk: ${command.suggestedRisk} ${palette.dim('(non-authoritative)')}`,
  ];
  for (const p of command.parameters) {
    const extra = p.constraints.length ? `; ${p.constraints.join('; ')}` : '';
    lines.push(`    - ${p.key}: ${p.type}${p.required ? ' required' : ''} via ${p.mapping}${extra}`);
  }
  return lines;
}

export function renderInspect(view: ImportView): string {
  const lines = [
    `${palette.bold(view.namespace)}${view.displayName ? ` (${view.displayName})` : ''}  ${view.status}`,
    `  binding:  ${view.binding}${view.scope ? `   scope: ${view.scope}` : ''}`,
    ...(view.binary ? [`  binary:   ${view.binary.canonicalPath}`, `  selected: ${view.binary.selectedPath}`, `  sha256:   ${view.binary.sha256}`] : []),
    ...(view.revision ? [`  revision: ${view.revision}`] : []),
    `  ${palette.dim('Risk labels are suggestions from the definition; every imported call still asks for approval.')}`,
    ...diagnostics(view, '  '),
  ];
  if (view.commands.length) lines.push('', 'Commands:');
  for (const command of view.commands) lines.push(...renderCommand(command, true));
  return lines.join('\n') + '\n';
}

export function renderDryRun(result: DryRunResult): string {
  const lines: string[] = [];
  if (result.identity) {
    lines.push(`${palette.bold('Dry run')}: ${result.identity.canonicalPath}`, `  sha256:  ${result.identity.sha256}`);
    if (result.version) lines.push(`  version: ${result.version}`);
    lines.push(`  namespace: ${result.namespace ?? '-'}`, `  status:  ${result.status}`);
  } else {
    lines.push(`${palette.bold('Dry run')}: ${palette.error(result.status)}`);
  }
  if (result.probes.length) lines.push('', 'Probes run:', ...result.probes.map(argv => `  ${preview(argv)}`));
  if (result.proposed.length) {
    lines.push('', 'Proposed tools (not granted):');
    for (const command of result.proposed) lines.push(...renderCommand(command, false));
  }
  if (result.quarantined.length) {
    lines.push('', 'Not proposed:');
    for (const q of result.quarantined) lines.push(`  ${q.command}: ${q.reasons.join('; ')}`, `    ${palette.dim(q.recovery)}`);
  }
  for (const c of result.collisions) lines.push(`${palette.warning('!')} ${c}`);
  for (const note of result.notes) lines.push(palette.dim(note));
  return lines.join('\n') + '\n';
}
