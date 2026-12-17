/**
 * Contract: every colour in the dark theme (the default palette, for
 * dark-background terminals) is an explicit `#RRGGBB`. The theme cannot know
 * the terminal's background, so tones are checked against a spread of real
 * dark backgrounds, from pure black to Nord's `#2E3440`, rather than against
 * one assumed value. `palette.design.test.ts` holds those checks.
 *
 * Two parts are built as a system:
 *
 *   Neutrals: one cool slate (OKLCH hue 254, chroma 0.017) at even lightness
 *   steps of 0.08, so each step down reads as one step quieter.
 *     0.94 heading | 0.86 toolVerb | 0.78 chrome, activeAgent |
 *     0.70 toolArg | 0.62 meta, diffHunk
 *   The three spine tones continue below that (0.56, 0.43, 0.33). They are
 *   guide lines, not text.
 *
 *   Signals: error, success and warning sit at lightness 0.70, 0.77 and 0.88,
 *   in that order. Hue separates them for most readers. The lightness order
 *   is what separates them under red-green colour blindness, where a red and
 *   a green of equal lightness are the same colour.
 *
 * The remaining hues (brand, plan, thinking, fileRef and so on) were each
 * tuned by hand against their neighbours and predate this structure. They
 * share no common lightness, and a few fall under the contrast floor on the
 * lighter dark backgrounds. The test file names exactly which, and that list
 * may only shrink.
 *
 * The twelve roles that carry an `ansi16` slot are the ones that used to be
 * terminal-named colours. On a 16-colour terminal they still use that slot,
 * so nothing changes there; the designed hex applies from 256 colours up.
 *
 * Values are stored as hex. Where a role comment gives OKLCH coordinates,
 * that is where the hex came from; use `fromOklch` in `./color-math.ts` to
 * retune.
 */

import type { Tone } from './tones.js';

export const darkTones = {
  /** Brand accent — warm orange, used for the banner title, prompt prefix, and top-level (H1) markdown headings. */
  brand: { fg: '#E67E4C' },
  /** Mint accent — cool mint green, used by the input-buffer highlighter as a per-command override for `/mint` (and its namespaced forms, e.g. `/example-plugin:mint`). A playful color pun on the skill name; treats `/mint` as a chip distinct from the brand-orange chip every other registered command renders as. Distinct from `success` (saturated ANSI green), `fileRef` (teal), `goblin` (olive), and `syntaxString` (warm sage). */
  mint: { fg: '#5FE3A1' },
  /** Shell tone — warm lime-green, used for `!` passthrough input and shell tool lanes. */
  shell: { fg: '#A8E060' },
  /** Goblin tone — bilious olive, used for the mascot sprite in the welcome banner and (future) ambient status surfaces. Owned by the mascot identity — do not reuse for chrome or syntax. */
  goblin: { fg: '#9CB04A' },
  /** User cyan — for user prompt text and their "you said" markers. Reserved for user identity only. oklch(0.84 0.12 202): lighter than every teal-adjacent tool hue (dag, mcp, web), so it reads as its own voice rather than as another tool colour. */
  user: { fg: '#54E2EC', ansi16: { fg: 'cyan' } },
  /** Caret — thin vertical-bar cursor rendered in the input field. Distinct from `user` (cyan) so the cursor style can evolve independently of user-identity chrome. Soft cornflower blue pairs cleanly with JetBrains Mono dark themes and contrasts the warm brand orange without competing with info sky-blue or fileRef teal. */
  caret: { fg: '#7AA2F7' },
  /** Tool name — warm white / soft khaki (#DCDCAA), the VSCode default-dark function color; used as the syntax-theme tone for functions / classes / titles in fenced code blocks. (This is a pale yellow, NOT a blue — an earlier comment mislabeled it "steel blue".) Originally also drove `● ToolName` bullet chrome; that role moved to `chrome` so syntax and chrome can evolve independently. */
  tool: { fg: '#DCDCAA' },
  /** Bullet chrome — slate grey, used for the `● ToolName` glyph + name itself when no per-tool category color overrides it. Recedes visually so the category-colored variants carry the salience. */
  chrome: { fg: '#B0B8C2' },
  /** Syntax: string-like values (strings, regex, attrs) — soft green italic. Italic is the colorblind-safety cue: paired with the warm-white function tone, the italic modifier disambiguates strings even when the green/yellow hue contrast collapses under deuteranopia/protanopia. */
  syntaxString: { fg: '#8AB07A', italic: true },
  /** Tool argument — slate ladder step 4 (L 0.70), for `(args)` after the tool name. Recedes behind the name and the verb but stays readable, because arguments are file paths and commands and get read. */
  toolArg: { fg: '#979FA9', ansi16: { fg: 'white', dim: true } },
  /** Tool verb — slate ladder step 2 (L 0.86), for the command word(s) in a bash row (`cat`, `curl`, `rm`) so verbs stand out from their arguments. */
  toolVerb: { fg: '#CAD2DC', ansi16: { fg: 'white' } },
  /** Network verb — sage, the `web` tool-category hue (`curl` reads like `web_request`), for bash command words that reach other machines (`curl`, `ssh`, `gh`). Known limit: on a 16-colour terminal this desaturated hue rounds to the same ANSI white as `toolVerb`; it is distinct at 256 colours and truecolor. */
  toolVerbNetwork: { fg: '#A0C4C0' },
  /** Danger verb — bold near-black on an amber chip, for bash command words the risk classifier rates high (`rm`, `sudo`, forced pushes). A BACKGROUND, because no other lane role uses one, so it never collides with a category hue; amber, never red, because red means "this tool failed". The ink is a near-black tinted toward the chip's own amber. */
  toolVerbDanger: { fg: '#160D07', bg: '#E8913A', bold: true, ansi16: { fg: 'black' } },
  /** Thinking tone — dusty rose italic, for extended thinking blocks. Shifted from mauve (h=304°) to rose (h=9°) to separate from `plan` (lavender, h=307°, ΔE was 12.8); the warm rose reads as "contemplative inner monologue" without echoing the plan-card purple. */
  thinking: { fg: '#B5888F', italic: true },
  /** Success tone — green, for check marks and confirmations. oklch(0.77 0.17 154): the middle of the signal lightness order (error < success < warning), which is what keeps the three apart under red-green colour blindness. */
  success: { fg: '#42D380', ansi16: { fg: 'green' } },
  /** Error tone — red, for errors and failures. oklch(0.70 0.19 24): the darkest of the three signals, and as dark as it can go while staying readable on the lightest supported background. */
  error: { fg: '#FF6362', ansi16: { fg: 'red' } },
  /** Warning tone — pale gold, for cautions and "did you mean?". oklch(0.88 0.15 94): the lightest of the three signals, and yellower than the amber `write` category and the danger chip so a caution never reads as either. */
  warning: { fg: '#F8D553', ansi16: { fg: 'yellow' } },
  /** Plan tone — magenta hex, used for PLAN card border + title chip. */
  plan: { fg: '#9F7CE0' },
  /** Unrestricted tone — electric synthwave pink, bold, used for the `⚡ unrestricted` status-line chip (bypassPermissions mode). Deliberately reads as a "full-power / turbo unlocked" badge, NOT a caution: unrestricted is the default CLI mode now, so the indicator should inform at a glance without alarming. Warm-pink pairs with brand orange (sunset/synthwave) yet stays distinct from it and from plan lavender, so the chip never reads as the model name or plan mode. */
  unrestricted: { fg: '#FF6AC1', bold: true },
  /** Meta tone — slate ladder step 5 (L 0.62), used for per-turn stats, dim hints, diff hunk headers, code comments, "other"/"planning" tool fallbacks, and the neutral "interrupted" verdict. The quietest tone that is still text. */
  meta: { fg: '#7F8790', ansi16: { fg: 'blackBright' } },
  /** Info tone — sky blue, used for ℹ-prefixed ambient notices, status cards, and daemon banners. Owns the ambient-notice channel exclusively. */
  info: { fg: '#5BA8FF' },
  /** File-reference steel-blue — for `@<path>` tokens in the input field. Shifted from teal (h=184°) to slate-blue (h=241°) to separate from `user` (cyan, ΔE was 8.4 → 21.9); reads as "anchor/reference" rather than "user identity." Distinct from `info` (sky-blue) and `caret` (cornflower) by lightness and saturation. */
  fileRef: { fg: '#5B8FA8' },
  /** Heading tone — bold, slate ladder step 1 (L 0.94), used for H2 markdown headings and section titles in help/debug. H1 uses `brand` instead. */
  heading: { fg: '#E4ECF7', bold: true, ansi16: { fg: 'white' } },
  /** Label tone — dim, used for key-value row labels in debug banners. */
  label: { dim: true },
  /** Dim — the terminal's faint attribute, for convenience. */
  dim: { dim: true },
  /** Bold — bold weight, for convenience. */
  bold: { bold: true },
  /** Italic — used for emphasized prose; also paired with thinking tone. */
  italic: { italic: true },
  /** Diff insertion — the `success` green, used for `+` lines in render-only diff blocks. */
  diffAdd: { fg: '#42D380', ansi16: { fg: 'green' } },
  /** Diff deletion — the `error` red, used for `-` lines in render-only diff blocks. */
  diffRemove: { fg: '#FF6362', ansi16: { fg: 'red' } },
  /** Diff hunk header — the `meta` slate, used for `@@ -a,b +c,d @@` lines. Structural scaffolding, not user-side, so it lives in the meta family. */
  diffHunk: { fg: '#7F8790', ansi16: { fg: 'blackBright' } },
  /** Depth-0 spine tone — `│` column at the outermost nesting level. Equivalent to dim on a dark background. */
  spineTone0: { fg: '#6E7681' },
  /** Depth-1 spine tone — `│` column one step deeper; one luminance step darker than depth 0. */
  spineTone1: { fg: '#4A5058' },
  /** Depth-2+ spine tone (floor) — `│` column at depth 2 and beyond; minimum legible tone. */
  spineTone2: { fg: '#30363D' },
  /**
   * Active-agent marker — used for the `◉` turn-root marker and structural
   * connectors on **in-flight** (not yet completed) agent rows in the live
   * overlay. Clearly readable so the currently-running agent name stands out.
   * Contrast with `dim`, which is reserved for completed results and structural
   * scaffolding on committed scrollback rows.
   */
  activeAgent: { fg: '#B0B8C2' },
  /**
   * Dim-completed — semantic alias for `dim`, applied to completed tool results,
   * structural connectors on committed (done) scrollback rows, and outcome
   * preview text. Explicit name makes call-site intent clear when reading code:
   * "this content is dimmed because it is done/structural, not because it is
   * active but subordinate."
   */
  dimCompleted: { dim: true },
  /** Copper for Anthropic model names in the status line. */
  modelProviderAnthropic: { fg: '#E49A7A' },
  /** Teal for OpenAI model names, irrespective of transport. */
  modelProviderOpenAI: { fg: '#61C9BC' },
  /**
   * Model-tier coloring for the `◉` turn-root glyph on subagent head rows.
   * Temperature gradient: warm = expensive, cool = cheap/local.
   * Applied ONLY to the 3-cell `◉  ` glyph — not to the agent name or stats.
   *
   * Design: warm gold → copper → sage → olive, all at OKLCH ~0.72–0.76
   * so the tier markers register without overwhelming the agent name.
   */
  /** Heavy-tier model marker (opus, o3, o4, gpt-4o class) — warm gold. */
  modelTierHeavy: { fg: '#D4A56A' },
  /** Medium-tier model marker (sonnet, gpt-4o-mini class) — copper. */
  modelTierMedium: { fg: '#C4947A' },
  /** Light-tier model marker (haiku, gpt-4.1-mini class) — cool sage. */
  modelTierLight: { fg: '#8AADA3' },
  /** Local-tier model marker (q36, llama, qwen, local openai-compatible) — olive. */
  modelTierLocal: { fg: '#9CA882' },
} satisfies Record<string, Tone>;

/**
 * The role set every theme must supply, derived from the dark table so the
 * themes cannot drift apart in shape: a role missing from `lightTones` or
 * `umberTones` is a compile error.
 */
export type ThemeTones = { readonly [K in keyof typeof darkTones]: Tone };
