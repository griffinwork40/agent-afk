/**
 * Disk-based skill scanner.
 *
 * Discovers SKILL.md files under a given directory, parses their YAML
 * frontmatter, and registers each as a skill.
 *
 * Execution mode follows the SKILL.md `context:` frontmatter field, with the
 * same default as plugin skills (skill-executor.ts): in-context **load**
 * unless the author explicitly opts into `context: fork`.
 *   - default / `context: load` → the SKILL.md body is returned as the tool
 *     result and the CURRENT agent carries it out with its existing tools
 *     (progressive disclosure; `${SKILL_ROOT}` expanded in-place). No fork.
 *   - `context: fork` → the handler dispatches a subagent with the SKILL.md
 *     body as the system prompt and the user's input as the first message
 *     (delegation; isolated child context).
 *
 * Two scopes use this scanner:
 *   - **User-scope** (`~/.afk/skills/`) — global user skills.
 *   - **Project-scope** (`<cwd>/.afk/skills/`) — per-project skills,
 *     auto-discovered from the working directory.
 *
 * On bare-name collision with an already-registered skill, the new skill
 * gets registered under the namespaced fallback `<origin>:<name>` (e.g.
 * `user:mint`, `project:lint`) — the earlier registrant wins the bare
 * name, but the later one stays reachable.
 *
 * Frontmatter parsing, flag harvesting, and body extraction are delegated
 * to `src/utils/skill-md.ts` so the user surface stays in
 * lockstep with the plugin surface.
 */

import { forkConfigGate } from '../agent/tools/nesting.can-use-tool.js';
import { readdirSync, readFileSync } from 'fs';
import { errorMessage, isEnoent } from '../utils/errors.js';
import { join } from 'path';
import { getSkillsDir } from '../paths.js';
import {
  getSkill,
  registerSkill,
  SKILL_CATEGORIES,
  type SkillCategory,
  type SkillExecutionContext,
  type SkillMetadata,
} from './index.js';
import { harvestFlagsFromSkillMd, parseSkillMd } from '../utils/skill-md.js';
import { SubagentManager } from '../agent/subagent.js';
import { resolveChildModel, defaultTierModelFallback } from '../agent/subagent/resolve-child-model.js';
import { substituteSkillArgs } from '../agent/tools/skill-executor/arg-substitution.js';
import type { IAgentSession } from '../agent/types.js';

interface ParsedSkillMd {
  name: string;
  description: string;
  argumentHint?: string;
  whenToUse?: string;
  flags?: readonly string[];
  body: string;
  /** Absolute path of the skill's root directory (e.g. `~/.afk/skills/<name>/`). */
  dir: string;
  /**
   * Execution mode from the `context:` frontmatter field. Only the three
   * well-known values are accepted; anything else (typo, omitted) is left
   * `undefined` and treated as the default (load) by the registrant.
   */
  context?: 'inline' | 'fork' | 'load';
  /** Job-to-be-done category authored in frontmatter. Passed through verbatim. */
  category?: string;
  /**
   * When `true`, exclude from the model-facing manifest (Claude Code parity).
   * Parsed from `disable-model-invocation: true` in SKILL.md frontmatter.
   */
  disableModelInvocation?: boolean;
  /**
   * Alternative names for this skill, parsed from `aliases:` frontmatter.
   * Forwarded to `SkillMetadata.aliases` so the alias registry is populated
   * on registration.
   */
  aliases?: readonly string[];
}

/**
 * Validate a skill name against the agentskills.io v1 spec.
 *
 * Spec requirements:
 *   - 1–64 characters
 *   - Only lowercase a-z, 0-9, and hyphens
 *   - No leading or trailing hyphen
 *   - No consecutive hyphens
 *   - Must equal the parent directory name (checked separately by the caller)
 *
 * @returns `{ valid: true }` on success, or `{ valid: false, reason: string }` on failure.
 */
export function validateSkillName(
  name: string,
  dirname: string,
): { valid: true } | { valid: false; reason: string } {
  if (name.length === 0 || name.length > 64) {
    return { valid: false, reason: `name must be 1–64 characters, got ${name.length}` };
  }
  // Spec regex: lowercase a-z0-9 segments joined by single hyphens.
  // Equivalent: ^[a-z0-9]+(-[a-z0-9]+)*$
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    return {
      valid: false,
      reason: `name "${name}" does not match spec pattern ^[a-z0-9]+(-[a-z0-9]+)*$ ` +
        `(only lowercase a-z0-9 and hyphens, no leading/trailing/consecutive hyphens)`,
    };
  }
  if (name !== dirname) {
    return {
      valid: false,
      reason: `name field "${name}" does not match parent directory name "${dirname}"`,
    };
  }
  return { valid: true };
}

/** Maximum description length per agentskills.io v1 spec. */
const MAX_DESCRIPTION_LENGTH = 1024;

function parseUserSkillMd(content: string, dirname: string): ParsedSkillMd | null {
  const parsed = parseSkillMd(content);
  if (!parsed.frontmatter) return null;

  const name = parsed.frontmatter['name'];
  const description = parsed.frontmatter['description'];
  const body = parsed.body.trim();
  if (!name || !description || body.length === 0) return null;

  // Validate name against agentskills.io v1 spec before accepting the skill.
  const nameValidation = validateSkillName(name, dirname);
  if (!nameValidation.valid) {
    process.stderr.write(`[afk] skipping skill ${dirname}: ${nameValidation.reason}\n`);
    return null;
  }

  // Validate description length per spec (max 1024 chars).
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    process.stderr.write(
      `[afk] skipping skill ${dirname}: description exceeds ${MAX_DESCRIPTION_LENGTH} characters ` +
        `(got ${description.length})\n`,
    );
    return null;
  }

  const argumentHint = parsed.frontmatter['argument-hint'] ?? parsed.frontmatter['argumentHint'];
  const whenToUse = parsed.frontmatter['when-to-use'] ?? parsed.frontmatter['whenToUse'] ?? parsed.frontmatter['when_to_use'];
  const flags = harvestFlagsFromSkillMd(content);

  const out: ParsedSkillMd = { name, description, body, dir: '' };
  if (argumentHint && argumentHint.length > 0) out.argumentHint = argumentHint;
  if (whenToUse && whenToUse.length > 0) out.whenToUse = whenToUse;
  if (flags.length > 0) out.flags = flags;
  // Only accept the three well-known modes; an unknown value (typo) falls
  // through to the default (load) rather than silently mis-routing.
  const rawContext = parsed.frontmatter['context'];
  if (rawContext === 'inline' || rawContext === 'fork' || rawContext === 'load') {
    out.context = rawContext;
  }
  // category is passed through verbatim — no validation, no inference.
  const rawCategory = parsed.frontmatter['category'];
  if (rawCategory && rawCategory.length > 0) out.category = rawCategory;
  // Claude Code parity: `disable-model-invocation: true` hides this skill from
  // the model-facing manifest while keeping it slash-invocable.
  const rawDMI = parsed.frontmatter['disable-model-invocation'];
  if (rawDMI === 'true') out.disableModelInvocation = true;
  // Aliases: comma-separated or YAML flow-sequence inline value from frontmatter.
  const rawAliases = parsed.frontmatter['aliases'];
  if (rawAliases && rawAliases.length > 0) {
    // Strip surrounding brackets for flow-sequence form `[verify, check]`.
    const stripped = rawAliases.trim().replace(/^\[|\]$/g, '');
    const aliases = stripped
      .split(',')
      .map((a) => a.trim().replace(/^["']|["']$/g, ''))
      .filter((a) => a.length > 0);
    if (aliases.length > 0) out.aliases = aliases;
  }
  return out;
}

function makeUserSkillHandler(parsed: ParsedSkillMd): SkillMetadata['handler'] {
  return async (
    input: unknown,
    parentSession?: IAgentSession,
    ctx?: SkillExecutionContext,
  ) => {
    const resolvedSubagentModel = resolveChildModel({
      defaultSubagentModel: ctx?.defaultSubagentModel,
      defaultModel: ctx?.defaultModel,
    }, { withSource: true });
    const subagentModel = resolvedSubagentModel.model;
    const modelFallback = defaultTierModelFallback(resolvedSubagentModel, ctx?.defaultModel);

    // Invariant: the anchor is ALWAYS sent, args or not — mirrors
    // fork-dispatch.ts's runForkedSkillToResult. Naming the skill removes the
    // "which skill?" ambiguity; sending it unconditionally stops args from
    // REPLACING it, which left the fork with only a task brief it could satisfy
    // by re-dispatching the skill it already was.
    const anchor = `You are now executing the ${parsed.name} skill. Its instructions are in your system prompt. Start the work directly with your tools; do not call the \`skill\` tool for ${parsed.name}.`;
    const userMessage =
      typeof input === 'string' && input.length > 0 ? `${anchor}\n\nSkill arguments:\n${input}` : anchor;

    const manager = new SubagentManager({
      parentAbortSignal: parentSession?.abortSignal,
      // Forward the parent session's working directory so the forked child
      // runs in the right project directory, not the server's process.cwd().
      // On surfaces where the two are the same (REPL, daemon, CLI) this has
      // no visible effect. On `afk acp` a GUI client names the session
      // directory independently of the server launch directory, so this is
      // load-bearing. See SkillExecutionContext.sessionCwd.
      //
      // Read-scope note (#547): passing cwd here confines the fork's write
      // scope to the session directory. The read scope remains open (no
      // parentReadRoots seeded) so an arbitrary user SKILL.md can still read
      // outside the worktree (e.g. its own ~/.afk/skills/<name> dir) — the
      // child ⊇ parent read-scope invariant (#544/#547) is already satisfied
      // for any parent because read scope is not narrowed.
      // A handler invoked directly (no executor-built context) still has the
      // parent session's own cwd, as the /mint phases use; fall back to it.
      ...((ctx?.sessionCwd ?? parentSession?.cwd) !== undefined
        ? { cwd: (ctx?.sessionCwd ?? parentSession?.cwd) as string }
        : {}),
      // Forward the parent's witness writer (when ctx supplies one) so this
      // user-skill's forked sub-agent inherits it and its tool activity —
      // including any permission-denials a restricted user SKILL.md produces —
      // lands in the parent trace. See skills/index.ts SkillExecutionContext.traceWriter.
      ...(ctx?.traceWriter !== undefined ? { traceWriter: ctx.traceWriter } : {}),
      // Workspace READ channel: threaded for the same reason as traceWriter, and
      // unaffected by the read-scope note above — the store is ephemeral
      // per-session state with no path semantics, so it cannot narrow this
      // read-open fork. It gives the user skill's sub-agent the
      // sibling-findings preamble (injectWorkspacePreamble) instead of only the
      // ability to publish into a store it cannot read. See skills/index.ts
      // SkillExecutionContext.workspaceStore.
      ...(ctx?.workspaceStore !== undefined ? { workspaceStore: ctx.workspaceStore } : {}),
      // Delegation budget: forwarded so user-skill forks count against the
      // same tree-wide counters as agent-tool / compose / DAG paths. See #1899.
      ...(ctx?.delegationBudget !== undefined ? { delegationBudget: ctx.delegationBudget } : {}),
    });

    // `parentId: ctx.callId` (when present) anchors the synthesized
    // `Agent(<label>)` entry under THIS skill's tool-lane entry both in the
    // live overlay and in the committed scrollback block. See
    // skills/index.ts SkillExecutionContext.callId — without it the
    // subagent unparents to root the moment its Done block commits.
    const skillCallId = ctx?.callId;
    // SKILL_ROOT is injected here so shell commands in the user SKILL.md
    // body — e.g. `python3 "${SKILL_ROOT}/scripts/foo.py"` — resolve to the
    // skill's actual install path. Mirrors the PLUGIN_ROOT injection in
    // src/agent/tools/skill-executor.ts:599-612 for plugin skills.
    const handle = await manager.forkSubagent({
      parent: {
        sessionId: parentSession?.sessionId,
        getInputStreamRef: parentSession?.getInputStreamRef?.bind(parentSession),
        abortSignal: parentSession?.abortSignal,
      },
      config: {
        model: subagentModel,
        // Invariant: $ARGUMENT/$ARGUMENTS/$N placeholders are substituted before
        // the fork is configured, matching the plugin fork path
        // (fork-dispatch.ts) and the load paths. Args are ALSO carried on the
        // child's user message above; that is deliberate and symmetric with
        // plugins — the message anchors "which skill and what was asked", while
        // the body placeholder lets an author position the args precisely.
        // Without this, a user- or project-authored SKILL.md using `context:
        // fork` received its own placeholders verbatim while an identical
        // plugin-authored skill got them expanded.
        systemPrompt: substituteSkillArgs(parsed.body, typeof input === 'string' ? input : undefined),
        env: { SKILL_ROOT: parsed.dir },
        // Invariant: like the plugin/registry dispatch paths in
        // skill-executor.ts, a user-authored skill is dispatched AS a specific
        // skill. isSkillDispatch strips the SLASH_COMMAND_ROUTING_PROMPT (which
        // is written for the main session and references <command-name> tags
        // this sub-agent never receives) and the ask_question escape hatch, so
        // the sub-agent engages its SKILL.md body instead of asking the
        // operator "which skill?".
        isSkillDispatch: true,
        // Suppresses this skill's own entry in the fork's manifest — without it
        // the fork can read its own catalogue entry and re-dispatch itself.
        // Bare name is safe: skill-bridge's `endsWith(':<name>')` filter covers `user:<name>` / `project:<name>` aliases (#744).
        skillDispatchName: parsed.name,
        // Surface approval gate (ctx.childGate); absent => no key.
        ...forkConfigGate(ctx?.childGate, `user-skill-${parsed.name}`),
      },
      idPrefix: `user-skill-${parsed.name}`,
      agentType: `user-skill-${parsed.name}`,
      ...(skillCallId ? { parentId: skillCallId } : {}),
      ...(modelFallback !== undefined ? { modelFallback } : {}),
    });

    const result = await handle.runToResult(userMessage);
    return result;
  };
}

/**
 * Pick the registry key for a scanned skill: bare name when free,
 * `<origin>:<name>` when an already-registered skill of a *different* origin
 * occupies the bare slot. A same-origin re-scan is idempotent — Map.set
 * overwrites — so we reuse the bare name and avoid the duplicate-entry
 * problem that arises when collectSkillEntries() is called multiple times
 * (e.g. once per manifest/schema build after the CLI slash-command path
 * already ran a scan at startup).
 */
function resolveSkillKey(name: string, origin: SkillScanOrigin): string {
  try {
    const existing = getSkill(name);
    // Only escalate to a namespaced key when the bare slot is held by a
    // *different* origin. A same-origin re-scan is idempotent (Map.set
    // overwrites), so we can safely reuse the bare name.
    // Note: vendored builtins have `origin === undefined`, which is never
    // equal to 'user' or 'project', so the escalation still fires correctly
    // for builtin collisions.
    if (existing.origin === origin) return name;
    return `${origin}:${name}`;
  } catch {
    return name;
  }
}

/**
 * Scan a directory for SKILL.md files and register each as a skill.
 * Returns the count of skills discovered. Idempotent for same-origin
 * re-scans: resolveSkillKey() reuses the bare name when the existing
 * registry entry shares the same origin, so repeated calls do not
 * produce duplicate namespaced aliases (e.g. both `foo` and `user:foo`).
 */
/**
 * Origin tag for a disk skill scan. `'user'` / `'project'` are the native
 * scopes; `imported:<binary>` marks skills live-read from a trusted source
 * binary (Claude Code, Codex) opted into via `importFrom`. Native scopes are
 * scanned first so they win bare-name collisions; an imported skill of the
 * same name falls back to `imported:<binary>:<name>`.
 */
export type SkillScanOrigin = 'user' | 'project' | `imported:${string}`;

export function scanSkillsFromDir(
  dir: string,
  origin: SkillScanOrigin,
): number {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // A missing skills dir is the common case (most users have none), so stay
    // silent on ENOENT. Surface only unexpected failures (EACCES, broken
    // symlink) so a misconfigured dir doesn't vanish without a trace — mirrors
    // the `[afk] skipping skill …` signal in parseUserSkillMd.
    if (!isEnoent(err)) {
      process.stderr.write(`[afk] skipping skills dir ${dir}: ${errorMessage(err)}\n`);
    }
    return 0;
  }

  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) {
      continue;
    }

    let content;
    try {
      content = readFileSync(join(dir, entry.name, 'SKILL.md'), 'utf-8');
    } catch (err) {
      // ENOENT just means the subdirectory carries no SKILL.md (not a skill),
      // so skip quietly. Surface permission/symlink failures so a present-but-
      // unreadable skill leaves a trace instead of silently disappearing.
      if (!isEnoent(err)) {
        process.stderr.write(`[afk] skipping skill ${entry.name}: ${errorMessage(err)}\n`);
      }
      continue;
    }

    const parsed = parseUserSkillMd(content, entry.name);
    if (!parsed) continue;
    // Populate the on-disk directory path now that we know the entry name.
    parsed.dir = join(dir, entry.name);

    const registryKey = resolveSkillKey(parsed.name, origin);
    const meta: SkillMetadata = {
      name: registryKey,
      description: parsed.description,
      handler: makeUserSkillHandler(parsed),
      origin,
    };
    if (parsed.argumentHint) meta.argumentHint = parsed.argumentHint;
    if (parsed.whenToUse) meta.whenToUse = parsed.whenToUse;
    if (parsed.flags && parsed.flags.length > 0) meta.flags = parsed.flags;
    if (parsed.disableModelInvocation) meta.disableModelInvocation = true;
    if (parsed.aliases && parsed.aliases.length > 0) meta.aliases = parsed.aliases;
    // Narrow the raw frontmatter string to the SkillCategory union. OOV values
    // are dropped (undefined) — the listing's F1 clamping only helps at render
    // time; rejecting here keeps the registry clean.
    if (parsed.category && (SKILL_CATEGORIES as readonly string[]).includes(parsed.category)) {
      meta.category = parsed.category as SkillCategory;
    }
    // Default to in-context LOAD; fork only when `context: fork` is explicit
    // (symmetric with the plugin-skill default in skill-executor.ts). In load
    // mode we set `context: 'load'` + `loadBody` so the executor's load path
    // returns the body to the current agent instead of invoking the (forking)
    // handler. In fork mode we leave `context` unset so the registry executor
    // falls through to the handler, which forks via makeUserSkillHandler — the
    // disk-skill body is NOT at the built-in prompts/system.md path the
    // executor's own fork branch expects, so we must keep using the handler.
    if (parsed.context !== 'fork') {
      meta.context = 'load';
      // SKILL_ROOT is expanded in-place here, not via subagent env, because
      // load mode runs in the CURRENT agent. Mirrors the PLUGIN_ROOT expansion
      // in skill-executor.ts's plugin load path.
      meta.loadBody = parsed.body.replace(/\$\{?SKILL_ROOT\}?/g, () => parsed.dir);
    }
    registerSkill(meta);
    count++;
  }

  return count;
}

/**
 * Scan `~/.afk/skills/` for SKILL.md files and register each as a skill.
 * Convenience wrapper around {@link scanSkillsFromDir}.
 */
export function scanAndRegisterUserSkills(): number {
  return scanSkillsFromDir(getSkillsDir(), 'user');
}
