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

// Invariant: ABBREV_TOKENS is checked only when the candidate terminator is '.'
// — '!' and '?' have no common abbreviation false-positives.
const ABBREV_TOKENS = /^(Dr|Mr|Mrs|Ms|Prof|Rev|Gen|Gov|Sgt|Sr|Jr|St|vs|etc|Vol|Ch|Dept|Inc|Corp|Ltd|Co|Ave|Blvd|approx|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/i;

/**
 * A3: Extract a session title from the first sentence of the first assistant
 * message. Returns the title string if a sentence boundary is found in `text`,
 * otherwise undefined. A sentence ends at `.`, `!`, or `?` followed by
 * whitespace or end-of-string. Periods after abbreviations (Dr., e.g.) and
 * decimals (1.0) are skipped; a leading list marker (e.g. `1. item`) is also
 * skipped. Only a leading bare digit token is treated as a list marker.
 * The result is trimmed to 118 visible units: 117 Unicode code points + `…`.
 */
export function extractSessionTitle(text: string): string | undefined {
  // Walk each potential sentence terminator and accept the first real one.
  const re = /[.!?\u3002\uff01\uff1f]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const idx = match.index;
    const after = text[idx + 1];
    const isCjk = /^[\u3002\uff01\uff1f]$/.test(match[0]);
    // CJK terminators are self-delimiting (no after-char requirement).
    // ASCII terminators must be followed by whitespace, a closing quote/bracket, or end-of-string.
    if (!isCjk && after !== undefined && !/[\s'"\u2018\u2019\u201c\u201d\)\]\}]/.test(after)) continue;
    // If the char after the terminator is a closing quote/bracket, include it in the candidate.
    const closeChar = !isCjk && after !== undefined && /['"\u2018\u2019\u201c\u201d\)\]\}]/.test(after) ? after : '';
    const candidate = (text.slice(0, idx + 1) + closeChar).trim();
    if (candidate.length === 0 || !/[\p{L}\p{N}]/u.test(candidate)) continue;
    // For '.', reject abbreviation / decimal / list-marker patterns.
    if (match[0] === '.') {
      const before = text.slice(0, idx);
      const tokenMatch = /(\S+)$/.exec(before);
      const token = tokenMatch?.[1] ?? '';
      if (/^\d+$/.test(token) && before.trim() === token) continue; // leading list marker: "1. item"
      if (/\.\w$/.test(token)) continue;           // dotted abbrev: e.g  i.e  a.m
      if (ABBREV_TOKENS.test(token)) continue;     // known abbreviations
    }
    const cps = [...candidate];
    return cps.length <= 120 ? candidate : cps.slice(0, 117).join('') + '\u2026';
  }
  return undefined;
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
      // A3: emit session_info_update with the session title on the first
      // assistant message chunk that completes a sentence. Thinking chunks
      // are skipped — only visible content shapes the conversation title.
      if (chunk.type === 'content' && !st.titleEmitted) {
        const title = extractSessionTitle(chunk.content);
        if (title !== undefined) {
          st.titleEmitted = true;
          const titleUpdate: SessionInfoUpdate = { sessionUpdate: 'session_info_update', title };
          return [update, titleUpdate];
        }
      }
      return [update];
    }
    case 'tool_use_detail': return translateDetail(chunk, st, ctx);
    case 'tool_result': return translateResult(chunk, st, ctx);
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
  const updates: SessionUpdate[] = [];
  if (safeCount(used) && safeCount(size)) {
    updates.push({ sessionUpdate: 'usage_update', used, size,
      ...(!st.costIncomplete && st.cumulativeCostUsd !== undefined
        ? { cost: { amount: st.cumulativeCostUsd, currency: 'USD' as const } } : {}),
    });
  }
  return { updates, stopReason: stopReason(st, metadata) };
}
