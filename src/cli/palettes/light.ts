/**
 * Light theme — the same semantic roles retuned for light-background
 * terminals. Each colored role keeps its dark-theme HUE IDENTITY (brand is
 * still orange, user is still cyan-ish, success still green) but darkens /
 * saturates so it stays legible on a white-to-pale background where the
 * dark theme's pale tones (warm-white, bright-black, dim-white) would wash
 * out. Pure modifiers (bold / italic / dim) are theme-agnostic
 * and shared verbatim.
 *
 * Values are a considered first cut and are safe to retune in isolation —
 * the theming mechanism does not depend on any specific hex.
 */

import type { ThemeTones } from './dark.js';

export const lightTones: ThemeTones = {
  /** Burnt orange — brand identity, darkened for white-bg contrast. */
  brand: { fg: '#C0562A' },
  /** Deeper mint-green (the pale dark-theme mint vanishes on white). */
  mint: { fg: '#1B9E63' },
  /** Dark lime-green — shell input on white. */
  shell: { fg: '#4F7F14' },
  /** Darker olive — mascot identity on light. */
  goblin: { fg: '#6B7D2A' },
  /** Dark cyan/teal — bright cyan is illegible on white; keeps user-identity hue. */
  user: { fg: '#0E7490' },
  /** Deeper cornflower — cursor visible on white. */
  caret: { fg: '#3B5BDB' },
  /** Dark khaki-gold — the light-bg equivalent of the warm-white function tone. */
  tool: { fg: '#7A6E00' },
  /** Dark slate — bullet chrome that recedes but stays visible on white. */
  chrome: { fg: '#5A6470' },
  /** Darker green italic — code strings on white (italic colorblind cue preserved). */
  syntaxString: { fg: '#3F7A3F', italic: true },
  /** Mid grey — dim-white washes out on white, so use an explicit legible grey. */
  toolArg: { fg: '#6B7280' },
  /** Near-black slate — bash command words, a clear step darker than the mid-grey `toolArg` they sit among. */
  toolVerb: { fg: '#1F2937' },
  /** Deep sage — network verbs; the pale dark-theme sage washes out on white. */
  toolVerbNetwork: { fg: '#3F6F69' },
  /** Bold white on burnt amber — danger-verb chip, darkened so white text holds contrast. The white is explicit: the terminal's own "white" slot is a light grey on most themes. */
  toolVerbDanger: { fg: '#FFFFFF', bg: '#B85C10', bold: true, ansi16: { fg: 'white' } },
  /** Dark dusty-rose italic — thinking blocks on white. Hue-matched to the dark theme's `#B5888F`. */
  thinking: { fg: '#8A5D64', italic: true },
  /** Dark green — success on white. */
  success: { fg: '#2E7D32' },
  /** Dark red — errors on white. */
  error: { fg: '#C62828' },
  /** Dark goldenrod/amber — ANSI yellow is near-illegible on white. */
  warning: { fg: '#B8860B' },
  /** Deeper purple — plan chrome on white. */
  plan: { fg: '#7048C0' },
  /** Deeper synthwave pink, bold — unrestricted chip on white. */
  unrestricted: { fg: '#D6297F', bold: true },
  /** Mid grey — bright-black reads as light-grey on white; use an explicit mid-grey. */
  meta: { fg: '#6B7280' },
  /** Deeper sky blue — ambient-notice channel on white. */
  info: { fg: '#1D6FD6' },
  /** Dark navy-blue — file refs on white. Pushed deeper into blue (h=256°) to separate from the light `user` tone (`#0E7490`, h=197°; ΔE 3.9 → 10.5). */
  fileRef: { fg: '#2D5B7A' },
  /** Bold near-black — H2 headings; white heading is invisible on white. */
  heading: { fg: '#1F2937', bold: true },
  /** Dim (relative modifier — theme-agnostic). */
  label: { dim: true },
  /** Dim (theme-agnostic). */
  dim: { dim: true },
  /** Bold (theme-agnostic). */
  bold: { bold: true },
  /** Italic (theme-agnostic). */
  italic: { italic: true },
  /** Dark green — diff insertions on white. */
  diffAdd: { fg: '#2E7D32' },
  /** Dark red — diff deletions on white. */
  diffRemove: { fg: '#C62828' },
  /** Mid grey — diff hunk headers on white. */
  diffHunk: { fg: '#6B7280' },
  /** Depth-0 spine tone — slightly lighter grey, legible on white. */
  spineTone0: { fg: '#8B949E' },
  /** Depth-1 spine tone — mid grey, one step darker than depth 0. */
  spineTone1: { fg: '#6E7481' },
  /** Depth-2+ spine tone (floor) — darkest legible grey on white backgrounds. */
  spineTone2: { fg: '#57606A' },
  /** Active-agent marker — legible mid-grey on white backgrounds. */
  activeAgent: { fg: '#5A6470' },
  /** Dim-completed — semantic alias for dim (theme-agnostic). */
  dimCompleted: { dim: true },
  /** Darker copper — Anthropic provider chip on white bg. Hue-matched to dark `#E49A7A`, darkened for contrast. */
  modelProviderAnthropic: { fg: '#A44F32' },
  /** Darker teal — OpenAI provider chip on white bg. Hue-matched to dark `#61C9BC`, darkened for contrast. */
  modelProviderOpenAI: { fg: '#08766E' },
  /** Heavy-tier model marker (opus, o3, o4, gpt-4o class) — dark warm gold for legibility on white. */
  modelTierHeavy: { fg: '#8B6220' },
  /** Medium-tier model marker (sonnet, gpt-4o-mini class) — dark copper-brown on white. */
  modelTierMedium: { fg: '#7A4E38' },
  /** Light-tier model marker (haiku, gpt-4.1-mini class) — dark teal-sage on white. */
  modelTierLight: { fg: '#3E6B65' },
  /** Local-tier model marker (q36, llama, qwen, local) — dark olive-green on white. */
  modelTierLocal: { fg: '#4F5E32' },
};
