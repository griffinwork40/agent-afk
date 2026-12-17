import type { AgentConfig } from '../../types/config-types.js';
import type { SessionToolDispatcherOptions } from '../dispatcher.options.js';
import type { AnthropicToolDef, ToolHandler } from '../types.js';
import { compileManifest } from './manifest/index.js';
import { loadCliImports } from './trust/index.js';
import { cliHandler, disclosure } from './driver.js';
import { allowedBinary, allowedEntry, forbidden, importsEnabled } from './policy.js';

const MAX_TOTAL_BYTES = 256 * 1024;
const MAX_IMPORT_BYTES = 32 * 1024;
const MAX_TOTAL_TOOLS = 128;

function collides(namespace: string, taken: Set<string>): boolean {
  for (const name of taken) {
    if (name === namespace || name.startsWith(`${namespace}_`) || name.startsWith(`cli__${namespace}_`) ||
        name.startsWith(`mcp__${namespace}__`)) return true;
  }
  return false;
}

function freeze<T>(obj: T): T {
  if (obj && typeof obj === 'object') {
    for (const value of Object.values(obj)) freeze(value);
    Object.freeze(obj);
  }
  return obj;
}

/** No live registry or mutable map escapes. Collisions quarantine both imports. */
export function cliImportSnapshot(base: readonly AnthropicToolDef[], names: Iterable<string>, permitted = () => true) {
  const schemas: AnthropicToolDef[] = [];
  const handlers = new Map<string, ToolHandler>();
  const snapshot = Object.freeze({ schemas, handlers: Object.freeze({ get: (name: string) => handlers.get(name) }) });
  if (importsEnabled()) {
    const taken = new Set([...names, ...base.map(s => s.name)].map(n => n.toLowerCase()));
    const candidates = new Map<string, { schema: AnthropicToolDef; handler: ToolHandler } | null>();
    for (const { grant, manifest } of loadCliImports().active) {
      if (forbidden(grant.namespace) || /^cli(?:_|$)/.test(grant.namespace) || collides(grant.namespace, taken) ||
          !allowedBinary(grant.identity)) continue;
      const compiled = compileManifest(manifest);
      if (!compiled.ok) continue;
      for (const [i, tool] of compiled.tools.entries()) {
        const entry = manifest.entries[i]!;
        const name = `cli__${tool.toolName}`;
        if (!grant.commands.includes(entry.name) || !allowedEntry(entry) || name.length > 64 ||
            taken.has(name) || taken.has(tool.toolName) || tool.toolName.includes('__')) continue;
        if (candidates.has(name)) { candidates.set(name, null); continue; }
        const schema: AnthropicToolDef = {
          name, category: 'write', riskClass: 'caution', concurrencySafe: false,
          description: `Imported CLI. ${disclosure} Never supply credentials. ${tool.description}`,
          input_schema: { type: 'object', additionalProperties: false, properties: tool.inputSchema.properties,
            required: [...tool.requiredKeys] },
        };
        candidates.set(name, { schema: freeze(schema), handler: cliHandler(grant, entry.name, tool, permitted) });
      }
    }
    let remaining = Math.min(MAX_IMPORT_BYTES, MAX_TOTAL_BYTES - Buffer.byteLength(JSON.stringify(base)));
    for (const candidate of candidates.values()) {
      if (!candidate || schemas.length + base.length >= MAX_TOTAL_TOOLS || schemas.length >= 16) continue;
      const bytes = Buffer.byteLength(JSON.stringify(candidate.schema)) + 1;
      if (bytes > remaining) continue;
      remaining -= bytes;
      schemas.push(candidate.schema);
      handlers.set(candidate.schema.name, candidate.handler);
    }
  }
  Object.freeze(schemas);
  return snapshot;
}

export function cliImportNames(): string[] {
  return importsEnabled() ? cliImportSnapshot([], []).schemas.map(s => s.name) : [];
}

export type ImportRequest = (opts: SessionToolDispatcherOptions) => SessionToolDispatcherOptions;

/** One snapshot per query, even if the provider rebuilds the dispatcher on a model switch. */
export function importRequest(config: AgentConfig, permitted: () => boolean): ImportRequest | undefined {
  if (!importsEnabled() || (config.surface !== 'cli' && config.surface !== 'repl') || config.isNonInteractive ||
      config.isSkillDispatch || config.isNamedAgent || config.isUnnamedWorker || config.isReadOnlyAgent ||
      config.phaseRole === 'read-only' || (config.depth ?? 0) !== 0 || config.parentSessionId !== undefined ||
      config.subagentId !== undefined || config.subagentToolOutputCapBytes !== undefined) return;
  const allowed = config.tools?.allowedTools && new Set(config.tools.allowedTools);
  const denied = new Set(config.tools?.disallowedTools);
  let snapshot: ReturnType<typeof cliImportSnapshot> | undefined;
  return opts => {
    if (!opts.sessionId || !opts.hookRegistry || opts.isNonInteractive || opts.readOnlyBash || opts.blockDestructiveGit ||
        opts.parentSessionId !== undefined || opts.subagentId !== undefined || opts.maxOutputBytes !== undefined || !importsEnabled()) return opts;
    // A query-scoped permission callback must not silently disappear in a constructor-only dispatcher.
    if (config.canUseTool && opts.canUseTool !== config.canUseTool) return opts;
    snapshot ??= cliImportSnapshot(opts.schemas, opts.handlers.keys(), permitted);
    const taken = new Set([...opts.handlers.keys(), ...opts.schemas.map(s => s.name)].map(n => n.toLowerCase()));
    const eligible = snapshot.schemas.filter(s => !taken.has(s.name) && !taken.has(s.name.slice(5)) &&
      (!allowed || allowed.has(s.name)) && !denied.has(s.name));
    const schemas = [...opts.schemas, ...eligible];
    if (schemas.length > MAX_TOTAL_TOOLS || Buffer.byteLength(JSON.stringify(schemas)) > MAX_TOTAL_BYTES) return opts;
    const handlers = new Map(opts.handlers);
    for (const schema of eligible) handlers.set(schema.name, snapshot.handlers.get(schema.name)!);
    return { ...opts, schemas, handlers };
  };
}
