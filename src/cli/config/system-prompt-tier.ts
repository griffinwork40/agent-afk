/**
 * Contract: which tier supplies the operator system-prompt overlay. This is
 * the SINGLE definition of overlay tier selection. `loadConfig()`
 * calls it with the process-wide inputs; `resolveTaskSystemPrompt()`
 * (`cli/system-prompt.ts`) calls it with inputs scoped to one daemon task. Both
 * go through here so precedence and the provenance string cannot drift.
 *
 *   Tier 1: `AFK_SYSTEM_PROMPT` env var (highest precedence)
 *   Tier 2: `afk.config.json` `systemPrompt`
 *   Tier 3: AFK.md auto-discovery (fills the gap when tiers 1 and 2 are unset)
 *
 * Side effects: none beyond the AFK.md memo and the once-per-path oversize
 * warning. It installs no model-slot bindings and validates no model, which is
 * what lets a long-lived process call it per task.
 *
 * @module cli/config/system-prompt-tier
 */

import { loadAfkMd, warnIfAfkMdOversize } from './afk-md-tier.js';

export interface SystemPromptTierInput {
  /** Tier 1: the `AFK_SYSTEM_PROMPT` value, or undefined when unset. */
  readonly envSystemPrompt: string | undefined;
  /** Tier 2: the `systemPrompt` key of the winning `afk.config.json`. */
  readonly jsonSystemPrompt: string | undefined;
  /** Absolute path of the `afk.config.json` that was read, if any. */
  readonly jsonSourcePath: string | undefined;
  /**
   * The prompt after the caller's own merge of defaults, env, JSON and
   * overrides. Tier 3 is consulted only when this is undefined.
   */
  readonly mergedSystemPrompt: string | undefined;
  /** Directory whose `<cwd>/AFK.md` is the project-scope candidate. */
  readonly cwd: string;
}

export interface SystemPromptTier {
  systemPrompt?: string;
  /** e.g. `env:AFK_SYSTEM_PROMPT`, `file:<abs>`, `afk-md:<abs>[+afk-md:<abs>]`. */
  systemPromptSource?: string;
  /** AFK.md paths that exist but lost to tier 1 or 2. Diagnostic only. */
  shadowedAfkMdPaths?: string[];
}

export function resolveSystemPromptTier(input: SystemPromptTierInput): SystemPromptTier {
  let systemPrompt = input.mergedSystemPrompt;
  let systemPromptSource: string | undefined;
  // Contract: diagnostic only. When tier 1 or 2 wins, tier 3 is never
  // consulted for the prompt itself — that exclusivity is unchanged and
  // deliberate. But the shadowing used to be completely silent: an operator
  // with a populated AFK.md and a stray AFK_SYSTEM_PROMPT saw no indication
  // their file was being ignored. We probe tier 3 purely to report which
  // paths lost, never to alter what governs the prompt.
  let shadowedAfkMdPaths: string[] | undefined;
  const reportShadowedAfkMd = (): void => {
    const shadowed = loadAfkMd(input.cwd);
    if (shadowed !== null && shadowed.paths.length > 0) shadowedAfkMdPaths = shadowed.paths;
  };
  if (input.envSystemPrompt !== undefined) {
    systemPromptSource = 'env:AFK_SYSTEM_PROMPT';
    reportShadowedAfkMd();
  } else if (input.jsonSystemPrompt !== undefined && input.jsonSourcePath !== undefined) {
    systemPromptSource = `file:${input.jsonSourcePath}`;
    reportShadowedAfkMd();
  } else if (systemPrompt === undefined) {
    // Neither env nor JSON set systemPrompt — try AFK.md.
    // Strict `=== undefined`: an explicit empty-string override (`systemPrompt: ""`)
    // is treated as "unset" and falls through to AFK.md discovery. Callers that
    // truly want "no prompt" should omit the field rather than pass "".
    const afkMd = loadAfkMd(input.cwd);
    if (afkMd !== null) {
      systemPrompt = afkMd.content;
      // Only here, where AFK.md actually supplies the prompt — never on the
      // shadow-report probe above, whose files are not sent on any request.
      warnIfAfkMdOversize(afkMd);
      // Each contributing path gets its own `afk-md:` prefix, joined with the
      // same `+` convention resolveBaseSystemPrompt() uses for framework+overlay
      // layering: `afk-md:<path>` when one tier resolved (unchanged format),
      // `afk-md:<user>+afk-md:<project>` when both combined.
      systemPromptSource = afkMd.paths.map((p) => `afk-md:${p}`).join('+');
    }
  }

  return {
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(systemPromptSource !== undefined ? { systemPromptSource } : {}),
    ...(shadowedAfkMdPaths !== undefined ? { shadowedAfkMdPaths } : {}),
  };
}
