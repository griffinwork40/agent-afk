/**
 * Tool allowlists for forked children, plus the by-name read-only skill set.
 *
 * Import these through `./nesting.js`, which re-exports them.
 *
 * @module agent/tools/nesting.allowlists
 */

import { AWARENESS_TOOL_NAMES } from '../awareness/index.js';
import { WORKSPACE_CHILD_TOOL_NAMES } from '../workspace/index.js';
import { BUILTIN_TOOL_NAMES } from './schemas.js';

// 'compose' is intentionally excluded from child allowed tools. Compose nodes
// are task workers — if they could use the compose tool they could spawn nested
// DAGs, leading to unbounded fan-out and recursive orchestration. Do NOT add
// 'compose' here without a depth-limit mechanism similar to DEFAULT_MAX_NESTING_DEPTH.
//
// Awareness tools (`get_runtime_state`) are critical for children — the tool's
// description explicitly invites callers to use it "when uncertain about your
// current nesting depth". Source of truth: `agent/awareness/tool.ts`.
//
// 'memory_search' is included because READ_ONLY_PHASE_TOOLS (src/agent/tool-category.ts:175)
// — the most restricted role in the system (mint's spec/research/plan phases) — already trusts
// it ("read-only by construction"). Excluding memory_search for general sub-agents while
// allowing it in the more restricted role is incoherent.
//
// 'memory_update' is NOW included so sub-agents can persist non-volatile findings (target:
// "fact") across sessions. Writing to target:"hot" (HOT.md, injected into every future
// session's system prompt) is the only dangerous write — its blast radius is too large for
// unsupervised children. That specific call is blocked at runtime by the
// `createChildMemoryHotBlockHook` PreToolUse hook registered in default-hook-registry.ts, so
// the schema can be present without opening the hot-write path.
//
// 'procedure_write' is deliberately NOT included: there is no analogous safe subset — a
// procedure is either written or not. Per-skill opt-in remains the intended route.
//
// desktop_* tools are deliberately excluded (integration-risk I1): desktop tools
// drive the pointer and keyboard of the host machine. A forked child that can call
// desktop_screenshot shares the same physical display as its parent and any other
// sibling — there is no per-child isolation. Any delegation of desktop capability
// must be explicit and single-owner. The host-wide exclusive ownership lock (Tranche 2)
// will enforce the single-owner invariant; for now, exclusion from children is the
// conservative safe default. `desktop_*` tools start with 'desktop_' and are
// identified by that prefix so future input tools are excluded automatically.
export const CHILD_ALLOWED_TOOLS = [
  ...BUILTIN_TOOL_NAMES.filter((t) => !t.startsWith('desktop_')),
  ...AWARENESS_TOOL_NAMES,
  'memory_search',
  'memory_update',
  ...WORKSPACE_CHILD_TOOL_NAMES,
  'agent',
  'skill',
  'state_get',
  'state_query',
];

// Recon allowlist for a READ-ONLY skill's forked child. This is the tool half
// of read-only-skill enforcement (the bash half is the dispatcher's
// `readOnlyBash` gate). A read-only skill (e.g. `ground-state`) is pure
// pre-flight reconnaissance: it reads files, greps, lists, scrapes, recalls
// memory, runs read-only bash (git status/log/diff for dirty-tree detection),
// and fans out surveyors via `agent`/`skill`. It must NOT mutate the repo — so
// `write_file` and `edit_file` are excluded entirely, and `bash` is admitted
// only behind the mutating-command guard.
//
// Excluded vs CHILD_ALLOWED_TOOLS: write_file, edit_file (file mutation),
// config_set (mutates ~/.afk/config — config_get IS included for recon reads),
// send_telegram (side-effecting notification), browser_* (stateful automation
// that can submit forms / mutate remote state),
// ask_question (operator-prompt tool with no recon role), and
// all schedule tools (create/list/get_history/cancel — scheduling is a
// mutation of daemon state). `bash` IS included (read-only recon needs it) and
// is gated by classifyBashCommand in the dispatcher. `agent`/`skill` ARE
// included so the surveyor fan-out the SKILL.md prescribes still works.
//
// `workspace_publish` IS included for the same reason READ_ONLY_PHASE_TOOLS
// (tool-category.ts) admits it: the shared workspace is EPHEMERAL per-root-session
// in-memory state, closed with the session — unlike memory_update, nothing it
// records survives the run or reaches disk. A recon skill's whole job is
// gathering findings for the surveyors it fans out, so denying the publish would
// leave its `agent`/`skill` children unable to see what it already discovered
// while the tool still appeared in their schema (provider-schemas.ts registers it
// for every session). Read-only means "does not mutate the repo", not "cannot
// talk to its own siblings".
export const RECON_ALLOWED_TOOLS: readonly string[] = [
  'read_file',
  'glob',
  'grep',
  'list_directory',
  // config_get is a masked read of ~/.afk/config — recon may inspect config but
  // config_set (write) is deliberately excluded, mirroring READ_ONLY_PHASE_TOOLS.
  'config_get',
  'bash',
  'web_scrape',
  ...AWARENESS_TOOL_NAMES,
  'memory_search',
  // Ephemeral per-session workspace publish + query — see this block's header note.
  // workspace_subscribe excluded: recon children have no SubagentHandle delivery buffer.
  'workspace_publish',
  'workspace_query',
  'agent',
  'skill',
  // State store reads — read-only by construction, no repo mutation.
  // Same rationale as memory_search inclusion above.
  'state_get', 'state_query',
  'artifact_get', 'artifact_list', 'artifact_read',
];

// Skills treated as read-only by NAME, independent of their SKILL.md
// frontmatter. Keying on name (not just the `read-only:` frontmatter flag)
// protects users running ANY copy of the SKILL.md — including a bundled or
// vendored copy whose frontmatter has not been (or cannot be) edited. A skill
// is enforced read-only when `frontmatter.readOnly === true` OR its name is in
// this set. Initially contains only `ground-state` (the proven offender: it
// made 22 edit_file + 27 bash calls in one session despite "never edits files"
// prose). Add a name here only for skills that are genuinely read-only recon.
export const DEFAULT_READ_ONLY_SKILLS: ReadonlySet<string> = new Set(['ground-state']);
/**
 * Executor-backed tools a compose node can never run: buildComposeNodeProvider
 * omits subagentExecutor/skillExecutor (leaf invariant below), so these are
 * removed from every compose node's tool surface, named or not (#3579).
 * `compose` itself is not in CHILD_ALLOWED_TOOLS, so it needs no entry.
 */
export const COMPOSE_LEAF_STRIPPED_TOOLS: ReadonlySet<string> = new Set(['agent', 'skill']);
