/**
 * Local, deterministic help-text parser. Recognises a deliberately small
 * layout: one `Usage:` line, an optional `Commands:` section and an optional
 * `Options:` section. Anything else is kept as free text or flagged as
 * unparsed so the proposer can quarantine it instead of guessing.
 *
 * @module agent/tools/cli-import/discovery/parse-help
 */

export interface HelpCommand { readonly name: string; readonly description: string }
export interface HelpOption { readonly flag: string; readonly value: string | null; readonly description: string }

export interface UsageFlag { readonly flag: string; readonly placeholder: string | null; readonly literal: string | null; readonly optional: boolean }
export interface UsagePositional { readonly name: string; readonly optional: boolean }

export interface ParsedUsage {
  readonly program: string;
  /** Tokens after the program name, before the first non-word token. */
  readonly words: readonly string[];
  readonly flags: readonly UsageFlag[];
  readonly positionals: readonly UsagePositional[];
  /** Tokens that matched no rule. Any entry makes the command ambiguous. */
  readonly unknown: readonly string[];
}

export interface ParsedHelp {
  readonly usages: readonly ParsedUsage[];
  readonly commands: readonly HelpCommand[];
  readonly options: readonly HelpOption[];
  readonly freeText: readonly string[];
  readonly unparsed: readonly string[];
}

const HEADER_RE = /^(usage|commands|subcommands|options|flags):\s*(.*)$/i;
const COMMAND_LINE_RE = /^\s+(\S+)(?:\s{2,}(\S.*))?$/;
const OPTION_LINE_RE = /^\s+(?:-[A-Za-z],\s*)?(--[a-z0-9][a-z0-9-]*)(?:[ =](<[a-z][a-z0-9-]*>|[A-Z][A-Z0-9_]*))?(?:\s{2,}(\S.*))?$/;
const PLACEHOLDER_RE = /^<([a-z][a-z0-9-]*)>$/;
const LONG_FLAG_RE = /^--[a-z0-9][a-z0-9-]*$/;
const LITERAL_RE = /^[a-z0-9][a-z0-9._-]*$/;
const WORD_RE = /^[a-z][a-z0-9-]*$/;
const GENERIC_RE = /^(?:<command>|<subcommand>|\[command\]|\[options\]|\[flags\]|<options>)$/;

type Section = 'commands' | 'options' | null;

export function parseHelp(text: string): ParsedHelp {
  const usages: ParsedUsage[] = [];
  const commands: HelpCommand[] = [];
  const options: HelpOption[] = [];
  const freeText: string[] = [];
  const unparsed: string[] = [];
  let section: Section = null;
  for (const line of text.split('\n')) {
    if (line.trim() === '') { section = null; continue; }
    const header = HEADER_RE.exec(line);
    if (header) {
      const kind = (header[1] ?? '').toLowerCase();
      if (kind === 'usage') { usages.push(parseUsage(header[2] ?? '')); section = null; }
      else section = kind === 'commands' || kind === 'subcommands' ? 'commands' : 'options';
      continue;
    }
    if (section !== null && /^\s/.test(line)) {
      if (!parseSectionLine(section, line, commands, options)) unparsed.push(line.trim());
      continue;
    }
    section = null;
    freeText.push(line.trim());
  }
  return { usages, commands, options, freeText, unparsed };
}

function parseSectionLine(section: 'commands' | 'options', line: string, commands: HelpCommand[], options: HelpOption[]): boolean {
  if (section === 'commands') {
    const m = COMMAND_LINE_RE.exec(line);
    if (!m) return false;
    commands.push({ name: m[1] ?? '', description: (m[2] ?? '').trim() });
    return true;
  }
  const m = OPTION_LINE_RE.exec(line);
  if (!m) return false;
  options.push({ flag: m[1] ?? '', value: m[2] ?? null, description: (m[3] ?? '').trim() });
  return true;
}

/** Parse the text after `Usage:`. Bracket depth marks optional tokens. */
export function parseUsage(rest: string): ParsedUsage {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  const program = tokens.shift() ?? '';
  const words: string[] = [];
  const flags: UsageFlag[] = [];
  const positionals: UsagePositional[] = [];
  const unknown: string[] = [];
  let depth = 0;
  let inWords = true;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i] ?? '';
    if (GENERIC_RE.test(raw)) { inWords = false; continue; }
    const opens = /^\[+/.exec(raw)?.[0].length ?? 0;
    const closes = /\]+$/.exec(raw)?.[0].length ?? 0;
    const token = raw.slice(opens, raw.length - closes);
    depth += opens;
    const optional = depth > 0;
    if (inWords && depth === 0 && WORD_RE.test(token)) words.push(token);
    else {
      inWords = false;
      const consumed = classifyToken(token, tokens[i + 1], optional, closes, flags, positionals, unknown);
      if (consumed) {
        const next = tokens[i + 1] ?? '';
        depth -= /\]+$/.exec(next)?.[0].length ?? 0;
        i++;
      }
    }
    depth = Math.max(0, depth - closes);
  }
  return { program, words, flags, positionals, unknown };
}

/** Returns true when the following token was consumed as the flag's value. */
function classifyToken(
  token: string, nextRaw: string | undefined, optional: boolean, closes: number,
  flags: UsageFlag[], positionals: UsagePositional[], unknown: string[],
): boolean {
  const placeholder = PLACEHOLDER_RE.exec(token);
  if (placeholder) { positionals.push({ name: placeholder[1] ?? '', optional }); return false; }
  if (!LONG_FLAG_RE.test(token)) { unknown.push(token); return false; }
  const next = closes === 0 && nextRaw !== undefined && !nextRaw.startsWith('[') ? nextRaw.replace(/\]+$/, '') : null;
  const nextPlaceholder = next !== null ? PLACEHOLDER_RE.exec(next) : null;
  if (nextPlaceholder) { flags.push({ flag: token, placeholder: nextPlaceholder[1] ?? '', literal: null, optional }); return true; }
  if (next !== null && LITERAL_RE.test(next)) { flags.push({ flag: token, placeholder: null, literal: next, optional }); return true; }
  flags.push({ flag: token, placeholder: null, literal: null, optional });
  return false;
}

export interface ObservedTokens {
  readonly flags: ReadonlySet<string>;
  /** Literal values from usage lines plus words from Options descriptions. */
  readonly words: ReadonlySet<string>;
  readonly placeholders: number;
}

/**
 * Tokens observed in the structured parts of one command's help page (Usage
 * lines and Options section only). Free text is deliberately ignored so that
 * injected prose cannot widen what a model proposal may reference.
 */
export function observedTokens(help: ParsedHelp): ObservedTokens {
  const flags = new Set<string>();
  const words = new Set<string>();
  let placeholders = 0;
  for (const u of help.usages) {
    for (const f of u.flags) { flags.add(f.flag); if (f.literal !== null) words.add(f.literal); }
    placeholders = Math.max(placeholders, u.positionals.length);
  }
  for (const o of help.options) {
    flags.add(o.flag);
    for (const w of o.description.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) ?? []) words.add(w);
  }
  return { flags, words, placeholders };
}
