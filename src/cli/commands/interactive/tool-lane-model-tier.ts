/**
 * Model-tier classification for the `◉` turn-root glyph coloring system.
 *
 * Maps a model string to one of four visual tiers — heavy, medium, light,
 * local — using string-pattern matching only. No SDK imports; no network
 * calls; pure string logic so this can run in the render path without latency.
 *
 * Tier semantics (warm→cool temperature gradient):
 *   heavy  — flagship / most capable / most expensive (opus, o3, o4, gpt-4o)
 *   medium — mid-tier / general-use (sonnet, gpt-4o-mini, grok-3)
 *   light  — fast / cheap (haiku, gpt-4.1-mini, gpt-4.1-nano)
 *   local  — locally-served open-weight models (q36, griffin, llama, qwen, …)
 *   unknown — fallback when no pattern matches
 *
 * Contract: patterns are checked in tier order (heavy→medium→light→local).
 * The first match wins. This prevents e.g. "claude-3-haiku" from matching
 * "haiku" in the light tier before "claude" can gate on tier (it doesn't,
 * but the ordering rule keeps future additions safe).
 *
 * @module cli/commands/interactive/tool-lane-model-tier
 */

export type ModelTier = 'heavy' | 'medium' | 'light' | 'local' | 'unknown';

// History: added for model-tier coloring on the ◉ glyph (feat: subagent tree
// visual improvements). Pattern lists are intentionally conservative — a false
// 'unknown' degrades gracefully to `activeAgent` color; a false tier match
// gives wrong visual signal. Add patterns when a new model family ships.

const HEAVY_PATTERNS = [
  /opus/i,
  /\bo3\b/i,
  /\bo4\b/i,
  // gpt-4o without -mini suffix — negative lookahead not available in all
  // environments, so we match the base then exclude mini below.
  /gpt-4o(?!-mini)/i,
  /grok-4/i,
];

const MEDIUM_PATTERNS = [
  /sonnet/i,
  /gpt-4o-mini/i,
  /grok-3/i,
];

const LIGHT_PATTERNS = [
  /haiku/i,
  /gpt-4\.1-mini/i,
  /gpt-4\.1-nano/i,
];

// Local models: open-weight / self-hosted identifiers. These tend to appear
// on openai-compatible endpoints with no Anthropic/OpenAI API key path.
const LOCAL_PATTERNS = [
  /\bq36\b/i,
  /\bgriffin\b/i,
  /\bllama\b/i,
  /\bqwen\b/i,
  /\bmistral\b/i,
  /\bgemma\b/i,
  /\bphi\b/i,
  /\bdeepseek\b/i,
  /\bvicuna\b/i,
  /\borca\b/i,
  /\bfalcon\b/i,
];

/**
 * Classify a model string into one of five visual tiers for the `◉` glyph.
 *
 * Returns `'unknown'` when `model` is `undefined` or no pattern matches,
 * causing the caller to fall back to the existing `activeAgent` color.
 */
export function resolveModelTier(model: string | undefined): ModelTier {
  if (!model) return 'unknown';

  for (const pat of HEAVY_PATTERNS) {
    if (pat.test(model)) return 'heavy';
  }
  for (const pat of MEDIUM_PATTERNS) {
    if (pat.test(model)) return 'medium';
  }
  for (const pat of LIGHT_PATTERNS) {
    if (pat.test(model)) return 'light';
  }
  for (const pat of LOCAL_PATTERNS) {
    if (pat.test(model)) return 'local';
  }

  return 'unknown';
}

/**
 * Map a `ModelTier` to the palette role name for the `◉` glyph.
 *
 * Returns `null` for `'unknown'` so callers can fall back to `palette.activeAgent`
 * without an explicit branch at every call site.
 */
export function modelTierPaletteRole(
  tier: ModelTier,
): 'modelTierHeavy' | 'modelTierMedium' | 'modelTierLight' | 'modelTierLocal' | null {
  if (tier === 'heavy') return 'modelTierHeavy';
  if (tier === 'medium') return 'modelTierMedium';
  if (tier === 'light') return 'modelTierLight';
  if (tier === 'local') return 'modelTierLocal';
  return null;
}
