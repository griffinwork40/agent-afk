/**
 * Validation of untrusted model-proposed entries. A candidate is accepted only
 * when it is a valid v1 entry for exactly the probed command path and every
 * flag, literal and enum value it references was observed in that command's
 * own structured help. Invented flags are rejected, never repaired.
 *
 * @module agent/tools/cli-import/discovery/model-assist
 */

import type { ArgDef, ManifestEntry, RiskLevel } from '../manifest/index.js';
import { SCHEMA_VERSION, validateManifest } from '../manifest/index.js';
import type { ObservedTokens } from './parse-help.js';
import { entryName, riskAtLeast } from './propose.js';

export type ModelValidation = { ok: true; entry: ManifestEntry } | { ok: false; reasons: string[] };

export interface ModelValidationContext {
  readonly path: readonly string[];
  readonly observed: ObservedTokens;
  /** Minimum risk the candidate must declare (local classification, or 'write' if unknown). */
  readonly riskFloor: RiskLevel;
  /** Trusted description from the parent page; replaces the model's prose when present. */
  readonly listedDescription: string;
  /** Trusted per-flag descriptions from the Options section. */
  readonly optionDescriptions: ReadonlyMap<string, string>;
}

export function validateModelEntry(candidate: unknown, ctx: ModelValidationContext): ModelValidation {
  const wrapped = validateManifest({
    schemaVersion: SCHEMA_VERSION,
    namespace: 'candidate',
    displayName: 'candidate',
    description: 'candidate',
    entries: [candidate],
  });
  if (!wrapped.ok) return { ok: false, reasons: wrapped.errors.map(e => `invalid v1 entry: ${e}`) };
  const entry = wrapped.manifest.entries[0];
  if (!entry) return { ok: false, reasons: ['no entry'] };
  const reasons = tokenReasons(entry, ctx);
  if (reasons.length > 0) return { ok: false, reasons };
  return { ok: true, entry: withTrustedProse(entry, ctx) };
}

function tokenReasons(entry: ManifestEntry, ctx: ModelValidationContext): string[] {
  const reasons: string[] = [];
  const { flags, words, placeholders } = ctx.observed;
  if (entry.name !== entryName(ctx.path)) reasons.push(`name '${entry.name}' must be '${entryName(ctx.path)}'`);
  if (entry.cmd.join(' ') !== ctx.path.join(' ')) reasons.push(`cmd '${entry.cmd.join(' ')}' does not match probed path`);
  if (!riskAtLeast(entry.risk, ctx.riskFloor)) reasons.push(`risk '${entry.risk}' is below required '${ctx.riskFloor}'`);
  for (const token of entry.fixedFlags) {
    const [flag, value] = token.startsWith('--') ? splitEq(token) : [null, token];
    if (flag !== null && !flags.has(flag)) reasons.push(`invented fixed flag '${flag}'`);
    if (value !== null && !words.has(value.toLowerCase())) reasons.push(`unobserved fixed value '${value}'`);
  }
  let positionals = 0;
  for (const [key, def] of Object.entries(entry.args)) {
    reasons.push(...argReasons(key, def, flags, words));
    if (def.positional !== undefined) positionals++;
  }
  if (positionals > placeholders) reasons.push(`${positionals} positionals proposed but ${placeholders} documented`);
  return reasons;
}

function argReasons(key: string, def: ArgDef, flags: ReadonlySet<string>, words: ReadonlySet<string>): string[] {
  const reasons: string[] = [];
  if (def.executorOnly) reasons.push(`arg '${key}': executorOnly is not allowed in discovery proposals`);
  if (def.flag !== undefined && !flags.has(def.flag)) reasons.push(`arg '${key}': invented flag '${def.flag}'`);
  for (const v of def.enum ?? []) if (!words.has(v.toLowerCase())) reasons.push(`arg '${key}': unobserved enum value '${v}'`);
  return reasons;
}

function splitEq(token: string): [string, string | null] {
  const i = token.indexOf('=');
  return i < 0 ? [token, null] : [token.slice(0, i), token.slice(i + 1)];
}

/** Model prose is untrusted: replace it with documented text or drop it. */
function withTrustedProse(entry: ManifestEntry, ctx: ModelValidationContext): ManifestEntry {
  const args: Record<string, ArgDef> = {};
  for (const [key, def] of Object.entries(entry.args)) {
    const { description: _dropped, ...rest } = def;
    const doc = def.flag !== undefined ? ctx.optionDescriptions.get(def.flag) : undefined;
    args[key] = doc ? { ...rest, description: doc } : rest;
  }
  const description = ctx.listedDescription || `Run ${ctx.path.join(' ')}`;
  return { ...entry, description, displayName: ctx.path.join(' '), args };
}
