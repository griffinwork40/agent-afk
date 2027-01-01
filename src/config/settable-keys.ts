/**
 * Sensitivity-tiered allowlist + validators for self-service config mutation.
 *
 * This module is the single source of truth for *what* the config-mutation
 * engine (`src/config/mutate.ts`), the `afk config` CLI, and the `config_set`
 * agent tool are permitted to change, and how each value is validated/coerced.
 *
 * Three tiers (see plan `.afk/plans/agent-config-self-editing.md`):
 *   - agent  — non-secret behavioural knobs the agent may set autonomously.
 *   - human  — secrets + identity/prompt/hooks; CLI-only, behind an explicit
 *              opt-in gate, never settable by the agent tool.
 *   - (none) — inherited/process env vars + unknown keys are never written.
 *
 * Validators here intentionally do NOT reuse the loader's inline guards in
 * `src/cli/config.ts` — that logic is entangled with model-slot parsing and
 * git-flag-injection guards and is not cleanly extractable. The engine only
 * ever mutates ONE key at a time, so a focused per-key validator is both
 * sufficient and lower-risk than refactoring the central loader.
 *
 * @module config/settable-keys
 */

import { getEnvVarMeta, type EnvVarMeta } from './env.js';
import { coerceSlotBindingInput, type ModelSlotBinding } from '../agent/session/model-slots.js';
import { coerceCronValue } from './settable-keys.cron.js';

// ── Env-var classification ───────────────────────────────────────────────────

/**
 * Env vars that are process-inherited or runtime-derived, NOT afk configuration.
 * Writing these into afk.env would be meaningless or actively harmful (e.g.
 * pinning PATH/HOME), so the mutation tooling refuses them for every caller.
 */
export const INHERITED_ENV_KEYS: ReadonlySet<string> = new Set([
  'HOME',
  'PATH',
  'SHELL',
  'PAGER',
  'NODE_ENV',
  'CI',
  'VITEST',
  'DEBUG',
  'FORCE_COLOR',
  'NO_COLOR',
  'AGENT_SURFACE',
  'AFK_SESSION_ID',
  'NO_UPDATE_NOTIFIER',
  'SCRIPT',
  'ASCIINEMA_REC',
  // Windows OS-owned vars that feed the security-sensitive WSL prefix check in
  // resolve-shell.ts (buildWslPrefixes / isWslBash). Persisting any of these
  // would let an agent corrupt the WSL-shim filter or force the MSYSTEM
  // fast-path, both of which are attacker-controlled outcomes.  Must remain
  // non-config.
  'SystemRoot',
  'MSYSTEM',
  'LOCALAPPDATA',
  // macOS: set by the OS to the launching app's bundle id (real-Chrome probe hint).
  '__CFBundleIdentifier',
]);

/**
 * Non-secret env vars that nonetheless control identity, safety, capability,
 * autonomous-run behaviour, request routing, or where the agent's own state
 * lives. They are NOT credentials (the `secret` tier doesn't cover them), but
 * the agent must not set them on its own config: they are the env twins of the
 * human-tier afk.config.json keys (`systemPrompt`, `daemon.*`,
 * `telegram.notify.*`, `interactive.worktree*`) plus endpoint, state-location,
 * and tier-gate controls. The `afk config` CLI (human surface) opts past this
 * gate; the `config_set` agent tool never does. Mirrors the `human` config tier.
 *
 * Every `*_BASE_URL` is additionally protected by a suffix rule in
 * `classifyEnvKey`: an endpoint redirect carries the paired (separately-secret)
 * API key and the full conversation to wherever it points.
 */
export const PROTECTED_ENV_KEYS: ReadonlySet<string> = new Set([
  // Endpoint redirection (also matched by the *_BASE_URL suffix rule).
  'AFK_MODEL_SMALL_BASE_URL',
  'AFK_MODEL_MEDIUM_BASE_URL',
  'AFK_MODEL_LARGE_BASE_URL',
  'AFK_LOCAL_BASE_URL',
  'AFK_OPENAI_BASE_URL',
  // Identity / system-prompt overlay (highest-priority; env twin of human-tier `systemPrompt`).
  'AFK_SYSTEM_PROMPT',
  // Autonomous-run control — env twins of human-tier `daemon.*` config keys.
  'AFK_DAEMON_TASK',
  'AFK_DAEMON_TASK_ID',
  'AFK_DAEMON_CWD',
  'AFK_DAEMON_HOST',
  // Browser navigation guardrail + alternate-config path.
  'AFK_BROWSER_ALLOWED_DOMAINS',
  'AFK_BROWSER_BLOCKED_DOMAINS',
  'AFK_BROWSER_CONFIG',
  // Desktop computer-use capability gate + per-app consent lists.
  // The agent must not be able to enable desktop tools on its own or
  // modify the app allow/block lists — these are operator-only decisions.
  'AFK_DESKTOP_ENABLED',
  // Capability / tier gates the agent must not flip on itself.
  'AFK_ALLOW_PROJECT_MCP',
  'AFK_INTERNAL',
  // Worktree git-ref fields — env twins of human-tier `interactive.worktree*` (git-flag sensitive).
  'AFK_WORKTREE_BASE',
  'AFK_WORKTREE_BRANCH_PREFIX',
  // Worktree quit-time keep/remove policy — env twin of human-tier `interactive.worktreeOnExit`
  // (governs destructive teardown of the agent's own workspace; see that key's comment).
  'AFK_WORKTREE_ON_EXIT',
  // Telegram routing + allowlist — who may drive the bot, where notifications go
  // (env twins of human-tier `telegram.notify.*` / `telegram.tagOnlyChats`).
  'AFK_TELEGRAM_ALLOWED_CHAT_IDS',
  'AFK_TELEGRAM_TAG_ONLY_CHAT_IDS',
  'AFK_TELEGRAM_NOTIFY_MODE',
  'AFK_TELEGRAM_PRIMARY_CHAT_ID',
  // Prompt-experiment gating — lets the agent enroll itself in a treatment arm
  // or activate an experiment by name; human-gated to keep the gate trustworthy.
  'AFK_PROMPT_EXPERIMENT',
  'AFK_PROMPT_EXPERIMENT_ARM',
  // State / credential-tree relocation — where AFK's own config, state, memory,
  // or Telegram auth is read from and written to.
  'AFK_HOME',
  'AFK_STATE_DIR',
  'AFK_FRAMEWORK_DIR',
  'TELEGRAM_DATA_DIR',
  'AFK_TELEGRAM_CWD',
  // Global-chat relay endpoint -- agent must not redirect messages to an
  // attacker-controlled relay (same rationale as the *_BASE_URL suffix rule:
  // an endpoint redirect carries the full conversation to wherever it points).
  'AFK_GLOBAL_CHAT_URL',
  // Env twins of human-tier `autoCompact.*`: the agent must not disable its own compaction.
  'AFK_AUTO_COMPACT',
  'AFK_AUTO_COMPACT_THRESHOLD',
]);

export type EnvKeyClass = 'settable' | 'secret' | 'protected' | 'non-config' | 'unknown';

/**
 * Classify an env-var name for mutation purposes.
 *   - unknown    — not in ENV_REGISTRY (typo / not a real afk var)
 *   - non-config — inherited/process var (PATH, HOME, …)
 *   - secret     — credential-bearing (`secret: true`); human-gated
 *   - protected  — non-secret control (prompt/daemon/browser/endpoint/state/
 *                  tier gate); human-gated, agent refused (PROTECTED_ENV_KEYS)
 *   - settable   — non-secret behavioural knob; agent may set
 */
export function classifyEnvKey(name: string): EnvKeyClass {
  const meta = getEnvVarMeta(name);
  if (!meta) return 'unknown';
  if (INHERITED_ENV_KEYS.has(name)) return 'non-config';
  if (meta.secret) return 'secret';
  // Endpoint redirects are categorically credential/data-exfiltration vectors,
  // so every `*_BASE_URL` is protected even if a new one is added later.
  if (PROTECTED_ENV_KEYS.has(name) || name.endsWith('_BASE_URL')) return 'protected';
  return 'settable';
}

export type CoerceResult = { ok: true; value: string } | { ok: false; error: string };

// ── Shared coercion primitives ──────────────────────────────────────────────
//
// coerceEnvValue and coerceConfigValue each run their own boolean/number
// type-coercion switch, and the two had drifted into two independent
// implementations of the same underlying checks. The literal SETS are
// identical (env validates against one flat list; config validates against
// a true-list and a false-list that together cover exactly the same
// literals) — only the shape of the accepted input and the returned value
// differ per caller. Factored here so both call the same literal sets;
// a future accepted-literal change is made once, not independently at each
// call site (which is how they drifted apart in the first place).

/** Recognized boolean literal spellings, lowercased — the union both callers accept. */
const BOOLEAN_TRUE_LITERALS: readonly string[] = ['true', '1', 'yes', 'on'];
const BOOLEAN_FALSE_LITERALS: readonly string[] = ['false', '0', 'no', 'off'];

/**
 * Parse a boolean literal (case-insensitive, trimmed) against the given
 * true/false literal sets. Returns undefined — not an error — if `raw`
 * matches neither, so each caller can shape its own error message.
 */
function parseBooleanLiteral(
  raw: string,
  trueLiterals: readonly string[] = BOOLEAN_TRUE_LITERALS,
  falseLiterals: readonly string[] = BOOLEAN_FALSE_LITERALS,
): boolean | undefined {
  const v = raw.trim().toLowerCase();
  if (trueLiterals.includes(v)) return true;
  if (falseLiterals.includes(v)) return false;
  return undefined;
}

/**
 * Parse `raw` (already a number, or a string to parse) into a finite
 * number. Returns undefined — not an error — for anything that is not a
 * finite number (NaN, Infinity, non-numeric strings), so each caller can
 * shape its own error message.
 */
function parseFiniteNumber(raw: string | number): number | undefined {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Validate + normalise a raw string value for an env var against its declared
 * registry type. afk.env stores everything as strings, so the returned `value`
 * is always a string — but we reject values that cannot be the declared type
 * (e.g. `abc` for a `number` var) before they are persisted.
 */
export function coerceEnvValue(meta: EnvVarMeta, raw: string): CoerceResult {
  if (raw.includes('\n')) {
    return { ok: false, error: `value for ${meta.name} must not contain newlines` };
  }
  switch (meta.type) {
    case 'number': {
      if (parseFiniteNumber(raw) === undefined) {
        return { ok: false, error: `${meta.name} expects a number, got ${JSON.stringify(raw)}` };
      }
      return { ok: true, value: raw.trim() };
    }
    case 'boolean': {
      const v = raw.trim().toLowerCase();
      if (parseBooleanLiteral(v) === undefined) {
        return {
          ok: false,
          error: `${meta.name} expects a boolean (true/false/1/0/yes/no/on/off), got ${JSON.stringify(raw)}`,
        };
      }
      return { ok: true, value: v };
    }
    case 'json': {
      try {
        JSON.parse(raw);
      } catch {
        return { ok: false, error: `${meta.name} expects valid JSON` };
      }
      return { ok: true, value: raw };
    }
    case 'string':
    default:
      return { ok: true, value: raw };
  }
}

// ── Config-key (afk.config.json) classification + validation ──────────────────

export type ConfigKeyTier = 'agent' | 'human';
export type ConfigKeyType = 'string' | 'number' | 'boolean' | 'enum' | 'cron' | 'number-array' | 'string-array' | 'model-slot' | 'object';

export interface ConfigKeySpec {
  /** Dotted path, e.g. `models.large` or `telegram.notify.mode`. */
  readonly path: string;
  readonly tier: ConfigKeyTier;
  readonly type: ConfigKeyType;
  readonly enumValues?: readonly string[];
  /**
   * Optional alias map for enum normalization. When a raw value matches a key
   * in this map, `coerceConfigValue` returns the mapped canonical value instead
   * of the raw one. The raw alias must also appear in `enumValues` so the
   * membership check passes before normalization runs.
   *
   * Example: `{ unrestricted: 'bypassPermissions' }` lets a user type
   * `afk config set permissionMode unrestricted` and have the canonical
   * `'bypassPermissions'` written to disk.
   */
  readonly enumNormalize?: Readonly<Record<string, string>>;
  /** For numeric keys: clamp the accepted range (and require integer). */
  readonly clamp?: { readonly min: number; readonly max: number; readonly integer?: boolean };
  readonly description: string;
}

/**
 * Every config key this tooling may touch. Anything not listed is rejected as
 * `unknown` — defence against typo'd or unsupported paths silently writing junk.
 *
 * Deliberately NOT agent-settable (human tier): `systemPrompt` (the agent
 * rewriting its own prompt is recursive-risk), `hooks` (could disable safety
 * hooks), `importFrom` (a trust grant), `daemon.*` (controls autonomous runs),
 * the worktree git-ref fields (CLI-flag-injection sensitive), `telegram.notify.*`
 * (redirecting outbound notifications is an exfiltration vector), `updatePolicy`
 * (auto self-update is autonomous-code scope-widening), and `permissionMode`
 * (the agent flipping itself to bypassPermissions is privilege escalation).
 */
export const CONFIG_KEY_SPECS: readonly ConfigKeySpec[] = [
  { path: 'model', tier: 'agent', type: 'string', description: 'Default model id / alias.' },
  { path: 'models.local', tier: 'agent', type: 'model-slot', description: 'Local-tier model id (OpenAI-compatible shim: Ollama, LM Studio, vLLM, MLX). Accepts a bare id string or a { id, provider, name } object (provider: anthropic | openai | chatgpt-oauth | xai | xai-oauth — chatgpt is accepted shorthand; baseUrl/apiKey are human-gated: set them via the AFK_MODEL_<TIER>_BASE_URL / _API_KEY env vars, not here).' },
  { path: 'models.small', tier: 'agent', type: 'model-slot', description: 'Small-tier model id. Accepts a bare id string or a { id, provider, name } object (provider: anthropic | openai | chatgpt-oauth | xai | xai-oauth — chatgpt is accepted shorthand; baseUrl/apiKey are human-gated: set them via the AFK_MODEL_<TIER>_BASE_URL / _API_KEY env vars, not here).' },
  { path: 'models.medium', tier: 'agent', type: 'model-slot', description: 'Medium-tier model id. Accepts a bare id string or a { id, provider, name } object (provider: anthropic | openai | chatgpt-oauth | xai | xai-oauth — chatgpt is accepted shorthand; baseUrl/apiKey are human-gated: set them via the AFK_MODEL_<TIER>_BASE_URL / _API_KEY env vars, not here).' },
  { path: 'models.large', tier: 'agent', type: 'model-slot', description: 'Large-tier model id. Accepts a bare id string or a { id, provider, name } object (provider: anthropic | openai | chatgpt-oauth | xai | xai-oauth — chatgpt is accepted shorthand; baseUrl/apiKey are human-gated: set them via the AFK_MODEL_<TIER>_BASE_URL / _API_KEY env vars, not here).' },
  { path: 'models.subagent', tier: 'agent', type: 'model-slot', description: 'Default model for dispatched subagents. When set, overrides the medium tier fallback for agent/skill/compose forks. Accepts a bare id string or a { id, provider, name } object. Use with AFK_MODEL_SUBAGENT_BASE_URL / _API_KEY env vars to route subagent inference to a different provider (Together, Fireworks, Groq, self-hosted vLLM).' },
  { path: 'models.fallback', tier: 'agent', type: 'model-slot', description: 'Fallback model for the main session: the model it switches to automatically when the primary model hits a usage limit, exhausted credit, or a rejected model id before anything was sent for the turn. One model; sticky for the rest of the session. Accepts an alias (sonnet), a tier name (local, small, medium, large, subagent; the tier\'s per-slot provider/credentials apply), or a model id. Unset = no automatic fallback.' },
  { path: 'maxTokens', tier: 'agent', type: 'number', clamp: { min: 1, max: 1_000_000, integer: true }, description: 'Deprecated and inert: not read by the generation path. Use AFK_MAX_OUTPUT_TOKENS or --max-output-tokens to cap per-response output.' },
  { path: 'temperature', tier: 'agent', type: 'number', clamp: { min: 0, max: 2 }, description: 'Sampling temperature.' },
  { path: 'autoRouting.interactive', tier: 'agent', type: 'boolean', description: 'Auto-route model in the REPL.' },
  { path: 'autoRouting.chat', tier: 'agent', type: 'boolean', description: 'Auto-route model for chat.' },
  { path: 'autoRouting.telegram', tier: 'agent', type: 'boolean', description: 'Auto-route model for Telegram.' },
  { path: 'telegram.notify.mode', tier: 'human', type: 'enum', enumValues: ['primary', 'broadcast', 'custom'], description: 'Telegram notify routing mode (human-tier: notification-redirect vector).' },
  { path: 'telegram.notify.primaryChatId', tier: 'human', type: 'number', clamp: { min: -1e15, max: 1e15, integer: true }, description: 'Primary Telegram chat id (human-tier: notification-redirect vector).' },
  { path: 'telegram.notify.targets', tier: 'human', type: 'number-array', description: 'Custom Telegram target chat ids (human-tier: notification-redirect vector).' },
  { path: 'telegram.tagOnlyChats', tier: 'human', type: 'number-array', description: 'Chat ids where the bot answers only when addressed (reply to the bot, @mention, or text_mention resolving to the bot). Human-tier: it governs which chats the bot will respond in — a message-routing / who-can-drive-the-bot control, same class as the allowlist and telegram.notify.*. Requires Telegram privacy mode OFF for the bot to matter in groups.' },
  { path: 'enforceDoneEvidence', tier: 'human', type: 'boolean', description: 'Opt-in terminal-state enforcement gate, active in every permission mode: a turn that self-certifies "Done" with no corroborating evidence (a successful file write/edit or executed command) gets a framework correction injected into the next turn, which must substantiate or downgrade the claim (issue #237). Human-tier: a self-honesty check the agent must not be able to disable on its own config.' },
  { path: 'fileCheckpoints', tier: 'human', type: 'boolean', description: 'Per-turn file checkpoints behind /rewind → files/both in the interactive REPL and Telegram (#4271); default on, false opts out. Human-tier: it disables the operator\'s undo of agent file edits, which the agent must not be able to switch off on its own config.' },
  { path: 'interactive.worktreeAutoname', tier: 'agent', type: 'boolean', description: 'Auto-name worktrees.' },
  { path: 'interactive.suggestGhost', tier: 'agent', type: 'boolean', description: 'Ghost-text suggestions in the REPL.' },
  { path: 'interactive.liveNarration', tier: 'agent', type: 'boolean', description: 'Live one-line narration of long REPL turns (default on; false disables).' },
  { path: 'interactive.mouseNav', tier: 'agent', type: 'boolean', description: 'Opt-in mouse click-to-position in the REPL (default: false). When true, left-clicking in the input line moves the cursor to that grapheme position. Tradeoff: mouse reporting takes over native text selection and the scroll wheel; holding Shift (or Option on macOS) usually restores native selection. Mouse reporting is always disabled on exit, crash, signal, and suspend.' },
  { path: 'interactive.thinkingUi', tier: 'agent', type: 'enum', enumValues: ['summary', 'live', 'digest', 'off'], description: 'Default REPL thinking-display mode.' },
  { path: 'theme', tier: 'agent', type: 'enum', enumValues: ['dark', 'light', 'umber', 'auto'], description: 'TUI color palette (dark | light | umber | auto). Display-only; auto detects a light/dark background from the terminal and falls back to dark. umber matches the Umber terminal and is dark-only, so auto never selects it.' },
  { path: 'updatePolicy', tier: 'human', type: 'enum', enumValues: ['notify', 'auto', 'off'], description: 'Self-update policy (human-tier: auto self-update is scope-widening).' },
  { path: 'tools.usageAwareness', tier: 'agent', type: 'boolean', description: 'Whether the model sees subscription usage info (vitals, fan-out notice, get_runtime_state). Default: true.' },
  { path: 'autoCompact.enabled', tier: 'human', type: 'boolean', description: 'Automatic context compaction for top-level sessions (REPL, chat, Telegram, daemon, web, ACP). Default true; false disables. Env override: AFK_AUTO_COMPACT.' },
  { path: 'autoCompact.threshold', tier: 'human', type: 'number', clamp: { min: 0.01, max: 0.99 }, description: 'Fraction (exclusive 0-1) of the model compaction budget left after the session fixed footprint (system prompt, tools) at which top-level sessions auto-compact. Default 0.45; still capped at the model safe output-headroom limit. Env override: AFK_AUTO_COMPACT_THRESHOLD.' },
  { path: 'autoResumeOnUsageLimit', tier: 'agent', type: 'boolean', description: 'Auto-resume after a usage-limit pause.' },
  { path: 'bgSummaries', tier: 'agent', type: 'boolean', description: 'Background summarisation.' },
  { path: 'maxSummaryCallsPerSession', tier: 'agent', type: 'number', clamp: { min: 1, max: 500, integer: true }, description: 'Cap on summary calls per session.' },

  // Human-only (CLI with --allow gate; agent tool refuses).
  { path: 'systemPrompt', tier: 'human', type: 'string', description: 'Operator system-prompt overlay.' },
  // Session permission mode. Default for new installs (when unset) is
  // bypassPermissions — path containment + the approval prompt OFF. Human-tier:
  // the agent must NOT be able to escalate its own permissions (set bypass) via
  // config_set; only the human CLI (`afk config set permissionMode <mode>`) can.
  { path: 'permissionMode', tier: 'human', type: 'enum', enumValues: ['plan', 'bypassPermissions', 'unrestricted'], enumNormalize: { unrestricted: 'bypassPermissions' }, description: 'Session permission mode for afk chat/interactive (human-tier: privilege-escalation vector). Unset → unrestricted (new-install default). "unrestricted" is the user-facing name for bypassPermissions; it is normalized to "bypassPermissions" on write.' },
  // enableShellHooks is the TRUST GATE that activates shell hooks at load time
  // (config-loader userGlobalEnabled). Even though the agent cannot define `hooks`,
  // it must not be able to flip the activation gate on its own config — human-only.
  { path: 'enableShellHooks', tier: 'human', type: 'boolean', description: 'Enable shell hooks (trust gate).' },
  // enablePluginHooks is the TRUST GATE that activates Claude Code
  // plugin-contributed hooks (<plugin>/hooks/hooks.json). It executes
  // third-party plugin code, so — like enableShellHooks — the agent must not be
  // able to flip it on its own config; human-only, and independent of the
  // enableShellHooks gate.
  { path: 'enablePluginHooks', tier: 'human', type: 'boolean', description: 'Enable Claude Code plugin-contributed hooks (trust gate for third-party plugin hooks.json; independent of enableShellHooks).' },
  { path: 'interactive.worktreeBranchPrefix', tier: 'human', type: 'string', description: 'Worktree branch prefix (git-flag sensitive).' },
  { path: 'interactive.worktreeBase', tier: 'human', type: 'string', description: 'Worktree base ref (git-flag sensitive).' },
  // Human-tier because this governs destructive teardown of the agent's own workspace.
  { path: 'interactive.worktreeOnExit', tier: 'human', type: 'enum', enumValues: ['ask', 'keep', 'remove'], description: 'Clean-worktree quit policy (ask | keep | remove).' },
  { path: 'daemon.task', tier: 'human', type: 'string', description: 'Daemon task prompt.' },
  { path: 'daemon.taskId', tier: 'human', type: 'string', description: 'Daemon task id.' },
  { path: 'daemon.verifyDone', tier: 'human', type: 'boolean', description: 'Daemon-surface "Done" verification gate (default: true): a cron-tick completion push whose response self-certifies "Done" with no corroborating evidence (a successful file write/edit or executed command) is relabelled "⚠️ Done (unverified)" with a caveat line. Set to false to disable. The daemon is single-turn-per-tick, so the only honest enforcement is relabelling the outgoing push rather than bouncing a next turn. Human-tier: a self-honesty check on the agent\'s own completion reporting — the agent must not be able to disable it on its own config.' },
  { path: 'daemon.worktreePrune.enabled', tier: 'human', type: 'boolean', description: 'Enable automatic worktree pruning (default: true when the daemon block exists). Human-tier: controls destructive cleanup of agent workspaces.' },
  { path: 'daemon.worktreePrune.cron', tier: 'human', type: 'cron', description: 'Cron schedule for worktree pruning (default: "0 4 * * *" — daily at 4 AM). Human-tier: controls daemon scheduling.' },
  { path: 'daemon.worktreePrune.maxAgeDaysClean', tier: 'human', type: 'number', clamp: { min: 1, max: 365, integer: true }, description: 'Maximum age in days before clean worktrees are swept (default: 14). Human-tier: controls destructive cleanup thresholds.' },
  { path: 'daemon.worktreePrune.maxAgeDaysDirty', tier: 'human', type: 'number', clamp: { min: 1, max: 365, integer: true }, description: 'Maximum age in days before dirty worktrees are swept (default: 30). Human-tier: controls destructive cleanup thresholds.' },
  { path: 'daemon.worktreePrune.scope', tier: 'human', type: 'enum', enumValues: ['all', 'interactive', 'diagnose'], description: 'Which worktree owner-types to sweep (default: "all"). Human-tier: controls scope of destructive cleanup.' },
  { path: 'daemon.toolHealth.enabled', tier: 'human', type: 'boolean', description: 'Enable periodic tool-health checks (default: true when the daemon block exists). Human-tier: controls daemon builtin scheduling.' },
  { path: 'daemon.toolHealth.cron', tier: 'human', type: 'cron', description: 'Cron schedule for tool-health checks (default: "17 * * * *" — hourly at :17). Human-tier: controls daemon scheduling.' },
  // Human-tier: only the user may grant a plugin access to additional env vars.
  // A plugin manifest must never be able to grant itself access — only the
  // user\'s config counts. The agent tool must not be able to set this key either,
  // because that would let an agent expand its own hook subprocesses\' env access.
  // Value shape: Record<pluginName, string[]> — see issue #2459.
  { path: 'pluginHookEnv', tier: 'human', type: 'object', description: 'Per-plugin hook env allowlist: maps plugin name → array of env-var names forwarded to that plugin\'s hook subprocesses. Human-tier: only the user controls which secrets reach plugin hooks.' },
  // Human-tier: disabling a plugin hook is an operator decision — mirroring
  // pluginHookEnv which is also human-tier. The agent must not be able to
  // silence third-party hooks on its own config.
  // Value shape: Record<pluginName, string[]> where each string is
  // "<Event>" or "<Event>:<matcher>" — see issue #2816.
  { path: 'disabledPluginHooks', tier: 'human', type: 'object', description: 'Per-plugin hook disable list: maps plugin name (from plugin.json) → array of "<Event>" or "<Event>:<matcher>" specifiers to suppress. Human-tier: disabling a hook is an operator decision the agent must not reverse.' },
  // Human-tier: hiding a skill from the model is an operator decision the agent
  // must not be able to reverse on its own config. Accepts bare skill names
  // (e.g. "forge") and plugin-qualified names (e.g. "awa-dev:qualify"). Each
  // entry is matched the same way `excludeName` suffix-matches — bare "name"
  // matches both "name" and "<plugin>:name".
  { path: 'skills.hidden', tier: 'human', type: 'string-array', description: 'Skill names to hide from the model-facing manifest while keeping them slash-invocable (human-tier: an operator configuration the agent must not reverse). Accepts bare names (e.g. "forge") and plugin-qualified names (e.g. "awa-dev:qualify"). Matches both exact name and any "<plugin>:<name>" suffix.' },
];

const CONFIG_KEY_BY_PATH = new Map(CONFIG_KEY_SPECS.map((s) => [s.path, s]));

export function getConfigKeySpec(path: string): ConfigKeySpec | undefined {
  return CONFIG_KEY_BY_PATH.get(path);
}

export type ConfigKeyClass = 'agent' | 'human' | 'unknown';

export function classifyConfigKey(path: string): ConfigKeyClass {
  const spec = CONFIG_KEY_BY_PATH.get(path);
  return spec ? spec.tier : 'unknown';
}

export type ConfigCoerceResult =
  | { ok: true; value: string | number | boolean | number[] | string[] | ModelSlotBinding | Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validate + coerce a value for a config key. Accepts either an already-typed
 * value (from the agent tool's JSON schema) or a raw string (from the CLI),
 * and returns the canonical typed value to store in afk.config.json.
 */
export function coerceConfigValue(spec: ConfigKeySpec, raw: unknown): ConfigCoerceResult {
  switch (spec.type) {
    case 'boolean': {
      if (typeof raw === 'boolean') return { ok: true, value: raw };
      if (typeof raw === 'string') {
        const parsed = parseBooleanLiteral(raw);
        if (parsed !== undefined) return { ok: true, value: parsed };
      }
      return { ok: false, error: `${spec.path} expects a boolean` };
    }
    case 'number': {
      const n = typeof raw === 'number' || typeof raw === 'string' ? parseFiniteNumber(raw) : undefined;
      if (n === undefined) return { ok: false, error: `${spec.path} expects a number` };
      if (spec.clamp) {
        if (spec.clamp.integer && !Number.isInteger(n)) {
          return { ok: false, error: `${spec.path} expects an integer` };
        }
        const clamped = Math.min(spec.clamp.max, Math.max(spec.clamp.min, n));
        return { ok: true, value: clamped };
      }
      return { ok: true, value: n };
    }
    case 'enum': {
      if (typeof raw === 'string' && spec.enumValues?.includes(raw)) {
        const normalized = spec.enumNormalize?.[raw] ?? raw;
        return { ok: true, value: normalized };
      }
      return { ok: false, error: `${spec.path} expects one of: ${spec.enumValues?.join(', ')}` };
    }
    case 'number-array': {
      let arr: unknown[];
      if (Array.isArray(raw)) arr = raw;
      else if (typeof raw === 'string') {
        arr = raw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          .map((s) => Number(s));
      } else {
        return { ok: false, error: `${spec.path} expects an array of numbers` };
      }
      const nums: number[] = [];
      for (const el of arr) {
        const n = typeof el === 'number' ? el : Number(el);
        if (!Number.isFinite(n)) return { ok: false, error: `${spec.path} contains a non-number` };
        nums.push(n);
      }
      return { ok: true, value: nums };
    }
    case 'string-array': {
      let arr: unknown[];
      if (Array.isArray(raw)) arr = raw;
      else if (typeof raw === 'string') {
        arr = raw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
      } else {
        return { ok: false, error: `${spec.path} expects an array of strings` };
      }
      const strs: string[] = [];
      for (const el of arr) {
        if (typeof el !== 'string') return { ok: false, error: `${spec.path} contains a non-string` };
        strs.push(el);
      }
      return { ok: true, value: strs };
    }
    case 'model-slot': {
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.length === 0) return { ok: false, error: `${spec.path} must not be empty` };
        // A string that looks like a JSON object (starts with '{') was likely
        // produced by a caller that serialized the binding object to a string
        // instead of passing it as an object. Parse it and validate through the
        // same coerceSlotBindingInput path as a real object value — this ensures
        // the human-gated baseUrl/apiKey restrictions still apply.
        if (trimmed.startsWith('{')) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            return {
              ok: false,
              error: `${spec.path}: value looks like a JSON object but could not be parsed — pass a bare model id string or a real object, not a JSON-encoded string`,
            };
          }
          const res = coerceSlotBindingInput(parsed);
          if (!res.ok) return { ok: false, error: `${spec.path}: ${res.error}` };
          return { ok: true, value: res.value };
        }
        return { ok: true, value: trimmed };
      }
      const res = coerceSlotBindingInput(raw);
      if (!res.ok) return { ok: false, error: `${spec.path}: ${res.error}` };
      return { ok: true, value: res.value };
    }
    case 'cron':
      return coerceCronValue(spec.path, raw);
    case 'object': {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return { ok: false, error: `${spec.path} expects an object (Record<string, …>)` };
      }
      return { ok: true, value: raw as Record<string, unknown> };
    }
    case 'string':
    default: {
      if (typeof raw !== 'string') return { ok: false, error: `${spec.path} expects a string` };
      if (raw.trim().length === 0) return { ok: false, error: `${spec.path} must not be empty` };
      return { ok: true, value: raw };
    }
  }
}

// ── Dotted-path object helpers ────────────────────────────────────────────────

type Json = Record<string, unknown>;

/** Read a value at a dotted path; returns undefined if any segment is missing. */
export function getAtPath(obj: Json, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Json)[seg];
  }
  return cur;
}

/** Set a value at a dotted path, creating intermediate objects as needed. */
export function setAtPath(obj: Json, path: string, value: unknown): void {
  const segs = path.split('.');
  let cur: Json = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const next = cur[seg];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      cur[seg] = {};
    }
    cur = cur[seg] as Json;
  }
  cur[segs[segs.length - 1]!] = value;
}

/**
 * Delete the leaf at a dotted path. Prunes any parent objects left empty by the
 * deletion so the persisted file does not accumulate `{}` husks. Returns true
 * if a value was actually removed.
 */
export function unsetAtPath(obj: Json, path: string): boolean {
  const segs = path.split('.');
  // Walk to each ancestor, tracking the chain so we can prune upward.
  const chain: Json[] = [obj];
  let cur: Json = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const next = cur[seg];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return false;
    cur = next as Json;
    chain.push(cur);
  }
  const leaf = segs[segs.length - 1]!;
  if (!(leaf in cur)) return false;
  delete cur[leaf];
  // Prune empties from the leaf's parent upward.
  for (let i = chain.length - 1; i >= 1; i--) {
    const node = chain[i]!;
    if (Object.keys(node).length === 0) {
      const parentKey = segs[i - 1]!;
      delete chain[i - 1]![parentKey];
    } else {
      break;
    }
  }
  return true;
}
