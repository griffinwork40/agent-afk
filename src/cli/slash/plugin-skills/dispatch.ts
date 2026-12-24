/**
 * Plugin-skill dispatch: forward-handler construction + registration.
 *
 * Split out of `plugin-skills.ts` (#366) — bridges plugin-discovered skills
 * (from `~/.afk/plugins/.../SKILL.md`) into the slash dispatcher, handling
 * bare-name collisions with vendored/user skills and the `/review --post`
 * special case at the dispatch layer.
 */

import type { AgentSession } from '../../../agent/session.js';
import type { ProviderCommandInfo } from '../../../agent/provider.js';
import { listSkills, getSkill, isSkillVisible, type SkillMetadata } from '../../../skills/skill-registry.js';
import { palette } from '../../palette.js';
import { registerPluginAgents } from '../plugin-agents.js';
import { makeImmediateHandler } from '../builtin-skills.js';
import { registerOrReplace } from '../registry.js';
import { runSkillDispatchTurn } from '../_lib/run-skill-dispatch-turn.js';
import { bareSkillName, invokeSkillPreflight } from '../_lib/run-skill-preflight.js';
import { parsePostFlag, runReviewPostPublish, type PostTarget } from '../_lib/review-post.js';
import { parsePrRef } from '../preflight/review-pr.js';
import { env } from '../../../config/env.js';
import type { SlashCommand, SlashContext, SlashResult } from '../types.js';
import type { ImageAttachment } from '../../input/attachments.js';
import { extractHintFromDescription } from './flags.js';
import { makeDynamicSkillsCmd } from './listing.js';
import {
  state,
  setState,
  bareName,
  isRegistrySource,
  type DiscoveredSkill,
  type PluginCollision,
} from './state.js';
import { errorMessage } from '../../../utils/errors.js';

const CORE_COMMANDS = new Set(['/exit', '/quit', '/clear', '/compact', '/help']);

/**
 * Build the dispatch handler for a single plugin skill.
 *
 * Exported for regression tests that exercise the symmetric `runPreflight`
 * extension (the production path goes through `registerPluginSkills` →
 * `registerOrReplace`, but tests want to invoke the handler directly with a
 * synthetic `DiscoveredSkill`).
 */
export function makeForwardHandler(skill: DiscoveredSkill, flags?: readonly string[]): SlashCommand {
  const slashName = `/${skill.name}`;
  const usage = skill.argumentHint ? `${slashName} ${skill.argumentHint}` : undefined;
  const hint = extractHintFromDescription(skill.description);
  return {
    name: slashName,
    summary: skill.description,
    // Image-tail parity with `makeImmediateHandler`. Plugin skills go
    // through the same `buildSkillInvocationMessage` encoder, which
    // appends image blocks after the breadcrumb + instruction tail —
    // without `acceptsAttachments: true` the registry would warn and
    // drop attachments before the handler ever ran. See registry.ts.
    acceptsAttachments: true,
    ...(usage !== undefined ? { usage } : {}),
    ...(hint ? { hint } : {}),
    ...(flags && flags.length > 0 ? { flags } : {}),
    async handler(
      ctx: SlashContext,
      args: string,
      attachments?: readonly ImageAttachment[],
      rawInput?: string,
    ): Promise<SlashResult> {
      // `/review --post <github|telegram>` — parsed here at the dispatch layer
      // and stripped from the args BEFORE they reach the (read-only) review
      // skill, so the skill never sees `--post` as a review target and never
      // posts anything itself. Publishing happens after the verified output
      // lands (see runReviewPostPublish, below). Gated on the bare name so the
      // flag is review-only; every other plugin skill is unaffected.
      const isReview = bareName(skill.name) === 'review';
      let dispatchArgs = args;
      let postTargets: PostTarget[] = [];
      let prRefFromArgs: string | null = null;
      if (isReview) {
        const parsed = parsePostFlag(args);
        postTargets = parsed.targets;
        dispatchArgs = parsed.cleanedArgs;
        for (const u of parsed.unknown) {
          ctx.out.warn(`/review: unknown --post target "${u}" — expected "github" or "telegram".`);
        }
        if (postTargets.length === 0 && parsed.unknown.length === 0 && /--post\b/.test(args)) {
          ctx.out.warn('/review: --post needs a target — try "--post github" or "--post telegram".');
        }
        // Reuse the preflight's PR-ref parser so `/review 277 --post github`
        // comments on PR 277; a local-diff review (no PR ref) resolves the
        // current branch's PR at publish time instead.
        try {
          prRefFromArgs = parsePrRef(dispatchArgs);
        } catch {
          // Contract: fail-soft — an invalid PR ref (e.g. `/review 0`) must not
          // abort the review dispatch. The reviewer still runs; the post step
          // resolves the current branch's PR at publish time instead.
          prRefFromArgs = null;
        }
      }

      // Mirror makeImmediateHandler: build the 2-block skill-invocation payload
      // (breadcrumb + dispatch instruction) and stream it through the session,
      // rather than returning 'forward' and letting the REPL send raw '/skill'
      // text. The raw-text path caused the model to invoke the skill with no
      // context, triggering a 2s no-op before the model manually re-invoked.
      //
      // Plugin skills don't have a SkillMetadata handler or context field.
      // buildSkillInvocationMessage only reads .name and .context, so we
      // synthesise a minimal adapter — context defaults to 'inline' (no fork note).
      const skillMeta: SkillMetadata = {
        name: skill.name,
        description: skill.description,
        // Plugin skills run via the skill tool's plugin executor — no local handler.
        handler: async () => undefined,
        // Plugin skills are always inline from the slash-dispatch perspective;
        // the executor inside the session handles any fork context internally.
        context: 'inline',
      };

      try {
        const finalAssistantText = await runSkillDispatchTurn(ctx, {
          skillName: skill.name,
          skillMeta,
          args: dispatchArgs,
          rawInput,
          attachments,
          // SkillPreflight — runtime-owned context gathering, runs inside
          // the armed renderer. Symmetric with makeImmediateHandler
          // (built-in path): registered preflights produce a manifest
          // block prepended as additive context; the breadcrumb +
          // instruction tail stays bit-for-bit identical so the `skill`-
          // tool dispatch the model recognizes is preserved.
          //
          // Lookup key is the *bare* skill name (no `<plugin>:` prefix) so
          // a single registered preflight covers every source
          // (builtin/user/project/plugin) for the same skill name. This
          // matches the registry lookup in repl-loop.ts.
          //
          // Failure isolation: preflight throws or returns null → falls
          // through to the standard 2-block dispatch unchanged. A failing
          // context-gather must never block a skill from running.
          preflight: () =>
            invokeSkillPreflight(
              bareSkillName(skill.name),
              dispatchArgs,
              skill.source ?? 'plugin',
              ctx,
            ),
        });

        // Publish AFTER the verified review output lands. runReviewPostPublish
        // is fail-soft — it never throws and never suppresses the stdout the
        // renderer already streamed, so a posting failure can't be mistaken
        // for a review failure in the catch below.
        if (isReview && postTargets.length > 0) {
          await runReviewPostPublish(ctx.out, {
            targets: postTargets,
            reviewText: finalAssistantText,
            prRefFromArgs,
          });
        }
      } catch (err) {
        ctx.out.line();
        ctx.out.error(
          `${skill.name} failed: ${errorMessage(err)}`,
        );
      }
      return 'continue';
    },
  };
}

/**
 * Give one of the registry's own skills the slash command boot gives it.
 *
 * Contract: a reload must produce what boot produces for the same files on
 * disk. Discovery has already rescanned disk into the registry, so the handler
 * is rebuilt from the live registry entry (picking up an edited SKILL.md) with
 * the same factory `registerBuiltinSkillCommands` uses. A skill added
 * mid-session gets its bare `/name` here.
 */
function registerRegistrySkillCommand(name: string, internalUnlocked: boolean): void {
  let meta: SkillMetadata;
  try {
    meta = getSkill(name);
  } catch {
    // Evicted between discovery and registration (another session rescanned
    // project skills). Nothing to register; the next reload picks it up.
    return;
  }
  if (!isSkillVisible(meta, internalUnlocked)) return;
  registerOrReplace(makeImmediateHandler(meta));
}

/**
 * Query the current session for loaded skills and register a slash command for
 * each. The list holds the registry's own skills (built-in, user, project,
 * imported) as well as plugin skills, and the two are handled differently:
 *
 *   - a registry skill gets the same command boot gives it, and is never a
 *     collision candidate (it would only ever collide with itself);
 *   - a plugin skill is registered as a passthrough. Registry skills win
 *     bare-name collisions, so a colliding plugin skill stays reachable via
 *     its namespaced form and surfaces as an alt row in `/skills`.
 *
 * Safe to call repeatedly: re-registration replaces prior entries.
 *
 * @returns the discovered skill count, or null if the query failed.
 */
export async function registerPluginSkills(
  session: AgentSession,
): Promise<number | null> {
  let commands;
  try {
    commands = await session.supportedCommands();
  } catch (err) {
    // Non-fatal — plugin skills are nice-to-have; the REPL works without them.
    // eslint-disable-next-line no-console
    console.error(
      palette.dim('  ⚠ Plugin-skill discovery failed: ') +
        (errorMessage(err)),
    );
    return null;
  }

  // Flags + category arrive on each command, parsed ONCE during discovery
  // (tool-injector → skill-bridge → collectSupportedCommands, #3332) from the
  // same SKILL.md that won registration. No second disk walk, so the flag set
  // can never drift from the discovered skill set.
  //
  // Cast to ProviderCommandInfo[] — session.supportedCommands() returns
  // SlashCommand[] for the REPL registry, but the underlying objects are
  // ProviderCommandInfo-shaped (produced by collectSupportedCommands) and
  // carry fields like `whenToUse` that are not on SlashCommand.
  const discovered: DiscoveredSkill[] = (commands as unknown as ProviderCommandInfo[]).map((c) => ({
    name: c.name,
    description: c.description ?? '',
    ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
    ...(c.whenToUse ? { whenToUse: c.whenToUse } : {}),
    ...(c.source ? { source: c.source } : {}),
    ...(c.category ? { category: c.category } : {}),
    ...(c.flags && c.flags.length > 0 ? { flags: c.flags } : {}),
    ...(c.aliases && c.aliases.length > 0 ? { aliases: c.aliases } : {}),
  }));
  // Reserved names = registry skills that are ACTUALLY VISIBLE at the
  // current tier. Internal-tier skills (forge, audit-fit) that are hidden
  // by the audience gate don't reserve their slash — otherwise a plugin
  // contributing `forge` would be pushed to /plugin:forge even though no
  // visible bare /forge exists, leaving the user with a confusing
  // namespace prefix for a slot that's effectively empty.
  const internalUnlocked = env.AFK_INTERNAL === '1';
  const reservedBareNames = new Set(
    listSkills()
      .filter((name) => isSkillVisible(getSkill(name), internalUnlocked))
      .map(bareName),
  );

  const collisions: PluginCollision[] = [];
  const shadowedBareNames = new Set<string>();

  for (const skill of discovered) {
    const slashName = `/${skill.name}`;
    if (CORE_COMMANDS.has(slashName)) continue;

    // The registry's own skills arrive in this list too. Treated as plugin
    // candidates, each finds its own bare name reserved and is recorded as
    // shadowing itself under a made-up `plugin:<name>`.
    if (isRegistrySource(skill.source)) {
      registerRegistrySkillCommand(skill.name, internalUnlocked);
      continue;
    }

    const bare = bareName(skill.name);
    const flags = skill.flags;

    if (reservedBareNames.has(bare)) {
      // Vendored or user skill already owns the bare slot. Register only the
      // namespaced form so the plugin skill is still reachable. If the SDK
      // gave us a bare name with no namespace, synthesise one.
      const fallbackName = skill.name.includes(':') ? skill.name : `plugin:${skill.name}`;
      const fallbackSkill: DiscoveredSkill = { ...skill, name: fallbackName };
      registerOrReplace(makeForwardHandler(fallbackSkill, flags));
      collisions.push({
        bare,
        altSlash: `/${fallbackName}`,
        ...(skill.source ? { source: skill.source } : {}),
      });
      shadowedBareNames.add(bare);
      continue;
    }

    // No collision — register at the SDK-given name (which may already be
    // namespaced like `example-plugin:mint`).
    registerOrReplace(makeForwardHandler(skill, flags));

    // Register alias slash commands so e.g. `/verify` works as `/shadow-verify`.
    if (skill.aliases) {
      for (const alias of skill.aliases) {
        const aliasSlash = `/${alias}`;
        if (CORE_COMMANDS.has(aliasSlash) || reservedBareNames.has(alias)) continue;
        const aliasSkill: DiscoveredSkill = { ...skill, name: alias };
        registerOrReplace(makeForwardHandler(aliasSkill, flags));
      }
    }
  }

  setState({ discovered, collisions, shadowedBareNames });
  registerOrReplace(makeDynamicSkillsCmd(discovered));

  return discovered.length;
}

/**
 * Return a one-time dim notice line for each detected plugin shadowing. The
 * REPL post-init wiring captures the result and prints it at the top of the
 * next prompt iteration, so the user sees which plugins got shadowed without
 * extra interaction. Returns an empty array when nothing was shadowed.
 */
export function getPluginShadowingNoticeLines(): string[] {
  if (state.collisions.length === 0) return [];
  return state.collisions.map((c) =>
    palette.dim(
      `  /${c.bare}: vendored or user skill wins; plugin form ${c.altSlash} stays reachable.`,
    ),
  );
}

/**
 * Post-init wiring helper. Called by the REPL once `waitForInitialization()`
 * resolves so users don't have to run `/reload-plugins` manually at every
 * startup. Mirrors the registration half of `/reload-plugins` — skipping the
 * query-side `reloadPlugins()` call, which is unnecessary on a fresh session
 * (the subprocess already scanned plugin dirs during boot).
 *
 * Errors inside `registerPluginSkills` / `registerPluginAgents` are already
 * caught and logged in those functions (returning `null`), so this helper
 * is non-throwing in practice — the REPL stays usable even when discovery
 * fails.
 */
export async function autoRegisterPluginPassthroughs(
  session: AgentSession,
): Promise<{ skillCount: number | null; agentCount: number | null }> {
  const [skillCount, agentCount] = await Promise.all([
    registerPluginSkills(session),
    registerPluginAgents(session),
  ]);
  return { skillCount, agentCount };
}
