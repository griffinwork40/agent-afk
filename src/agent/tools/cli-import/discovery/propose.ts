/**
 * Local proposer: turns one parsed leaf help page into a v1 manifest entry,
 * or a list of reasons to quarantine it. It never guesses: an unknown token,
 * unparsed line, unclassifiable risk or missing description quarantines.
 *
 * @module agent/tools/cli-import/discovery/propose
 */

import type { ArgDef, ManifestEntry, OutputMode, RiskLevel } from '../manifest/index.js';
import { MAX_DESCRIPTION_LEN, MAX_STRING_DEFAULT_LEN } from '../manifest/index.js';
import type { HelpOption, ParsedHelp, ParsedUsage } from './parse-help.js';

const SEND_RE = /\b(send|post|email|publish|reply|forward|message|notify|share|invite|tweet)\b/i;
const WRITE_RE = /\b(delete|remove|create|update|set|write|edit|add|rename|move|archive|import|install|upgrade|reset|clear|mark)\b/i;
const READ_RE = /\b(list|read|find|search|show|get|lookup|look up|view|print|count|browse|inspect|describe|status|history|chats)\b/i;
const ARG_KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
/** Conservative length bound for documented free-form string values. */
const STRING_BOUND = { minLength: 1, maxLength: MAX_STRING_DEFAULT_LEN } as const;
const RISK_ORDER: Record<RiskLevel, number> = { read: 0, write: 1, send: 2 };

export type LocalProposal =
  | { ok: true; entry: ManifestEntry }
  | { ok: false; reasons: string[]; risk: RiskLevel | null };

/** Advisory risk from the command path and its listed description. Null = unclassified. */
export function classifyRisk(path: readonly string[], description: string): RiskLevel | null {
  const text = `${path.join(' ')} ${description}`;
  if (SEND_RE.test(text)) return 'send';
  if (WRITE_RE.test(text)) return 'write';
  if (READ_RE.test(text)) return 'read';
  return null;
}

export function riskAtLeast(candidate: RiskLevel, floor: RiskLevel): boolean {
  return RISK_ORDER[candidate] >= RISK_ORDER[floor];
}

export function entryName(path: readonly string[]): string {
  return path.join('_').replace(/-/g, '_');
}

function displayName(path: readonly string[]): string {
  return path.map(p => p.charAt(0).toUpperCase() + p.slice(1).replace(/-/g, ' ')).join(' ');
}

function argKey(flag: string): string {
  return flag.replace(/^--/, '').replace(/-/g, '_');
}

function argFromOption(opt: HelpOption | undefined, required: boolean, flag: string): ArgDef {
  const desc = opt?.description ?? '';
  const range = /\binteger\b[^0-9]*(\d+)\s*-\s*(\d+)/i.exec(desc);
  const isInt = /\binteger\b/i.test(desc);
  const base: ArgDef = { type: isInt ? 'integer' : 'string', required, flag, ...(desc ? { description: desc.slice(0, MAX_DESCRIPTION_LEN) } : {}) };
  if (!isInt) return { ...base, length: STRING_BOUND };
  return range ? { ...base, range: { min: Number(range[1]), max: Number(range[2]) } } : base;
}

function outputModeFor(fixedFlags: readonly string[], help: ParsedHelp): OutputMode {
  const pairs = fixedFlags.join(' ');
  if (/--(format|output) json\b/.test(pairs) || /--(format|output)=json\b/.test(pairs)) return 'json';
  if (fixedFlags.includes('--json')) {
    const doc = help.options.find(o => o.flag === '--json')?.description ?? '';
    return /\blines?\b/i.test(doc) ? 'jsonl' : 'json';
  }
  return 'text';
}

function checkUsage(path: readonly string[], help: ParsedHelp): { usage: ParsedUsage | null; reasons: string[] } {
  const reasons: string[] = [];
  if (help.usages.length !== 1) reasons.push(`expected exactly one Usage line, found ${help.usages.length}`);
  if (help.commands.length > 0) reasons.push('page lists subcommands (not a leaf)');
  if (help.unparsed.length > 0) reasons.push(`unparsed help lines: ${help.unparsed.length}`);
  const usage = help.usages[0] ?? null;
  if (usage) {
    if (usage.words.join(' ') !== path.join(' ')) reasons.push(`usage path '${usage.words.join(' ')}' does not match probed path '${path.join(' ')}'`);
    if (usage.unknown.length > 0) reasons.push(`unrecognised usage tokens: ${usage.unknown.join(' ')}`);
  }
  return { usage, reasons };
}

/**
 * Build an entry from a leaf page. `listedDescription` is the description the
 * parent page gave this command (preferred over free text for the summary).
 */
export function proposeLocal(path: readonly string[], help: ParsedHelp, listedDescription: string): LocalProposal {
  const { usage, reasons } = checkUsage(path, help);
  const description = (listedDescription || help.freeText[0] || '').slice(0, MAX_DESCRIPTION_LEN);
  if (!description) reasons.push('no description documented');
  const risk = classifyRisk(path, description);
  if (!risk) reasons.push('risk could not be classified from documented text');
  if (!usage || reasons.length > 0 || !risk) return { ok: false, reasons, risk };

  const args: Record<string, ArgDef> = {};
  const fixedFlags: string[] = [];
  const optionByFlag = new Map(help.options.map(o => [o.flag, o]));
  const addArg = (key: string, def: ArgDef) => {
    if (!ARG_KEY_RE.test(key) || args[key]) reasons.push(`cannot derive a unique argument key '${key}'`);
    else args[key] = def;
  };
  for (const f of usage.flags) {
    if (f.literal !== null) {
      if (f.optional) reasons.push(`optional literal flag '${f.flag} ${f.literal}' is ambiguous`);
      else fixedFlags.push(f.flag, f.literal);
    } else if (f.placeholder !== null) addArg(argKey(f.flag), argFromOption(optionByFlag.get(f.flag), !f.optional, f.flag));
    else if (f.optional) addArg(argKey(f.flag), { type: 'boolean', required: false, flag: f.flag, ...descOf(optionByFlag.get(f.flag)) });
    else fixedFlags.push(f.flag);
  }
  const inUsage = new Set(usage.flags.map(f => f.flag));
  for (const opt of help.options) {
    if (inUsage.has(opt.flag) || opt.flag === '--help' || opt.flag === '--version') continue;
    if (opt.value === null) addArg(argKey(opt.flag), { type: 'boolean', required: false, flag: opt.flag, ...descOf(opt) });
    else addArg(argKey(opt.flag), argFromOption(opt, false, opt.flag));
  }
  usage.positionals.forEach((p, i) => addArg(p.name.replace(/-/g, '_'), { type: 'string', required: !p.optional, positional: i, length: STRING_BOUND }));
  if (reasons.length > 0) return { ok: false, reasons, risk };

  return {
    ok: true,
    entry: {
      name: entryName(path),
      displayName: displayName(path),
      description,
      cmd: [...path],
      risk,
      outputMode: outputModeFor(fixedFlags, help),
      fixedFlags,
      args,
    },
  };
}

function descOf(opt: HelpOption | undefined): { description?: string } {
  return opt?.description ? { description: opt.description.slice(0, MAX_DESCRIPTION_LEN) } : {};
}
