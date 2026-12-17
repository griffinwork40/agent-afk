/**
 * Read-only projections of the local CLI-import trust store for `afk tools list|inspect`.
 * Nothing here grants, enables or launches anything. Risk labels are displayed as
 * non-authoritative suggestions only; the runtime never treats them as permission.
 */
import {
  buildArgv, compileManifest, type ArgDef, type CliImportManifest, type ManifestEntry,
} from '../../../agent/tools/cli-import/manifest/index.js';
import { allowedBinary, allowedEntry, forbidden } from '../../../agent/tools/cli-import/policy.js';
import type {
  ActiveImport, ImportSnapshot, LocalDefinition, Reason, ReviewedIdentity,
} from '../../../agent/tools/cli-import/trust/index.js';

export const RISK_LABEL = 'suggested by the definition; non-authoritative, never used as permission';

export const GUIDANCE: Record<Reason, string> = {
  'disabled': 'Definition stored but not enabled; no commands are granted.',
  'invalid-definition': 'Definition is corrupt and no matching backup exists; any grant was revoked. Remove it and import again.',
  'recovered-definition': 'Definition was restored from the last-good copy; its grant was revoked. Review and enable again.',
  'definition-drift': 'Definition changed after review; its grant was revoked. Review the exact diff and enable again.',
  'invalid-grant': 'Grant failed integrity checks; it was revoked. Review and enable again.',
  'executable-drift': 'Binary changed after review (path, hash or permissions); its grant was revoked. Run `afk tools dry-run` on it and review again.',
  'invalid-head': 'Revision record is missing or corrupt; the definition was disabled.',
  'store-unavailable': 'Trust store is unreadable or locked. Check ownership of the cli-import directory and any stale .lock file.',
};

export interface ParamView {
  readonly key: string;
  readonly type: string;
  readonly required: boolean;
  readonly mapping: string;
  readonly constraints: string[];
}

export interface CommandView {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly cmd: readonly string[];
  readonly outputMode: string;
  readonly suggestedRisk: string;
  readonly selected: boolean;
  readonly persistentRead: boolean;
  readonly policyEligible: boolean;
  readonly argv: readonly string[] | null;
  readonly argvError?: string;
  readonly parameters: ParamView[];
}

export interface ImportView {
  readonly namespace: string;
  readonly status: 'enabled' | 'disabled' | 'invalid';
  readonly displayName: string | null;
  readonly revision: string | null;
  readonly definitionDigest: string | null;
  readonly binary: ReviewedIdentity | null;
  readonly binding: 'verified' | 'unbound';
  readonly scope: 'user' | null;
  readonly selected: readonly string[];
  readonly commands: CommandView[];
  readonly diagnostics: { reason: Reason; guidance: string }[];
  readonly notes: string[];
}

function constraints(arg: ArgDef): string[] {
  const out: string[] = [];
  if (arg.enum) out.push(`one of ${arg.enum.join('|')}`);
  if (arg.range) out.push(`range ${arg.range.min ?? '-inf'}..${arg.range.max ?? 'inf'}`);
  if (arg.length) out.push(`length ${arg.length.minLength ?? 0}..${arg.length.maxLength ?? 'unbounded'}`);
  if (arg.default !== undefined) out.push(`default ${JSON.stringify(arg.default)}`);
  if (arg.executorOnly) out.push('executor-only (not forwarded)');
  return out;
}

export function parameters(entry: ManifestEntry): ParamView[] {
  return Object.entries(entry.args).map(([key, arg]) => ({
    key, type: arg.type, required: arg.required,
    mapping: arg.flag ? `flag ${arg.flag}` : arg.positional !== undefined ? `positional ${arg.positional}` : 'unmapped',
    constraints: constraints(arg),
  }));
}

/** Exact argv template per entry: every parameter supplied as a `<key>` placeholder, booleans set. */
export function argvTemplates(manifest: CliImportManifest, binary: string): Map<string, { argv?: string[]; error?: string }> {
  const out = new Map<string, { argv?: string[]; error?: string }>();
  const compiled = compileManifest(manifest);
  if (!compiled.ok) {
    for (const entry of manifest.entries) out.set(entry.name, { error: `compile failed: ${compiled.errors[0] ?? 'unknown'}` });
    return out;
  }
  compiled.tools.forEach((tool, i) => {
    const entry = manifest.entries[i];
    if (!entry) return;
    const input: Record<string, unknown> = {};
    for (const [key, arg] of Object.entries(entry.args)) {
      if (!arg.executorOnly) input[key] = arg.type === 'boolean' ? true : `<${key}>`;
    }
    const built = buildArgv(tool, input);
    out.set(entry.name, 'argv' in built ? { argv: [binary, ...built.argv] } : { error: built.error });
  });
  return out;
}

export function commandViews(manifest: CliImportManifest, binary: string, selected: readonly string[] = [],
  reads: readonly string[] = []): CommandView[] {
  const templates = argvTemplates(manifest, binary);
  return manifest.entries.map(entry => {
    const template = templates.get(entry.name);
    return {
      name: entry.name, displayName: entry.displayName, description: entry.description, cmd: entry.cmd,
      outputMode: entry.outputMode, suggestedRisk: entry.risk, selected: selected.includes(entry.name),
      persistentRead: reads.includes(entry.name), policyEligible: allowedEntry(entry),
      argv: template?.argv ?? null, ...(template?.error ? { argvError: template.error } : {}),
      parameters: parameters(entry),
    };
  });
}

function namespaceNotes(namespace: string): string[] {
  if (forbidden(namespace) || /^cli(?:_|$)/.test(namespace)) {
    return ['Namespace is reserved or protected by runtime policy; its tools will not register. Import it under a different --namespace.'];
  }
  return [];
}

function activeView(item: ActiveImport, diagnostics: ImportView['diagnostics']): ImportView {
  const { grant, manifest } = item;
  const notes = namespaceNotes(item.namespace);
  if (!allowedBinary(grant.identity)) notes.push('Binary is a protected surface (for example gog, a shell or an interpreter); runtime policy will not register it.');
  for (const entry of manifest.entries) {
    if (grant.commands.includes(entry.name) && !allowedEntry(entry)) notes.push(`Command ${entry.name} is granted but blocked by runtime policy.`);
  }
  return {
    namespace: item.namespace, status: 'enabled', displayName: manifest.displayName, revision: item.revision,
    definitionDigest: item.definitionDigest, binary: grant.identity, binding: 'verified', scope: grant.scope,
    selected: grant.commands,
    commands: commandViews(manifest, grant.identity.canonicalPath, grant.commands, grant.persistentReads),
    diagnostics, notes,
  };
}

function disabledView(item: LocalDefinition, diagnostics: ImportView['diagnostics']): ImportView {
  return {
    namespace: item.namespace, status: 'disabled', displayName: item.manifest.displayName, revision: item.revision,
    definitionDigest: item.definitionDigest, binary: null, binding: 'unbound', scope: null, selected: [],
    commands: commandViews(item.manifest, '<binary>'), diagnostics, notes: namespaceNotes(item.namespace),
  };
}

/** Group a trust-store snapshot by namespace; diagnostics without a readable definition become invalid rows. */
export function importViews(snapshot: ImportSnapshot): { imports: ImportView[]; storeDiagnostics: ImportView['diagnostics'] } {
  const byNamespace = new Map<string, ImportView['diagnostics']>();
  const storeDiagnostics: ImportView['diagnostics'] = [];
  for (const d of snapshot.diagnostics) {
    const item = { reason: d.reason, guidance: GUIDANCE[d.reason] };
    if (!d.namespace) { storeDiagnostics.push(item); continue; }
    byNamespace.set(d.namespace, [...(byNamespace.get(d.namespace) ?? []), item]);
  }
  const imports: ImportView[] = [];
  for (const item of snapshot.active) imports.push(activeView(item, byNamespace.get(item.namespace) ?? []));
  for (const item of snapshot.disabled) imports.push(disabledView(item, byNamespace.get(item.namespace) ?? []));
  const seen = new Set(imports.map(view => view.namespace));
  for (const [namespace, diagnostics] of byNamespace) {
    if (seen.has(namespace)) continue;
    imports.push({
      namespace, status: 'invalid', displayName: null, revision: null, definitionDigest: null, binary: null,
      binding: 'unbound', scope: null, selected: [], commands: [], diagnostics, notes: [],
    });
  }
  imports.sort((a, b) => a.namespace.localeCompare(b.namespace));
  return { imports, storeDiagnostics };
}
