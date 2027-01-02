/**
 * Where a compaction pass cuts history. Split from `compaction.ts`, which
 * re-exports everything here.
 *
 * @module agent/providers/shared/compaction.boundary
 */
import { COMPACT_IN_TURN_NOTE, COMPACT_SUMMARY_HEADER, type CompactionOps } from './compaction.js';

/**
 * Default context-window fullness fraction (0–1) at/above which compaction
 * shrinks its keep-window so a "short but full" session can still be summarized.
 *
 * The keep-window is measured in whole turns, not tokens (see
 * {@link findCompactionBoundary}), so a session with only one or two turns whose
 * tool exchanges have filled the window would otherwise report
 * `history-too-short` / `nothing-to-summarize` and reclaim nothing — no matter
 * how full it is. When usage crosses this fraction, {@link
 * findCompactionBoundaryAdaptive} relaxes the keep-window toward 1 turn so the
 * older turn becomes eligible. Overridable per-provider via
 * `AFK_COMPACT_SHRINK_FRACTION`.
 */
export const DEFAULT_COMPACT_SHRINK_THRESHOLD = 0.7;

/**
 * Locate the index where the kept tail starts. Walk backwards counting fresh
 * user turns; the boundary is the index of the `keepLastN`-th fresh user turn
 * from the end.
 *
 * Returns:
 *   - `-1` when there are fewer than `keepLastN` fresh user turns (caller
 *     treats this as "history too short — no compaction").
 *   - An index `>= 0` otherwise. `messages.slice(boundary)` is the kept tail;
 *     `messages.slice(0, boundary)` is what gets summarized. `0` means the
 *     whole history is within the keep window (nothing older to summarize).
 */
export function findCompactionBoundary<M>(
  messages: ReadonlyArray<M>,
  keepLastN: number,
  ops: CompactionOps<M>,
): number {
  if (keepLastN <= 0) return messages.length;
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg !== undefined && ops.isFreshUserTurn(msg)) {
      count += 1;
      if (count === keepLastN) return i;
    }
  }
  return -1;
}

/**
 * Boundary selection with a token-fullness fallback — the turn-level
 * half of {@link planCompactionCut}, which the compaction core uses.
 *
 * Normally returns `findCompactionBoundary(messages, keepLastN, ops)`. But when
 * that is a no-op (`<= 0`: fewer than `keepLastN` fresh user turns, or nothing
 * older than the keep window) AND the context window is at/above
 * `shrinkAtFraction` full, the keep-window is progressively shrunk toward 1 so
 * an older-but-recent turn becomes eligible to summarize. This is what lets
 * `/compact` (and auto-compaction) reclaim space on a "short but full" session —
 * e.g. two turns whose tool exchanges have filled the window — instead of
 * reporting `history-too-short` / `nothing-to-summarize` and shrinking nothing.
 *
 * Safety: every candidate is still a {@link findCompactionBoundary} result, i.e.
 * a fresh-user-turn index, so the kept tail never *starts* with an orphaned
 * tool_result and the provider's tool_use/tool_result pairing is preserved.
 *
 * A single-turn session cannot be helped here (its one user turn IS the kept
 * tail, so shrinking to `keepLastN=1` still lands the boundary at 0); the base
 * no-op boundary is returned unchanged and {@link planCompactionCut} cuts inside
 * the turn instead. Passing `usedFraction = 0` (unknown usage) also disables the
 * fallback, preserving the legacy turn-count-only behavior.
 */
export function findCompactionBoundaryAdaptive<M>(
  messages: ReadonlyArray<M>,
  keepLastN: number,
  ops: CompactionOps<M>,
  usedFraction: number,
  shrinkAtFraction: number = DEFAULT_COMPACT_SHRINK_THRESHOLD,
): number {
  const boundary = findCompactionBoundary(messages, keepLastN, ops);
  if (boundary > 0) return boundary;
  if (usedFraction < shrinkAtFraction) return boundary;
  // Window is (near) full but the turn-count keep-window found nothing older to
  // summarize. Relax it toward 1 so the newest fresh user turn becomes the kept
  // tail and everything before it is summarized.
  for (let n = keepLastN - 1; n >= 1; n--) {
    const shrunk = findCompactionBoundary(messages, n, ops);
    if (shrunk > 0) return shrunk;
  }
  return boundary;
}

/** A kept tail holding more than this share of history frees too little to help a full window. */
const MAX_KEPT_TAIL_SHARE = 0.5;

/** Share of history a cut inside a turn aims to keep as its most recent rounds. */
const IN_TURN_KEEP_SHARE = 0.25;

/**
 * Least a cut inside a turn must free, in characters: about the 2k tokens a
 * summary may cost. Freeing less would report success on a history no smaller.
 */
const MIN_IN_TURN_FREED_CHARS = 8_000;

/** Messages `[summary, ack]` that every pass puts in front of history. */
export const PREAMBLE_LENGTH = 2;

/** Nominal size of one image (about 1.5k tokens). Its base64 length says nothing about its cost. */
export const IMAGE_SIZE_CHARS = 6_000;

/** One planned cut. `boundary <= 0` means nothing to summarize (see {@link findCompactionBoundary}). */
export interface CompactionCut<M> {
  /** Index where the kept tail starts. */
  boundary: number;
  /**
   * User messages before `boundary` that belong to the turn it cuts through:
   * the opening request and anything typed mid-turn. Carried over verbatim.
   */
  pinned: M[];
}

/**
 * Plan a compaction cut: {@link findCompactionBoundaryAdaptive}, plus a cut
 * between tool rounds when that is not enough.
 *
 * User messages alone cannot bound a long agentic turn: one request followed by
 * 200 tool rounds has no older turn to summarize, and with one short older turn
 * the "compacted" history would still be almost as large. So once the window is
 * at/above `shrinkAtFraction` full and the kept tail would hold more than half
 * of history, cut inside the newest turn instead and keep only its last rounds.
 * That turn's user messages are carried, unless they are what fills the window
 * and a newer message can stand without them.
 *
 * Invariant: the cut always lands on a fresh user message or an assistant
 * message. Tool results come after the assistant message that requested them,
 * so neither side of the cut can hold half of a tool_use/tool_result pair.
 */
export function planCompactionCut<M>(
  messages: ReadonlyArray<M>,
  keepLastN: number,
  ops: CompactionOps<M>,
  usedFraction: number,
  shrinkAtFraction: number = DEFAULT_COMPACT_SHRINK_THRESHOLD,
): CompactionCut<M> {
  const base = findCompactionBoundaryAdaptive(messages, keepLastN, ops, usedFraction, shrinkAtFraction);
  const isFull = usedFraction >= shrinkAtFraction;
  const size = (list: ReadonlyArray<M>): number => list.reduce((sum, m) => sum + ops.sizeChars(m), 0);
  const summary = messages[0] === undefined ? '' : ops.renderMessage(messages[0]);
  // Messages an earlier pass put in front of history. A cut that removes only
  // these would replace a summary with a summary of itself.
  const firstNew = summary.includes(COMPACT_SUMMARY_HEADER) ? PREAMBLE_LENGTH : 0;
  // Below the threshold only whole turns are dropped, except that messages an
  // earlier pass carried stay carried while their turn is still being cut.
  const carries = isFull || summary.includes(COMPACT_IN_TURN_NOTE);
  const freedBy = (cut: CompactionCut<M>): number =>
    size(messages.slice(firstNew, cut.boundary)) - size(cut.pinned);
  /** The cut at `boundary`, or `undefined` when it would free too little to be worth a summary. */
  const cutAt = (boundary: number): CompactionCut<M> | undefined => {
    if (boundary <= firstNew) return undefined;
    const cut = { boundary, pinned: carries ? userMessagesOfCutTurn(messages, boundary, ops) : [] };
    return cut.pinned.length > 0 && freedBy(cut) < MIN_IN_TURN_FREED_CHARS ? undefined : cut;
  };
  const none: CompactionCut<M> = { boundary: Math.min(base, 0), pinned: [] };
  if (!isFull) return cutAt(base) ?? none;

  const newest = findCompactionBoundary(messages, 1, ops);
  const cut = cutAt(relieveHeavyTail(messages, base, ops)) ?? cutAt(newest) ?? cutAt(base);
  // Carrying can itself keep the window full: a huge message cancelled before
  // the newest one looks like part of the same turn. When carried messages are
  // why too little is freed, summarize everything before the newest message.
  const carriedTooMuch = cut === undefined
    || size(cut.pinned) > size(messages.slice(firstNew)) * MAX_KEPT_TAIL_SHARE;
  if (carriedTooMuch && newest > firstNew) {
    const uncarried: CompactionCut<M> = { boundary: newest, pinned: [] };
    const needed = cut === undefined ? MIN_IN_TURN_FREED_CHARS : freedBy(cut) + 1;
    if (freedBy(uncarried) >= needed) return uncarried;
  }
  return cut ?? none;
}

/** Move `base` later when the tail it keeps is too large; `base` when no later cut exists. */
function relieveHeavyTail<M>(messages: ReadonlyArray<M>, base: number, ops: CompactionOps<M>): number {
  const sizes = messages.map((m) => ops.sizeChars(m));
  const sizeFrom = (index: number): number => sizes.slice(index).reduce((sum, n) => sum + n, 0);
  const total = sizeFrom(0);
  const fits = (index: number): boolean => index > 0 && sizeFrom(index) <= total * MAX_KEPT_TAIL_SHARE;
  if (fits(base)) return base;
  const newestTurn = findCompactionBoundary(messages, 1, ops);
  if (newestTurn < 0) return base;
  if (fits(newestTurn)) return newestTurn;

  let cut = -1;
  let kept = 0;
  for (let i = messages.length - 1; i > newestTurn; i--) {
    kept += sizes[i] ?? 0;
    const msg = messages[i];
    if (msg === undefined || !ops.isRoundStart(msg)) continue;
    // The newest round is always kept whole, whatever its size.
    if (cut !== -1 && kept > total * IN_TURN_KEEP_SHARE) break;
    cut = i;
  }
  return cut > newestTurn + 1 ? cut : base;
}

/**
 * User messages of the turn that `boundary` cuts through, oldest first, with
 * text stored beside tool results lifted into a message of its own; empty when
 * `boundary` starts a turn. A turn starts at a fresh user message that opens
 * history or follows an assistant message, ignoring bridges. One that follows a
 * tool result was typed while the turn was running, or after an interrupt;
 * history does not tell those apart. Carrying one message too many is harmless
 * unless it is huge, which {@link planCompactionCut} handles.
 */
function userMessagesOfCutTurn<M>(messages: ReadonlyArray<M>, boundary: number, ops: CompactionOps<M>): M[] {
  const isFresh = (i: number): boolean => {
    const msg = messages[i];
    return msg !== undefined && ops.isFreshUserTurn(msg);
  };
  const startsTurn = (i: number): boolean => {
    if (!isFresh(i)) return false;
    let p = i - 1;
    while (p >= 0 && ops.isBridge?.(messages[p]!) === true) p--;
    const previous = messages[p];
    return previous === undefined || ops.isRoundStart(previous);
  };
  const found: M[] = [];
  if (startsTurn(boundary)) return found;
  for (let i = boundary - 1; i >= 0; i--) {
    const msg = messages[i];
    const typed = msg === undefined || isFresh(i) ? msg : ops.queuedUserText?.(msg);
    if (typed !== undefined) found.unshift(typed);
    if (startsTurn(i)) break;
  }
  return found;
}
