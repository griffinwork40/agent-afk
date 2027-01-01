/**
 * REPL wiring for the live narration line (src/cli/narration/): toggle
 * resolution and the per-REPL narrator whose output fans out to the terminal
 * tab title and the peer presence file. The spinner pulls `current()` itself.
 *
 * @module cli/commands/interactive/repl-narration
 */

import { setPresenceActivityNarration } from '../../../agent/awareness/presence.activity.js';
import { env } from '../../../config/env.js';
import { debugLog } from '../../../utils/debug.js';
import { palette } from '../../palette.js';
import { setReplTitleNarration } from '../../_lib/repl-terminal-title.js';
import { createLiveNarrator, type LiveNarrator } from '../../narration/live-narrator.js';
import type { InteractiveCtx } from './shared.js';

/**
 * Precedence: `AFK_NARRATE_ENABLED` env > `interactive.liveNarration` > default ON.
 * An unrecognized env value is ignored, so a typo never overrides a config opt-out.
 */
export function resolveLiveNarration(envRaw: string | undefined, jsonVal: boolean | undefined): boolean {
  const raw = envRaw?.trim() ?? '';
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  return jsonVal !== false;
}

/** The ctx fields for the JSON-tier REPL toggles (ghost text, live narration, mouse nav); unset keys are omitted. */
export function replToggleConfig(
  interactive: { suggestGhost?: boolean; liveNarration?: boolean; mouseNav?: boolean } | undefined,
): Pick<InteractiveCtx, 'suggestGhostConfig' | 'liveNarrationConfig' | 'mouseNavConfig'> {
  return {
    ...(interactive?.suggestGhost !== undefined ? { suggestGhostConfig: interactive.suggestGhost } : {}),
    ...(interactive?.liveNarration !== undefined ? { liveNarrationConfig: interactive.liveNarration } : {}),
    ...(interactive?.mouseNav !== undefined ? { mouseNavConfig: interactive.mouseNav } : {}),
  };
}

/**
 * Build the per-REPL narrator. Makes zero model calls while the toggle is off,
 * or on a piped REPL, where nothing shows the line. `--plain` is not checked:
 * on a real terminal the tab title still shows it.
 */
export function createReplNarrator(
  ctx: Pick<InteractiveCtx, 'stats' | 'suggestBaseUrl' | 'liveNarrationConfig'> & Partial<Pick<InteractiveCtx, 'options'>>,
): LiveNarrator {
  let codexWarned = false;
  return createLiveNarrator({
    enabled: () => Boolean(process.stdin.isTTY && process.stdout.isTTY)
      && resolveLiveNarration(env.AFK_NARRATE_ENABLED, ctx.liveNarrationConfig),
    getModel: () => ({
      model: String(ctx.stats.model),
      ...(ctx.suggestBaseUrl ? { baseUrl: ctx.suggestBaseUrl } : {}),
      provider: ctx.options?.provider,
    }),
    onNarration: (text) => {
      setReplTitleNarration(text);
      const sessionId = ctx.stats.sessionId;
      if (sessionId) void setPresenceActivityNarration(sessionId, text);
    },
    onError: (err) => {
      if (!codexWarned && err instanceof Error && err.message.includes('openai-codex')) {
        codexWarned = true;
        console.warn(palette.warning('[afk] live narration disabled: --provider openai-codex is deprecated and does not support side calls'));
        return;
      }
      debugLog('[afk narrate] narration call failed:', err);
    },
  });
}
