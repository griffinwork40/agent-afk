/**
 * /config and /doctor slash commands.
 *
 * /config — interactive settings menu on a TTY (browse + edit config keys via
 *   arrow keys), with a read-only `view` dump and a scriptable `set` fast-path
 *   that work on every surface. The interactive editor is composed from the
 *   existing overlay primitives (see render/config-menu.ts) — no new TUI stack.
 * /doctor — read-only system health checks (unchanged).
 *
 * Both remain non-destructive to session state and never call process.exit().
 * Output is written via ctx.out so it works identically on every surface (REPL,
 * Telegram, tests). The interactive menu additionally borrows the REPL's live
 * compositor via ctx.getCompositor(); non-TTY surfaces fall back to the dump.
 */

import { readDisabledToolsByTier } from '../../config/tools-disabled.js';
import { env } from '../../../config/env.js';
import { palette } from '../../palette.js';
import { divider, healthCheckRows, healthCheckSummary } from '../../render.js';
import { effectiveModelView } from '../../config/model-display.js';
import { resolveCliPermissionMode, loadConfig } from '../../config.js';
import { runDoctorChecks } from '../../commands/doctor-checks.js';
import { getConfigKeySpec } from '../../../config/settable-keys.js';
import { setConfigValue, RESTART_NOTE } from '../../../config/mutate.js';
import { runConfigMenu, overlaysFromCompositor, defaultIo } from '../../render/config-menu.js';
import { resolveConfigProvenance, shadowNote } from '../../config/provenance.js';
import { applyConfigLive, type LiveApplyHandle } from '../../config/live-apply.js';
import type { AgentModelInput } from '../../../agent/types.js';
import type { SlashCommand, SlashContext, Writer } from '../types.js';
import { errorMessage } from '../../../utils/errors.js';

/**
 * The running session's live-apply capability, in the shape `live-apply.ts`
 * expects. Mirrors what `/model` and `/theme` already do by hand
 * (info.ts:287-289, theme.ts:64-69) so `/config` applies a hot key the same way
 * the dedicated command would.
 */
function liveHandle(ctx: SlashContext): LiveApplyHandle {
  return {
    setModel: async (id) => {
      await ctx.session.current.setModel(id as AgentModelInput);
    },
    noteModel: (id) => {
      ctx.stats.model = id as AgentModelInput;
    },
    repaint: () => {
      ctx.ui.repaintStatusLine();
      ctx.getCompositor?.()?.repaint();
    },
  };
}

// ---------------------------------------------------------------------------
// /config — read-only view (shared by `/config view`, the non-TTY fallback,
// and unknown-argument handling)
// ---------------------------------------------------------------------------

/** Render the resolved-configuration dump (model, provider, keys, env vars). */
function renderConfigView(out: Writer): void {
  const modelView = effectiveModelView();
  const { model, provider } = modelView;

  const anthropicApiKey = env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN;
  const openaiKey = env.OPENAI_API_KEY || env.CODEX_API_KEY;
  const apiKey = provider === 'anthropic' ? anthropicApiKey : openaiKey;

  out.line();
  out.line(palette.bold('Configuration'));
  out.line(divider());

  out.line(`  model       ${palette.info(model)} ${palette.meta(`(${modelView.sourceLabel})`)}`);
  if (modelView.shadowNote) out.line(`              ${palette.warning(`⚠ ${modelView.shadowNote}`)}`);
  out.line(`  provider    ${palette.plan(provider)}`);

  if (provider === 'anthropic') {
    const keyStatus = apiKey
      ? palette.success('✓ set  (ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN)')
      : palette.warning('⚠ not set — subprocess falls back to OAuth / keychain');
    out.line(`  api key     ${keyStatus}`);
  } else {
    const openaiSource = env.OPENAI_API_KEY ? 'OPENAI_API_KEY' : 'CODEX_API_KEY';
    const keyStatus = apiKey
      ? palette.success(`✓ set  (${openaiSource})`)
      : palette.warning('⚠ not set — falling back to `codex login` state');
    out.line(`  api key     ${keyStatus}`);
  }

  out.line(
    `  thinking    ${env.AFK_THINKING ? palette.info(env.AFK_THINKING) : palette.dim('(unset — SDK default)')}`,
  );
  out.line(
    `  effort      ${env.AFK_EFFORT ? palette.info(env.AFK_EFFORT) : palette.dim('(unset — SDK default)')}`,
  );
  const permissionMode = resolveCliPermissionMode();
  out.line(
    `  perm mode   ${permissionMode === 'bypassPermissions'
      ? palette.warning(`${permissionMode} (unrestricted — containment off)`)
      : palette.info(`${permissionMode} (containment on)`)}`,
  );
  const toolsOff = [...new Set(readDisabledToolsByTier().flatMap((t) => t.entries))];
  out.line(`  tools off   ${toolsOff.length > 0 ? palette.warning(toolsOff.join(', ')) : palette.dim('(none)')}`);

  out.line();
  out.line(palette.bold('Environment variables'));
  out.line(divider());

  const envRows: Array<[string, string]> = [
    ['AFK_MODEL', env.AFK_MODEL ?? palette.dim('unset')],
    ['CLAUDE_MODEL', env.CLAUDE_MODEL ?? palette.dim('unset')],
    ['ANTHROPIC_API_KEY', env.ANTHROPIC_API_KEY ? palette.success('set') : palette.dim('unset')],
    ['CLAUDE_CODE_OAUTH_TOKEN', env.CLAUDE_CODE_OAUTH_TOKEN ? palette.success('set') : palette.dim('unset')],
    ['OPENAI_API_KEY', env.OPENAI_API_KEY ? palette.success('set') : palette.dim('unset')],
    ['CODEX_API_KEY', env.CODEX_API_KEY ? palette.success('set') : palette.dim('unset')],
    ['AFK_THINKING', env.AFK_THINKING ?? palette.dim('unset')],
    ['AFK_EFFORT', env.AFK_EFFORT ?? palette.dim('unset')],
  ];
  const keyWidth = Math.max(...envRows.map(([k]) => k.length)) + 2;
  for (const [k, v] of envRows) {
    out.line(`  ${palette.meta(k.padEnd(keyWidth))} ${v}`);
  }

  renderSystemPromptSection(out);
  out.line();
}

/**
 * Contract: report which operator overlay actually governs this session, and
 * which candidate files lost.
 *
 * The overlay resolves across three exclusive tiers (AFK_SYSTEM_PROMPT >
 * afk.config.json > AFK.md), so a populated AFK.md can be fully ignored with
 * no visible sign. This is the surface that makes that legible — the nearest
 * AFK analogue to "which memory files loaded". Read-only: `loadConfig()` is
 * memoized and side-effect-free after first call.
 */
function renderSystemPromptSection(out: Writer): void {
  const { systemPromptSource, shadowedAfkMdPaths } = loadConfig();

  out.line();
  out.line(palette.bold('System prompt overlay'));
  out.line(divider());

  out.line(
    `  source      ${systemPromptSource
      ? palette.info(systemPromptSource)
      : palette.dim('(none — framework base only)')}`,
  );

  if (shadowedAfkMdPaths !== undefined && shadowedAfkMdPaths.length > 0) {
    for (const path of shadowedAfkMdPaths) {
      out.line(`  ${palette.warning('⚠ shadowed')}  ${palette.dim(path)}`);
    }
    out.line(
      `              ${palette.dim('a higher-precedence tier supplied the overlay; this file was not loaded')}`,
    );
  }
}

// ---------------------------------------------------------------------------
// /config set <key> <value> — scriptable fast-path (agent-tier keys only)
// ---------------------------------------------------------------------------

/**
 * Handle `/config set <key> <value>`. Writes agent-tier config keys directly;
 * refuses human-tier keys (they require the interactive confirm or the CLI) and
 * unknown keys. Works on every surface (no compositor needed).
 */
async function handleConfigSet(ctx: SlashContext, rest: string): Promise<'continue'> {
  const trimmed = rest.trim();
  const sp = trimmed.indexOf(' ');
  if (sp === -1) {
    ctx.out.warn('Usage: /config set <key> <value>');
    return 'continue';
  }
  const path = trimmed.slice(0, sp).trim();
  const value = trimmed.slice(sp + 1).trim();

  const spec = getConfigKeySpec(path);
  if (!spec) {
    ctx.out.error(`Unknown config key: ${path}  (type /config to browse settings)`);
    return 'continue';
  }
  if (spec.tier === 'human') {
    ctx.out.warn(
      `${path} is human-tier — set it from the interactive menu (/config) or \`afk config set ${path} <value>\`.`,
    );
    return 'continue';
  }
  try {
    // Warn BEFORE the write too, not only after (the interactive menu shows
    // the same note in its edit header). The fast-path cannot abort a flagged
    // write, but the user still learns it is inert before it lands rather
    // than only after it has.
    const shadow = shadowNote(resolveConfigProvenance(path));
    if (shadow) ctx.out.warn(shadow);
    const r = setConfigValue(path, value);
    // Liveness is reported after the write and never downgrades it — the value
    // is on disk either way.
    const live = await applyConfigLive(path, value, liveHandle(ctx));
    ctx.out.success(
      `✓ set ${path} = ${String(r.value)} — ${live.applied ? live.note : RESTART_NOTE}`,
    );
    if (!live.applied && live.reason !== undefined) {
      ctx.out.warn(`saved, but not applied live: ${live.reason}`);
    }
    // A write that lands beneath a higher-precedence tier is inert. Repeat the
    // pre-write warning so the confirmation does not read as success alone.
    // (Computed once: a user-file write cannot change env/project shadowing.)
    if (shadow) ctx.out.warn(shadow);
  } catch (err) {
    ctx.out.error(errorMessage(err));
  }
  return 'continue';
}

// ---------------------------------------------------------------------------
// /config — command
// ---------------------------------------------------------------------------

const configCmd: SlashCommand = {
  name: '/config',
  summary: 'View or edit configuration — interactive settings menu on a TTY',
  usage: '/config [view | set <key> <value>]',
  hint: 'Browse and edit config mid-session in an arrow-key settings menu. Rows show the value the loader will actually use and name the tier it came from, so an env var or project-local afk.config.json that overrides your change is visible before you make it. `model` and `theme` apply immediately; other keys apply on the next restart. Same store as `afk config`.',
  async handler(ctx, args) {
    const a = args.trim();

    if (a === 'view') {
      renderConfigView(ctx.out);
      return 'continue';
    }
    if (a === 'set' || a.startsWith('set ')) {
      return await handleConfigSet(ctx, a === 'set' ? '' : a.slice(4));
    }
    if (a.length > 0 && a !== 'edit' && a !== 'menu') {
      ctx.out.warn(`Unknown argument: ${a}  (usage: /config [view | set <key> <value>])`);
      renderConfigView(ctx.out);
      return 'continue';
    }

    // Interactive menu (no args, or `edit`/`menu`). Requires a live compositor;
    // non-TTY surfaces (Telegram, daemon, tests) fall back to the read-only view.
    const compositor = ctx.getCompositor?.() ?? null;
    if (!compositor) {
      renderConfigView(ctx.out);
      ctx.out.line(
        palette.dim('  Interactive editing needs a TTY. Use `/config set <key> <value>` or `afk config`.'),
      );
      return 'continue';
    }

    // A malformed afk.config.json makes defaultIo().current (getConfigValue)
    // throw MalformedConfigError while the menu renders its key rows. The
    // normal config loader tolerates a bad file by warning and continuing
    // (config/json-tier.ts), and the `/config set` fast-path already catches
    // its own writes — mirror that tolerance here so a bad file degrades to the
    // read-only view with an actionable error instead of escaping dispatch()
    // (registry.ts) into the REPL loop, which has no catch and would tear the
    // session down.
    try {
      await runConfigMenu(overlaysFromCompositor(compositor), defaultIo(liveHandle(ctx)));
    } catch (err) {
      ctx.out.error(
        `Could not open the settings menu: ${errorMessage(err)}`,
      );
      ctx.out.line(palette.dim('  Showing the read-only view instead:'));
      renderConfigView(ctx.out);
    }
    return 'continue';
  },
};

// ---------------------------------------------------------------------------
// /doctor
// ---------------------------------------------------------------------------

const doctorCmd: SlashCommand = {
  name: '/doctor',
  summary: 'Run system health checks (API keys, directories, config file, Telegram)',
  hint: 'When something feels broken — API key missing, config file unreadable, Telegram bot unreachable. Same checks as `afk doctor` but surfaced mid-session without exiting.',
  async handler(ctx) {
    const { out } = ctx;

    out.line();
    out.line(palette.bold('System health checks'));
    out.line(divider());

    let checks: Awaited<ReturnType<typeof runDoctorChecks>>;
    try {
      checks = await runDoctorChecks();
    } catch (err) {
      out.error(`Health check failed: ${errorMessage(err)}`);
      return 'continue';
    }

    for (const check of checks) {
      for (const line of healthCheckRows(check)) {
        out.line(line);
      }
    }

    out.line();
    out.line(healthCheckSummary(checks));
    out.line();

    return 'continue';
  },
};

export const configDoctorCommands: SlashCommand[] = [configCmd, doctorCmd];
