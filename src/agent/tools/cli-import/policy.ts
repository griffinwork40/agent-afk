import { basename } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { env } from '../../../config/env.js';
import { getGogBinPath, getManagedGogBinPath, getPathGogCandidates } from '../../../paths.js';
import { buildArgv, type CompiledTool, type ManifestEntry } from './manifest/index.js';
import { containsCredential } from './manifest/credentials.js';
import { matchesExecutable, type ReviewedIdentity } from './trust/identity.js';

export function importsEnabled(): boolean {
  return env.AFK_CLI_IMPORTS === '1' && (env.AFK_CLI_IMPORTS_DISABLED ?? '0') === '0';
}

// A user-reviewed executable is still trusted code, not a sandbox. Reject known
// escape surfaces independently of the tool name, description or risk label.
const protectedSurface = /^(?:gog(?:cli)?|gmail|telegram|afk|mcp|browser|desktop|ssh|scp|curl|wget|http|git|gh|docker|kubectl)$/i;
const interpreter = /^(?:env|sudo|xargs|find|make|busybox|cmd|powershell|pwsh|[bd]?ash|[zkct]?sh|fish|osascript|wscript|cscript|python\d*|node(?:js)?|deno|bun|perl|ruby|php|lua|java|awk|sed|npx|npm|pnpm|yarn)$/i;
const execution = /^(?:shell|repl|eval|exec(?:ute)?|run|spawn|launch|script|command|cmdline|plugin|hook|install|config|profile|source|file|path|executable|interpreter|editor|pager|proxy|system|pipe|open|alias|extension)$/i;
const destructive = /^(?:overwrite|force|delete|destroy|erase|wipe|purge|reset|truncate|clear|drop|remove|rm|rmdir|uninstall|revoke|prune|clean|trash|kill|shutdown|shred|unlink|del|flush|expunge|nuke|mkfs)$/i;
export const forbidden = (text: string) => text.replace(/^--/, '').split(/[-_.=]/).some(part =>
  protectedSurface.test(part) || interpreter.test(part) || execution.test(part) || destructive.test(part));

export function allowedBinary(identity: ReviewedIdentity): boolean {
  const { canonicalPath, selectedPath, sha256 } = identity;
  if ([canonicalPath, selectedPath].some(path => forbidden(basename(path)) || /\.(?:bat|cmd|ps1)$/i.test(path) || /[\p{Cc}\p{Cf}]/u.test(path))) return false;
  // Include aliases, hard links and renamed copies of configured, managed and PATH installations.
  for (const path of new Set([getGogBinPath(), getManagedGogBinPath(), ...getPathGogCandidates(), process.execPath])) {
    if (!path) continue;
    try {
      const target = realpathSync.native(path);
      if (target === canonicalPath || (statSync(target).size === statSync(canonicalPath).size &&
          matchesExecutable({ canonicalPath: target, selectedPath: path, sha256 }))) return false;
    } catch { /* No such installation. */ }
  }
  return true;
}

export function allowedEntry(entry: ManifestEntry): boolean {
  if (forbidden(entry.name) || !entry.cmd.every(token => /^[a-z][a-z0-9-]*$/.test(token) && !forbidden(token) && !/^format(?:-|$)/.test(token))) return false;
  // Only output formatting literals in fixedFlags. No arbitrary option values,
  // response files, or extra subcommands disguised as fixed flags.
  if (!/^(?:|--json|--jsonl|--format(?:=| )(?:json|jsonl|text))$/.test(entry.fixedFlags.join(' '))) return false;
  return Object.entries(entry.args).every(([key, arg]) => !arg.executorOnly && !forbidden(key) &&
    (!arg.flag || (/^--[a-z][a-z0-9-]*$/.test(arg.flag) && !forbidden(arg.flag) && arg.flag !== '--output')));
}

/** Eligibility only. Never grants persistence without the separate signed user attestation. */
export function boundedRead(entry: ManifestEntry): boolean {
  return allowedEntry(entry) && entry.risk === 'read' && entry.cmd.length === 1 &&
    entry.name === entry.cmd[0] && /^(?:list|get|show|search|lookup|status|history|chats|read|count)$/.test(entry.name) &&
    Object.values(entry.args).every(arg => {
      if (arg.flag && !/^--(?:id|chat-id|limit|count|query|name|format|json|offset)$/.test(arg.flag)) return false;
      if (arg.type === 'boolean') return arg.flag === '--json';
      if (arg.type === 'string') return !!arg.enum || (arg.length?.maxLength ?? Infinity) <= 512;
      return arg.type === 'integer' && (arg.range?.min ?? -1) >= 0 && (arg.range?.max ?? Infinity) <= 1000;
    });
}

/** Compiler handles ordering, not input validation. Never coerce or drop unknown keys. */
export function invocation(tool: CompiledTool, raw: unknown): string[] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const props = tool.inputSchema.properties;
  const input: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(props, key)) return;
    const schema = props[key]!;
    if (schema.type === 'string') {
      if (typeof value !== 'string' || value.length > Math.min(2048, schema.maxLength ?? Infinity) ||
          value.length < (schema.minLength ?? 0) || (schema.enum && !schema.enum.includes(value)) ||
          /^\s*[-@]/.test(value) || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) || containsCredential(value)) return;
    } else if (schema.type === 'boolean') {
      if (typeof value !== 'boolean') return;
    } else if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value)) ||
        value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) return;
    input[key] = value;
  }
  const result = buildArgv(tool, input);
  if ('argv' in result && Buffer.byteLength(JSON.stringify(result.argv)) <= 4096) return result.argv;
  return;
}
