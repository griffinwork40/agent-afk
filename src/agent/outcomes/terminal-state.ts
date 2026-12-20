/**
 * Terminal-state parser — shared implementation for facet derivation and
 * the REPL/daemon surfaces.
 *
 * This module owns the PURE parsing logic: no I/O, no globals, no layer
 * imports. The CLI path (`src/cli/commands/interactive/terminal-state.ts`)
 * re-exports everything from here so all existing importers are unaffected.
 *
 * History: the parser originally lived only in the CLI path; #2777 moved it
 * here so `derive.ts` (which lives under `src/agent/` and must not import
 * `src/cli/`) can call the same logic instead of maintaining a divergent
 * inline regex that has different semantics.
 *
 * Design rules (inherited from the original):
 *
 *   - **Conservative.** If we cannot find a clean terminal-state heading at
 *     the tail of the message, return `null`. Better to emit nothing than to
 *     misclassify a chatty turn as terminal.
 *
 *   - **Tail-anchored.** The prompt requires the terminal state to be the
 *     last thing in the turn. We scan the last ~40 lines for the heading;
 *     anything earlier is ignored on purpose.
 *
 *   - **Format-tolerant.** Models drift on bold styling, heading levels,
 *     trailing punctuation, and bullet markers. We accept `**Done**`,
 *     `### Done`, `## Done.`, plain `Done`, and so on, as long as the line is
 *     short and matches the keyword.
 *
 *   - **No invented fields.** We extract only what's literally present.
 *     Missing bullets stay missing — the renderer decides how to handle that.
 *
 * @module agent/outcomes/terminal-state
 */

/**
 * The terminal states named in the AFK end-of-turn protocol.
 *
 * `waiting` means the turn ended while a background job the agent owns
 * (a `bash run_in_background` process or a background subagent) is still
 * running and will wake the session when it settles. It is distinct from
 * `interrupted`, which means the USER halted the work.
 */
export type TerminalKind = 'done' | 'blocked' | 'asking' | 'interrupted' | 'waiting';

/**
 * Parsed representation of a terminal-state declaration.
 *
 * Fields mirror the prompt's per-state contracts. They are best-effort — only
 * the fields the model actually emitted will be present. Consumers (e.g.
 * `verdict-card.ts`) must tolerate missing values.
 */
export interface TerminalState {
  kind: TerminalKind;
  /** Done: "What was done". */
  whatWasDone?: string;
  /**
   * Done: "Delivery" — physical location of the work this turn.
   * One of: uncommitted | committed (<branch>) | pushed (<branch>) |
   * PR #N open | merged (<sha>) | released (<version>).
   * Appends "CI: green | pending | red" when a push occurred.
   * Present only on turns that changed files.
   */
  delivery?: string;
  /** Done: "Evidence that exists". */
  evidence?: string;
  /** Done: "What changed in the world". */
  whatChanged?: string;
  /** Done: "Anything still pending or deferred, with why". */
  deferred?: string;
  /** Done: "Worth doing / recommendation". */
  worthDoing?: string;
  /** Done: "Not checked"; display-only verification limits. */
  notChecked?: string;
  /** Done: "Undo"; present only for changes outside the conversation. */
  undoSteps?: string;
  /**
   * Done: "Assumptions"; any assumption the agent proceeded on after a
   * declined or cancelled ask_question, with rationale. Omitted when no
   * assumptions were made.
   */
  assumptions?: string;
  /** Blocked: "What blocks". */
  whatBlocks?: string;
  /** Blocked: "What must change to unblock". */
  unblockCondition?: string;
  /** Blocked: "What has already been done". */
  alreadyDone?: string;
  /** Asking: the precise question. */
  question?: string;
  /** Asking: "The assumption it resolves". */
  assumption?: string;
  /** Asking: "What you will do once answered". */
  followup?: string;
  /** Interrupted: "What you were doing". */
  whatWasInProgress?: string;
  /** Interrupted: "Where state was saved". */
  stateLocation?: string;
  /** Interrupted: "What resumption requires". */
  resumeRequires?: string;
  /** Waiting: "Waiting on" — the still-running background job (id + what it does). */
  waitingOn?: string;
  /** Waiting: "On wake" — what the agent will do when the job settles. */
  onWake?: string;
  /** Waiting: "Progress" — where the job's progress can be inspected. */
  progressAt?: string;
  /** All non-heading lines under the state header, joined. Useful as a fallback body. */
  rawBody: string;
}

export const TAIL_LINES = 40;

/**
 * Find the character offset in `text` where the terminal-state heading
 * starts (the `**Done**`, `### Blocked`, etc. line). Returns -1 when no
 * terminal state heading is found in the tail region.
 *
 * Used by the markdown stream to strip the terminal-state prose block
 * from the pending buffer before flush, so the verdict card is the sole
 * visible rendering (eliminating the double-render).
 *
 * The search is tail-anchored like `parseTerminalState` — it scans the
 * last `TAIL_LINES` lines and walks backward for the heading.
 *
 * Invariant: this must skip fenced lines exactly as `parseTerminalState`
 * does (both use `fencedLines`). The REPL strips the buffer at this offset
 * and renders the card from `parseTerminalState`; if the two disagreed, a
 * fenced `done` would strip a code block's tail with no card to replace it.
 */
export function findTerminalStateHeadingOffset(text: string): number {
  if (!text) return -1;

  const lines = text.split('\n');
  const isFenced = fencedLines(lines);
  const tailStart = Math.max(0, lines.length - TAIL_LINES);
  const tail = lines.slice(tailStart);

  for (let i = tail.length - 1; i >= 0; i--) {
    if (isFenced[tailStart + i]) continue;
    const line = tail[i] ?? '';
    // Invariant: mirror the indent guard in parseTerminalState — a line
    // indented 4+ spaces is a CommonMark indented code block, not a heading.
    if (line.length - line.trimStart().length >= 4) continue;
    if (lineToKind(line)) {
      // Compute the character offset in the original text. Sum lengths of
      // all lines before `tailStart + i`, plus `tailStart + i` newlines.
      const absoluteIdx = tailStart + i;
      let offset = 0;
      for (let j = 0; j < absoluteIdx; j++) {
        offset += (lines[j]?.length ?? 0) + 1; // +1 for the '\n'
      }
      return offset;
    }
  }
  return -1;
}

/**
 * Mark which lines sit inside a fenced code block (``` or ~~~), delimiter
 * lines included. A forward pass over the WHOLE text, so a fence opened
 * before the tail window is still tracked. A fence closes only on its own
 * marker (CommonMark); an unclosed fence runs to the end of the text.
 *
 * CommonMark rules enforced (#2794):
 *   - Opener: indented 0–3 spaces, followed by a run of 3+ backticks (with no
 *     backtick in the info string) OR 3+ tildes. A line indented 4+ spaces is
 *     a literal indented code block in CommonMark and is NOT a fence opener.
 *   - Closer: same character family as the opener, run length ≥ opener's run,
 *     and bare (no info string — only optional trailing spaces).
 *   - The two character families (backtick, tilde) are independent; a ~~~
 *     line never closes a ``` fence and vice versa.
 */
export function fencedLines(lines: string[]): boolean[] {
  const isFenced: boolean[] = new Array(lines.length).fill(false);
  // When inside a fence: the character (`` ` `` or `~`) and minimum run
  // length required to close it.
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const indent = line.length - line.trimStart().length;
    const rest = line.trimStart();

    if (!fenceChar) {
      // CommonMark §4.5: opener must be indented 0–3 spaces.
      if (indent > 3) continue;

      const ch = rest[0];
      if (ch !== '`' && ch !== '~') continue;

      // Count the run of the opening character.
      let run = 0;
      while (rest[run] === ch) run++;
      if (run < 3) continue;

      // For backtick fences the info string must not contain a backtick.
      // (Tilde fences have no such restriction.)
      const info = rest.slice(run);
      if (ch === '`' && info.includes('`')) continue;

      fenceChar = ch;
      fenceLen = run;
      isFenced[i] = true;
    } else {
      isFenced[i] = true;
      // Closer: same char, run ≥ opener, bare (only trailing spaces/tabs).
      if (indent <= 3 && rest[0] === fenceChar) {
        let run = 0;
        while (rest[run] === fenceChar) run++;
        if (run >= fenceLen && rest.slice(run).trim() === '') {
          fenceChar = '';
          fenceLen = 0;
        }
      }
    }
  }
  return isFenced;
}

/**
 * Attempt to parse a terminal-state declaration from the assistant's final
 * text. Returns `null` when the trailing region does not look like a verdict.
 *
 * The function is tolerant of:
 *   - Bold markers around the state name (`**Done**`, `__Asking__`)
 *   - Markdown headings (`#`, `##`, `###`)
 *   - Trailing punctuation (`Done.`, `Done:`, `Done!`)
 *   - Surrounding whitespace
 *
 * It rejects matches when the keyword appears mid-sentence (e.g. "I'm done
 * with that") by requiring the matching line to be short and to have the
 * keyword as its dominant content.
 */
export function parseTerminalState(text: string): TerminalState | null {
  if (!text) return null;

  const lines = text.split('\n');
  const isFenced = fencedLines(lines);

  const tail = lines.slice(Math.max(0, lines.length - TAIL_LINES));
  const tailOffset = Math.max(0, lines.length - TAIL_LINES);

  // Walk backward looking for the most recent heading-like line that resolves
  // to a terminal kind. The model's own structure puts it last.
  // Skip lines inside fenced code blocks — a bare `done` in a shell for-loop
  // must not be treated as the Done heading.
  let headingIdx = -1;
  let kind: TerminalKind | null = null;

  for (let i = tail.length - 1; i >= 0; i--) {
    if (isFenced[tailOffset + i]) continue;
    const line = tail[i] ?? '';
    // CommonMark §4.6: a line indented 4+ spaces is a literal indented code
    // block, not a heading. lineToKind trims before matching, so without this
    // guard "    Blocked" (4 spaces) would be treated as the Done/Blocked/…
    // heading. fencedLines only tracks fenced (backtick/tilde) blocks, not
    // indented code blocks, so we must guard here.
    if (line.length - line.trimStart().length >= 4) continue;
    const k = lineToKind(line);
    if (k) {
      headingIdx = i;
      kind = k;
      break;
    }
  }

  if (kind === null || headingIdx < 0) return null;

  const bodyLines = tail.slice(headingIdx + 1).map((l) => l.trim());
  // Strip leading/trailing blank lines from the captured body.
  while (bodyLines.length > 0 && bodyLines[0] === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') bodyLines.pop();

  const bullets = extractBullets(bodyLines);
  const rawBody = bodyLines.join('\n').trim();

  return {
    kind,
    rawBody,
    ...mapBulletsToFields(kind, bullets),
  };
}

/**
 * If the line is a short, isolated header naming a terminal state, return
 * that kind. Otherwise null.
 */
function lineToKind(line: string): TerminalKind | null {
  const stripped = line
    .trim()
    // Strip leading markdown heading markers (require trailing whitespace
    // so we don't eat a `#` glued to text — `#tag` is not a heading).
    .replace(/^#{1,6}\s+/, '')
    // Strip a leading bullet glyph followed by required whitespace. The
    // whitespace requirement is load-bearing: without it `**Done**` would
    // see its leading `*` chewed off, breaking the bold-pair stripper below.
    .replace(/^[-•▶▸]\s+/, '')
    .replace(/^\*\s+/, '')
    // Strip surrounding bold/italic markup.
    .replace(/^\*\*(.+?)\*\*$/, '$1')
    .replace(/^__(.+?)__$/, '$1')
    .replace(/^\*(.+?)\*$/, '$1')
    .replace(/^_(.+?)_$/, '$1')
    // Trailing punctuation.
    .replace(/[.:!?\s]+$/, '')
    .trim();

  if (stripped.length === 0 || stripped.length > 24) return null;

  const lower = stripped.toLowerCase();
  if (lower === 'done') return 'done';
  if (lower === 'blocked') return 'blocked';
  if (lower === 'asking') return 'asking';
  if (lower === 'interrupted') return 'interrupted';
  if (lower === 'waiting') return 'waiting';
  return null;
}

interface Bullet {
  /** Lowercased label before the first colon, or '' if none. */
  label: string;
  /** Trimmed value after the first colon, or the whole line if no colon. */
  value: string;
}

/**
 * Walk the captured body and return a flat list of bullets. Recognizes
 * `- foo: bar`, `* foo`, plain `foo: bar` lines, and unlabelled prose.
 *
 * Multi-line prose continuations are merged into the preceding bullet's
 * value. Markdown block continuations retain their line breaks so downstream
 * renderers can still recognize tables, fenced code, and similar constructs.
 */
function extractBullets(bodyLines: string[]): Bullet[] {
  const out: Bullet[] = [];
  for (const raw of bodyLines) {
    const line = raw.trim();
    if (line === '') continue;

    const bulletMatch = /^(?:[-*•▶▸]|\d+[.)])\s+(.*)$/.exec(line);
    const content = bulletMatch ? (bulletMatch[1] ?? '').trim() : line;

    if (!bulletMatch && out.length > 0 && line.length > 0) {
      // Continuation of the previous bullet.
      const prev = out[out.length - 1]!;
      const beginsMarkdownBlock = /^(?:```|~~~|\|.*\||>|#{1,6}\s)/.test(line);
      const insideMarkdownBlock = prev.value.includes('\n');
      const separator = beginsMarkdownBlock || insideMarkdownBlock ? '\n' : ' ';
      prev.value = `${prev.value}${separator}${line}`.trim();
      continue;
    }

    const colonIdx = content.indexOf(':');
    if (colonIdx > 0 && colonIdx < 60) {
      // Models commonly emit `**Label:** value`, placing the colon *inside*
      // the bold span. Splitting on that colon strands the opening `**` on the
      // label and the closing `**` at the head of the value. Strip both:
      // balanced `**label**`/`__label__`, an orphaned leading opener on the
      // label, and an orphaned closer at the value head — the latter only when
      // followed by whitespace, which spares globs (`**/*.ts`) and identifiers
      // (`__init__`) that have no space after the marker.
      const label = content
        .slice(0, colonIdx)
        .trim()
        .replace(/^\*\*(.+?)\*\*$/, '$1')
        .replace(/^__(.+?)__$/, '$1')
        .replace(/^(?:\*\*|__)\s*/, '')
        .toLowerCase();
      const value = content
        .slice(colonIdx + 1)
        .trim()
        // Strip an orphaned bold/underscore opener at the head — the closing
        // half of a `**Label:** value` split.
        .replace(/^(?:\*\*|__)\s/, '')
        // Strip an orphaned bold/underscore closer at the tail — the closing
        // half of a `**Label: value**` split where the entire bullet was one
        // bold span. Only strip when the marker count is odd (genuinely
        // orphaned); an even count means every opener has a closer and the
        // trailing marker is legitimate (e.g. `see **foo.ts**`).
        .replace(/(?:\*\*|__)$/, (m, _offset, s) => {
          const pat = m === '**' ? /\*\*/g : /__/g;
          const count = (s.match(pat) ?? []).length;
          return count % 2 === 1 ? '' : m;
        })
        .trim();
      out.push({ label, value });
    } else {
      out.push({ label: '', value: content });
    }
  }
  return out;
}

/**
 * Map the bullet list onto the kind-specific TerminalState fields. Lookup is
 * by substring on the lowercased label so minor wording drift ("what blocks"
 * vs "what blocks me") still maps. Unlabelled bullets are ignored here — the
 * renderer falls back to `rawBody` when no labelled bullets matched.
 */
function mapBulletsToFields(
  kind: TerminalKind,
  bullets: Bullet[],
): Partial<TerminalState> {
  const find = (...needles: string[]): string | undefined => {
    for (const b of bullets) {
      if (b.label === '') continue;
      for (const n of needles) {
        if (b.label.includes(n)) return b.value !== '' ? b.value : undefined;
      }
    }
    return undefined;
  };

  switch (kind) {
    case 'done': {
      const out: Partial<TerminalState> = {};
      const whatWasDone = find('what was done', 'what i did', 'completed', 'done');
      if (whatWasDone !== undefined) out.whatWasDone = whatWasDone;
      // `'delivery'` is matched by exact label equality only: the needle
      // 'delivery' must not be a substring trigger in `find()` because that
      // function's label.includes() check would also fire on 'deliverable',
      // 'deliver', etc.  Using an exact bullet-label lookup is safer and
      // mirrors the `undoSteps` pattern used just below.
      const delivery = bullets.find((b) => b.label === 'delivery')?.value || undefined;
      if (delivery !== undefined) out.delivery = delivery;
      const evidence = find('evidence', 'artifact', 'output');
      if (evidence !== undefined) out.evidence = evidence;
      const whatChanged = find('what changed', 'world-state', 'world state', 'change');
      if (whatChanged !== undefined) out.whatChanged = whatChanged;
      // `next` is deliberately NOT a needle. A Done block's forward-looking
      // suggestion ("Next steps:", "Suggested next:", "What's next:") is not
      // unfinished work, but `deferred` feeds the facet downgrade
      // (src/agent/facets/derive.downgrade.ts), so a substring hit on `next`
      // marked completed sessions partially_achieved.
      const deferred = find('pending', 'deferred', 'follow-up', 'followup');
      if (deferred !== undefined) out.deferred = deferred;
      const worthDoing = find('worth doing');
      if (worthDoing !== undefined) out.worthDoing = worthDoing;
      // `'assumption'` also appears as a needle in the `'asking'` branch
      // (line ~447) where it matches the "Assumption it resolves" bullet.
      // The two branches are mutually exclusive (switch/case), so there is no
      // collision risk; the needle is safe to reuse here for the Done-state
      // `Assumptions:` directive bullet.
      const assumptions = find('assumption');
      if (assumptions !== undefined) out.assumptions = assumptions;
      const notChecked = find('not checked');
      if (notChecked !== undefined) out.notChecked = notChecked;
      // The canonical directive bullet is the bare `Undo:` label (routing-
      // directive.ts line 115). `find('undo')` would also match incidental
      // labels such as `undone` or `cannot undo` because `String.includes`
      // has no word-boundary awareness. Instead, accept the bare label via an
      // exact-equality check (covers `Undo:` → lowercased `"undo"`) and then
      // fall through to `find` with longer, unambiguous needles for
      // paraphrased model output (`Undo steps:`, `How to undo:`).
      const undoSteps =
        bullets.find((b) => b.label === 'undo')?.value ||
        find('undo steps', 'how to undo') ||
        undefined;
      if (undoSteps !== undefined) out.undoSteps = undoSteps;
      return out;
    }
    case 'blocked': {
      const out: Partial<TerminalState> = {};
      const whatBlocks = find('what blocks', 'blocker', 'blocked by');
      if (whatBlocks !== undefined) out.whatBlocks = whatBlocks;
      const unblockCondition = find('unblock', 'must change', 'to unblock', 'condition');
      if (unblockCondition !== undefined) out.unblockCondition = unblockCondition;
      // Needles must cover the literal directive bullet `What has already
      // been done` (Blocked, line 4) as well as common paraphrases. The
      // original `'already done'` and `'what has been done'` both fail
      // String.includes against the directive label — `'already'` sits
      // between `'what has'` and `'been done'`, breaking continuity for
      // both — so `'has already'` and `'been done'` are the ones that
      // actually catch the directive form. The shorter needles are kept
      // for paraphrased model output.
      const alreadyDone = find(
        'has already',
        'been done',
        'already done',
        'what has been done',
        'progress',
      );
      if (alreadyDone !== undefined) out.alreadyDone = alreadyDone;
      return out;
    }
    case 'asking': {
      const out: Partial<TerminalState> = {};
      const question = find('question', 'asking');
      if (question !== undefined) out.question = question;
      const assumption = find('assumption', 'resolves');
      if (assumption !== undefined) out.assumption = assumption;
      const followup =
        find('once answered', 'follow-up', 'next', 'will do', 'after');
      if (followup !== undefined) out.followup = followup;
      return out;
    }
    case 'interrupted': {
      const out: Partial<TerminalState> = {};
      const whatWasInProgress = find('what you were doing', 'in progress', 'doing', 'task');
      if (whatWasInProgress !== undefined) out.whatWasInProgress = whatWasInProgress;
      const stateLocation = find('state was saved', 'state', 'saved', 'where');
      if (stateLocation !== undefined) out.stateLocation = stateLocation;
      const resumeRequires = find('resumption', 'resume', 'requires');
      if (resumeRequires !== undefined) out.resumeRequires = resumeRequires;
      return out;
    }
    case 'waiting': {
      const out: Partial<TerminalState> = {};
      const waitingOn = find('waiting', 'job');
      if (waitingOn !== undefined) out.waitingOn = waitingOn;
      const onWake = find('wake', 'settles', 'when it');
      if (onWake !== undefined) out.onWake = onWake;
      const progressAt = find('progress', 'inspect', 'log');
      if (progressAt !== undefined) out.progressAt = progressAt;
      return out;
    }
  }
}
