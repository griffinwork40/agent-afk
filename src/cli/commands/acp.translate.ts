import type { OutputEvent } from '../../agent/types/session-types.js';
import type { ToolUseDetailChunk, ToolResultChunk, ToolDiffChunk } from '../../agent/types/message-types.js';
import type {
  CurrentModeUpdate, FinishedTurn, SessionInfoUpdate, SessionUpdate, TranslatorContext, TranslatorState, TurnMetadata,
  TranslatorToolState, ToolCallStart, StopReason,
} from './acp.wire.js';
import { toolKind, toolTitle, toolLocations } from './acp.tool-kind.js';
import { translateDiff } from './acp.diff.js';
import { inputRecord } from './acp.translate.paths.js';
import { isClosedByTurnEnd } from './acp.translate.terminal.js';
import { boundedContent, boundedRawInput, boundedResult, boundStartDisplay, parseToolInput } from './acp.translate.bounds.js';

// Kept on the session state, not in a second global singleton/map. Public
// callers may pass an ordinary TranslatorState; the extension is optional.
const doneMetadata = Symbol('acp.doneMetadata');
type LocalState = TranslatorState & { [doneMetadata]?: TurnMetadata };

export function createTranslatorState(): TranslatorState {
  return { tools: new Map(), cancelled: false, cumulativeCostUsd: 0 };
}

function newTool(name: string): TranslatorToolState {
  const kind = toolKind(name);
  return { name, announced: false, content: [], status: kind === 'read' || kind === 'search' ? 'in_progress' : 'pending' };
}

/** A call the session will run without asking is already running when first announced. */
function initialStatus(st: TranslatorState, tool: TranslatorToolState): TranslatorToolState['status'] {
  if (!tool.name || st.requiresConsent === undefined) return tool.status;
  // D10: a read/search kind targeting a path outside the cwd is asked, so it starts pending too.
  return st.requiresConsent(tool.name, inputRecord(tool.input)) ? 'pending' : 'in_progress';
}

function startTool(id: string, tool: TranslatorToolState, ctx: TranslatorContext): ToolCallStart {
  tool.announced = true;
  const rawInput = boundedRawInput(tool.input);
  return boundStartDisplay({
    sessionUpdate: 'tool_call', toolCallId: id, title: toolTitle(tool.name, tool.input, ctx.cwd),
    ...(tool.name ? { name: tool.name } : {}), kind: toolKind(tool.name),
    status: tool.status, content: [...tool.content], locations: toolLocations(tool.name, tool.input, ctx.cwd),
    ...(rawInput !== undefined ? { rawInput } : {}),
  });
}

function translateDetail(chunk: ToolUseDetailChunk, st: TranslatorState, ctx: TranslatorContext): SessionUpdate[] {
  if (chunk.pending || !chunk.toolUseId) return [];
  const existing = st.tools.get(chunk.toolUseId);
  const tool = existing ?? newTool(chunk.toolName || '');
  const previousName = tool.name;
  const previousInput = JSON.stringify(tool.input);
  if (chunk.toolName) tool.name = chunk.toolName;
  const parsed = parseToolInput(chunk.toolInputRaw);
  if (parsed !== undefined) tool.input = parsed;
  st.tools.set(chunk.toolUseId, tool);
  if (!existing) tool.status = initialStatus(st, tool);
  if (!tool.announced) return [startTool(chunk.toolUseId, tool, ctx)];
  // Permission may already have painted/approved the call. Enrich a settled
  // detail without emitting a second start or regressing its status.
  if (previousName === tool.name && previousInput === JSON.stringify(tool.input)) return [];
  const { sessionUpdate: _tag, status: _status, content: _content, ...fields } = startTool(chunk.toolUseId, tool, ctx);
  return [{ sessionUpdate: 'tool_call_update', ...fields }];
}

function translateResult(chunk: ToolResultChunk, st: TranslatorState, ctx: TranslatorContext): SessionUpdate[] {
  if (!chunk.toolUseId) return [];
  // A call already closed at turn end keeps its one terminal update.
  if (isClosedByTurnEnd(st, chunk.toolUseId)) return [];
  const tool = st.tools.get(chunk.toolUseId) ?? newTool('');
  st.tools.set(chunk.toolUseId, tool);
  const updates: SessionUpdate[] = tool.announced ? [] : [startTool(chunk.toolUseId, tool, ctx)];
  const text = boundedResult(chunk.content);
  tool.status = chunk.isError ? 'failed' : 'completed';
  // A result replaces an earlier result, but never erases accumulated diffs.
  const previous = tool.content.filter(item => item.type === 'diff' ||
    (item.type === 'content' && item.content.type === 'text' && item.content.text === 'Diff omitted: exceeds transport limit'));
  tool.content = boundedContent([...previous, { type: 'content', content: { type: 'text', text } }]);
  updates.push({ sessionUpdate: 'tool_call_update', toolCallId: chunk.toolUseId, status: tool.status, rawOutput: text, content: [...tool.content] });
  return updates;
}

function translateToolDiff(chunk: ToolDiffChunk, st: TranslatorState, ctx: TranslatorContext): SessionUpdate[] {
  if (!chunk.toolUseId || isClosedByTurnEnd(st, chunk.toolUseId)) return [];
  const tool = st.tools.get(chunk.toolUseId);
  if (!tool?.announced) return [];
  const diffs = translateDiff(chunk.diff, tool.input, ctx.cwd);
  if (diffs.length === 0) return [];
  tool.content = boundedContent([...tool.content, ...diffs]);
  // Content replaces the collection. No status here: diffs often arrive AFTER
  // the result, and must not turn completed/failed back into in_progress.
  return [{ sessionUpdate: 'tool_call_update', toolCallId: chunk.toolUseId, content: [...tool.content] }];
}

// Grapheme segmenter used for truncation — built once at module load, not per call.
const segmenter = new Intl.Segmenter();

// Invariant: ABBREV_TOKENS is checked only when the candidate terminator is '.'
// — '!' and '?' have no common abbreviation false-positives.
const ABBREV_TOKENS = /^(Dr|Mr|Mrs|Ms|Prof|Rev|Gen|Gov|Sgt|Sr|Jr|St|vs|etc|Vol|Ch|Dept|Inc|Corp|Ltd|Co|Ave|Blvd|approx|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/i;

/** Most text scanned for a title; keeps the scan linear in practice. */
const TITLE_SCAN_CAP = 2000;

/**
 * A3: Extract a session title from the first sentence of the first assistant
 * message. Returns the title string if a sentence boundary is found in `text`,
 * otherwise undefined. A sentence ends at `.`, `!`, or `?` followed by
 * whitespace, a closing quote/bracket (`'"'"'"\u2018\u2019\u201c\u201d)\]}`) or
 * end-of-string; CJK full-stop terminators (`\u3002\uff01\uff1f`) are
 * self-delimiting. Periods after abbreviations (Dr., e.g.) and decimals (1.0)
 * are skipped; a leading list marker (e.g. `1. item`) is also skipped. Only a
 * leading bare digit token is treated as a list marker.
 * The result is trimmed to 118 visible units: 117 Unicode grapheme clusters + `…`.
 * Note: `etc` is in ABBREV_TOKENS, so a real sentence ending in "etc." merges
 * with the next one. This is a deliberate trade-off (false negatives preferred
 * over false positives for common abbreviations).
 *
 * Pass `complete = false` while more text may still arrive: an ASCII terminator
 * at the very end is then not a boundary yet, because it may be the middle of
 * `3.5` or `foo.ts`.
 */
export function extractSessionTitle(text: string, complete = true): string | undefined {
  // Cap the scan to the first 2000 characters. A real sentence always
  // ends within the opening prose; without a cap
  // the rejected-period loop over text.slice(0, idx) is O(n²) in the worst
  // case (e.g. 'Dr. ' repeated): 100 k chars → ~3 s, 400 k chars → ~53 s.
  const scanText = text.length > TITLE_SCAN_CAP ? text.slice(0, TITLE_SCAN_CAP) : text;
  // Walk each potential sentence terminator and accept the first real one.
  const re = /[.!?\u3002\uff01\uff1f]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(scanText)) !== null) {
    const idx = match.index;
    // `text[idx + 1]` reads the full (uncapped) text intentionally: the regex
    // scans only `scanText` (capped at TITLE_SCAN_CAP), but the character that
    // follows the terminator may lie just past the cap boundary and must not be
    // treated as end-of-string when it is not.
    const after = text[idx + 1];
    const isCjk = /^[\u3002\uff01\uff1f]$/.test(match[0]);
    // CJK terminators are self-delimiting (no after-char requirement).
    // ASCII terminators must be followed by whitespace, a closing quote/bracket, or end-of-string.
    if (!isCjk && after !== undefined && !/[\s'"\u2018\u2019\u201c\u201d\)\]\}]/.test(after)) continue;
    if (!isCjk && after === undefined && !complete) return undefined;
    // If the char after the terminator is a closing quote/bracket, include it in the candidate.
    const closeChar = !isCjk && after !== undefined && /['"\u2018\u2019\u201c\u201d\)\]\}]/.test(after) ? after : '';
    const candidate = (scanText.slice(0, idx + 1) + closeChar).trim();
    if (candidate.length === 0 || !/[\p{L}\p{N}]/u.test(candidate)) continue;
    // For '.', reject abbreviation / decimal / list-marker patterns.
    if (match[0] === '.') {
      const before = scanText.slice(0, idx);
      const tokenMatch = /(\S+)$/.exec(before);
      const token = tokenMatch?.[1] ?? '';
      if (/^\d+$/.test(token) && before.trim() === token) continue; // leading list marker: "1. item"
      if (/\.\w$/.test(token)) continue;           // dotted abbrev: e.g  i.e  a.m
      if (ABBREV_TOKENS.test(token)) continue;     // known abbreviations
    }
    // Truncate at 117 grapheme clusters (not code points) so ZWJ emoji and
    // combining-mark sequences are never split. trimEnd() removes any trailing
    // space that would otherwise appear immediately before `…`.
    const graphemes = [...segmenter.segment(candidate)];
    if (graphemes.length <= 120) return candidate;
    return graphemes.slice(0, 117).map(s => s.segment).join('').trimEnd() + '\u2026';
  }
  return undefined;
}

/**
 * A3: add streamed text to the title buffer and return the title update once a
 * sentence completes. Pass `complete` when the current run of text is over (tool
 * call, thinking, end of turn): the buffer is scanned to its end, then dropped,
 * so text from two separate runs is never joined into one title.
 */
function scanForTitle(st: TranslatorState, added: string, complete: boolean): SessionInfoUpdate[] {
  if (st.titleEmitted) return [];
  const prev = st.titleAccum ?? '';
  const text = (prev + added).slice(0, TITLE_SCAN_CAP);
  st.titleAccum = complete ? undefined : text;
  // Already scanned to the cap without a sentence: rescanning cannot help.
  if (text.length === 0 || prev.length >= TITLE_SCAN_CAP) return [];
  const title = extractSessionTitle(text, complete);
  if (title === undefined) return [];
  st.titleEmitted = true;
  st.titleAccum = undefined;
  return [{ sessionUpdate: 'session_info_update', title }];
}

export function translateOutputEvent(ev: OutputEvent, st: TranslatorState, ctx: TranslatorContext): SessionUpdate[] {
  if (ev.type === 'done') {
    if (ev.metadata !== undefined) (st as LocalState)[doneMetadata] = ev.metadata;
    return [];
  }
  // A4: plan-mode transitions → current_mode_update so inferay can render the
  // plan-mode indicator without parsing assistant text.
  if (ev.type === 'plan_mode') {
    const modeUpdate: CurrentModeUpdate = { sessionUpdate: 'current_mode_update', currentModeId: ev.mode };
    return [modeUpdate];
  }
  // Model-fallback switch notice: emit exactly once per switch as a message
  // chunk.  ACP has no dedicated notice wire type; the notice text carries all
  // the information a client needs to surface the switch (from/to/reason in
  // `fallback.text`).  Apart from the safety warning below, all
  // other notice kinds are lifecycle-only and have no ACP wire equivalent.
  if (ev.type === 'notice' && ev.kind === 'model-fallback' && ev.text.length > 0) {
    const noticeUpdate: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: ev.text },
    };
    return [noticeUpdate];
  }
  // Also translated: a safety warning the person must see. Agent text is the only channel clients display; it never becomes
  // the session title.
  if (ev.type === 'notice' && ev.kind === 'sandbox-unavailable') {
    return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n\n⚠ ${ev.text}\n\n` } }];
  }
  // A retry streams the reply again from the start; drop the partial text.
  if (ev.type === 'stream_retry') st.titleAccum = undefined;
  // Final message events duplicate streamed text. Summary/progress/lifecycle
  // markers are not provider reasoning and have no advertised ACP equivalent.
  if (ev.type !== 'chunk') return [];
  const chunk = ev.chunk;
  switch (chunk.type) {
    case 'content':
    case 'thinking': {
      // An empty chunk carries nothing and some clients render it as a blank bubble.
      if (chunk.content.length === 0) return [];
      const update: SessionUpdate = { sessionUpdate: chunk.type === 'content' ? 'agent_message_chunk' : 'agent_thought_chunk', content: { type: 'text', text: chunk.content } };
      // A3: the title is the first complete sentence of visible text. Thinking
      // never shapes it, and ends the current run of text.
      return chunk.type === 'content'
        ? [update, ...scanForTitle(st, chunk.content, false)]
        : [...scanForTitle(st, '', true), update];
    }
    case 'tool_use_detail': return [...scanForTitle(st, '', true), ...translateDetail(chunk, st, ctx)];
    case 'tool_result': return [...scanForTitle(st, '', true), ...translateResult(chunk, st, ctx)];
    case 'tool_diff': return translateToolDiff(chunk, st, ctx);
    default: return [];
  }
}

function stopReason(st: TranslatorState, meta: TurnMetadata | undefined): StopReason {
  if (st.cancelled || meta?.stopReason === 'interrupted' || meta?.stopReason === 'cancelled') return 'cancelled';
  if (['max_tokens', 'length', 'max_output_tokens'].includes(meta?.stopReason ?? '')) return 'max_tokens';
  if (['tool_use_loop_capped', 'max_turn_requests', 'max_turns_exceeded'].includes(meta?.stopReason ?? '') || meta?.resultSubtype === 'error_max_turns') return 'max_turn_requests';
  if (meta?.stopReason === 'refusal' || meta?.stopReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function safeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Reset the per-turn title accumulator. Called by `finishTurn` on every normal
 * exit, and exported so `runPromptTurn` can call it on the failure path where
 * `finishTurn` is never reached.
 */
export function clearTurnTitle(st: TranslatorState): void {
  st.titleAccum = undefined;
}

export function finishTurn(st: TranslatorState, meta?: TurnMetadata): FinishedTurn {
  const metadata = meta ?? (st as LocalState)[doneMetadata];
  delete (st as LocalState)[doneMetadata];
  const cost = metadata?.totalCostUsd;
  const cumulative = st.cumulativeCostUsd ?? 0;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && Number.isFinite(cumulative + cost) && cumulative >= 0) {
    st.cumulativeCostUsd = cumulative + cost;
  } else st.costIncomplete = true;
  const used = metadata?.usage?.['context_window_tokens'];
  const size = st.contextWindowSize;
  // A3: a one-sentence reply ends here, and nothing may carry into the next turn.
  // scanForTitle runs first so it can emit the title from any buffered text.
  // clearTurnTitle then drops whatever remains: scanForTitle returns early when
  // titleEmitted is already true and does not touch titleAccum in that case.
  const updates: SessionUpdate[] = scanForTitle(st, '', true);
  clearTurnTitle(st);
  if (safeCount(used) && safeCount(size)) {
    updates.push({ sessionUpdate: 'usage_update', used, size,
      ...(!st.costIncomplete && st.cumulativeCostUsd !== undefined
        ? { cost: { amount: st.cumulativeCostUsd, currency: 'USD' as const } } : {}),
    });
  }
  return { updates, stopReason: stopReason(st, metadata) };
}
