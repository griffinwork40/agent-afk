/**
 * Umber theme — the same semantic roles mapped onto the Umber terminal's
 * measured palette (github.com/griffinwork40/umber, `ThemeValues.swift`).
 *
 * Umber is a DARK-ONLY theme: it is tuned for its own `#19120D` warm-brown
 * background, has no light variant upstream, and therefore never participates
 * in `auto` detection — it is an explicit opt-in (`--theme umber`). On a
 * light-background terminal it will be illegible; that is expected.
 *
 * Why these values: the dark theme's chrome is COOL slate grey (`#B0B8C2`,
 * `#7F8790`), which visibly clashes against a warm-brown background. The
 * substitution that matters most is therefore the neutral spine — Umber's
 * warm neutrals `#F9F6F2` / `#D3CDC5` / `#AAA19B` replace the cool greys, and
 * that is what makes the theme read as umber rather than as "dark with an
 * orange accent."
 *
 * Provenance: 18 of the 22 colored roles are MEASURED Umber values (its
 * cursor accent + its ANSI 0–15 table), noted per-role below as `ansi<N>`.
 * Four roles — goblin, syntaxString, thinking, plan — have no Umber analogue
 * and are warm-shifted from their dark-theme hues, preserving hue identity
 * while moving toward Umber's warm cast. The five pure modifiers are
 * theme-agnostic and shared verbatim.
 *
 * Legibility: every colored role was checked against `#19120D` with the same
 * WCAG + APCA math Umber's own `check-theme-contrast.sh` harness uses; all
 * land at APCA Lc >= 49.5, above the Lc 45 floor. Umber's contrast harness is
 * a build-time validator with no runtime call sites, so these static values
 * are a faithful port — nothing is clamped at render time upstream.
 */

import type { ThemeTones } from './dark.js';

export const umberTones: ThemeTones = {
  /** Umber's cursor accent — the signature warm amber. A near-neighbor of the dark theme's `#E67E4C`, so brand identity survives the port intact. */
  brand: { fg: '#FF9B5A' },
  /** ansi10 bright green — pale mint, distinct from `success` (ansi2). */
  mint: { fg: '#B4FCC3' },
  /** Warm lime-green — shell input, aligned with Umber's bright green. */
  shell: { fg: '#B4FCC3' },
  /** Warm olive — no Umber analogue; warm-shifted from the dark theme's `#9CB04A` to sit beside Umber's `#D7AA32` yellow. */
  goblin: { fg: '#A5AC55' },
  /** ansi6 cyan — Umber's own cyan. Reserved for user identity only. */
  user: { fg: '#42CBC8' },
  /** ansi12 bright blue — soft cornflower, matching the dark theme's `#7AA2F7` caret intent. */
  caret: { fg: '#9DBEFC' },
  /** ansi11 bright yellow — pale warm yellow, the analogue of the dark theme's `#DCDCAA` function tone. */
  tool: { fg: '#F7D179' },
  /** ansi7 white — bullet chrome. Warm neutral replacing the dark theme's cool slate `#B0B8C2`; still recedes against the saturated per-category hues. */
  chrome: { fg: '#D3CDC5' },
  /** Warm sage italic — no Umber analogue; warm-shifted from the dark theme's `#8AB07A`. Italic preserved as the colorblind-safety cue. */
  syntaxString: { fg: '#96C182', italic: true },
  /** ansi7 white, dimmed — tool arguments, one step quieter than `toolVerb`. */
  toolArg: { fg: '#D3CDC5', dim: true },
  /** ansi7 white, undimmed — the `toolArg` tone at full intensity, for bash command words. */
  toolVerb: { fg: '#D3CDC5' },
  /** Sage — network verbs, the dark theme's web-category hue (reads well on `#19120D`). */
  toolVerbNetwork: { fg: '#A0C4C0' },
  /** Umber-black on Umber amber — danger-verb chip using the signature `#FF9B5A`. */
  toolVerbDanger: { fg: '#19120D', bg: '#FF9B5A', bold: true },
  /** Warm dusty-rose italic — no Umber analogue; warm-shifted from the dark theme's `#B5888F`. */
  thinking: { fg: '#C4929A', italic: true },
  /** ansi2 green — success. */
  success: { fg: '#8AE49E' },
  /** ansi1 red — errors. */
  error: { fg: '#EF7F74' },
  /** ansi3 yellow — warnings. */
  warning: { fg: '#D7AA32' },
  /** Warm lavender — no Umber analogue; warm-shifted from the dark theme's `#9F7CE0`. */
  plan: { fg: '#AE93DE' },
  /** ansi5 magenta, bold — Umber's measured pink reads as the synthwave unrestricted chip without needing the dark theme's `#FF6AC1`. */
  unrestricted: { fg: '#FFACE9', bold: true },
  /** ansi8 bright black — Umber's warm grey for meta text. One tier below `chrome`. */
  meta: { fg: '#AAA19B' },
  /** ansi4 blue — the ambient-notice channel. */
  info: { fg: '#739EF0' },
  /** Warm steel-blue — no Umber analogue for the new file-ref hue; warm-shifted from the dark theme's `#5B8FA8`. */
  fileRef: { fg: '#78ACB8' },
  /** ansi15 bright white, bold — H2 headings. */
  heading: { fg: '#F9F6F2', bold: true },
  /** Dim (theme-agnostic). */
  label: { dim: true },
  /** Dim (theme-agnostic). */
  dim: { dim: true },
  /** Bold (theme-agnostic). */
  bold: { bold: true },
  /** Italic (theme-agnostic). */
  italic: { italic: true },
  /** ansi2 green — diff insertions (mirrors `success`, as the dark theme does). */
  diffAdd: { fg: '#8AE49E' },
  /** ansi1 red — diff deletions (mirrors `error`, as the dark theme does). */
  diffRemove: { fg: '#EF7F74' },
  /** ansi8 bright black — diff hunk headers (mirrors `meta`, as the dark theme does). */
  diffHunk: { fg: '#AAA19B' },
  /** Depth-0 spine tone — warm neutral, Umber's ansi7 white one step below `chrome`. */
  spineTone0: { fg: '#AAA19B' },
  /** Depth-1 spine tone — mid warm grey, between `meta` and the darkest tone. */
  spineTone1: { fg: '#776E68' },
  /** Depth-2+ spine tone (floor) — deep warm grey, minimum legible tone on Umber's `#19120D` background. */
  spineTone2: { fg: '#4E4844' },
  /** Active-agent marker — ansi7 white, visible warm neutral on Umber's dark background. */
  activeAgent: { fg: '#D3CDC5' },
  /** Dim-completed — semantic alias for dim (theme-agnostic). */
  dimCompleted: { dim: true },
  /** Warm copper — Anthropic provider chip on Umber's dark bg. Same hue as dark theme; Umber's warm cast makes it land slightly richer. */
  modelProviderAnthropic: { fg: '#E49A7A' },
  /** Warm teal — OpenAI provider chip on Umber's dark bg. Same hue as dark theme; sits cleanly against the warm brown background. */
  modelProviderOpenAI: { fg: '#61C9BC' },
  /** Heavy-tier model marker — warm amber-gold, warmer than dark theme to suit Umber's brown background. */
  modelTierHeavy: { fg: '#D9AE6A' },
  /** Medium-tier model marker — warm terracotta copper, Umber-shifted from dark theme. */
  modelTierMedium: { fg: '#CC9A7E' },
  /** Light-tier model marker — warm sage, Umber's warm cast applied to the cool sage. */
  modelTierLight: { fg: '#93B4A8' },
  /** Local-tier model marker — warm olive, sits well on Umber's brown background. */
  modelTierLocal: { fg: '#A4AE88' },
};
