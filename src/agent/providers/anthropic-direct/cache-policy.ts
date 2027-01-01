/**
 * Prompt-cache policy for the `anthropic-direct` provider.
 *
 * Stamps `cache_control: { type: 'ephemeral', ttl }` breakpoints on the
 * last block of `system` and on the last content block of the last
 * `messages[]` entry. The Anthropic Messages API caches in order
 * `tools` → `system` → `messages`, so a single end-of-system breakpoint
 * implicitly caches the tool schemas too. The end-of-messages breakpoint
 * floats forward each call; cache lookup walks back over prefix-hash
 * matches up to a 20-block window, so the moving marker still hits prior
 * cache writes within a tool-use loop and across consecutive turns.
 *
 * Both helpers are non-mutating. The marker MUST NOT leak into stored
 * history — `query.ts` keeps a single `messages: MessageParam[]` array
 * across turns, and an accumulating set of `cache_control` markers would
 * break prefix-hash matching on subsequent calls.
 *
 * `clampBreakpoints` enforces the Anthropic 4-breakpoint limit across the
 * full request (system + tools + messages). See its doc comment for the
 * removal priority that applies when the assembled params exceed the limit.
 *
 * @module agent/providers/anthropic-direct/cache-policy
 */
import type {
  AssistantMessageParam,
  ContentBlockParam,
  MessageParam,
  UserMessageParam,
} from '@anthropic-ai/sdk/resources';
import { env } from '../../../config/env.js';

const TTL_DEFAULT: '5m' | '1h' = '1h';

/**
 * Default TTL used for the **message-history** breakpoint in forked child
 * sessions (depth ≥ 1). Subagents issue requests seconds apart and finish in
 * minutes, so they do not need the 1-hour cache lifetime — which costs 2× the
 * base input rate — when 1.25× buys the same prefix reuse across all tool-use
 * rounds in a single subagent run.
 *
 * The system/tools breakpoint always stays at the operator-configured TTL (1h
 * by default) so the shared framework prefix can still be reused across
 * sessions and sibling forks. Anthropic requires longer-TTL breakpoints to
 * precede shorter ones, which system-then-messages satisfies.
 *
 * See issue #5415 for the cost evidence backing this default.
 */
const CHILD_MESSAGES_TTL: '5m' | '1h' = '5m';

/**
 * Anthropic's hard limit on `cache_control` breakpoints across the entire
 * request (tools + system + messages combined). Exceeding this causes a 400.
 */
export const MAX_CACHE_BREAKPOINTS = 4;

/**
 * Cache is on by default. Disable for the session by setting
 * `AFK_DISABLE_PROMPT_CACHE` to `1` / `true`.
 *
 * When `opts.baseUrl` is a non-empty string the session is running against a
 * local Anthropic-compatible shim, which rarely honors `cache_control` and
 * may 400 on the unknown field. Caching is force-disabled in that mode
 * regardless of the env var.
 */
export function isCacheEnabled(opts?: { baseUrl?: string }): boolean {
  if (typeof opts?.baseUrl === 'string' && opts.baseUrl.length > 0) {
    return false;
  }
  const raw = env.AFK_DISABLE_PROMPT_CACHE;
  if (raw === undefined || raw.length === 0) return true;
  const v = raw.toLowerCase();
  return !(v === '1' || v === 'true' || v === 'yes' || v === 'on');
}

/**
 * Default TTL is `'1h'` (matches `agent-afk`'s daemon and Telegram surfaces
 * which often idle past the 5m window). Override with
 * `AFK_PROMPT_CACHE_TTL=5m`. Any other value falls back to the default.
 */
export function getCacheTtl(): '5m' | '1h' {
  const raw = env.AFK_PROMPT_CACHE_TTL;
  if (raw === '5m') return '5m';
  if (raw === '1h') return '1h';
  return TTL_DEFAULT;
}

/**
 * Inter-round gap threshold (ms) above which a forked child upgrades its
 * message-history cache TTL from `'5m'` to `'1h'`.
 *
 * When a tool call runs longer than 5 minutes the `'5m'` cache write from the
 * previous round will have expired before the next request fires, forcing a
 * full context rewrite at the more-expensive 1.25× write rate anyway. Upgrading
 * to `'1h'` for that one request pays the 2× write rate but guarantees the
 * cache entry survives the long pause — a net saving whenever the same prefix
 * is reused at least once more in the remaining tool-use rounds.
 *
 * The threshold is set to the 5-minute TTL window minus a small safety margin
 * (10 s) to avoid a race where the cache entry expires just as the next request
 * arrives.
 *
 * @internal — exported for unit tests only; not part of the public API.
 */
export const LONG_INTER_ROUND_THRESHOLD_MS = 5 * 60 * 1000 - 10_000; // 4m50s

/**
 * Contract: TTL for the **message-history** cache breakpoint.
 *
 * Returns `'5m'` for forked child sessions (`isForkedChild = true`) unless
 * `AFK_PROMPT_CACHE_TTL` is set explicitly — operator override always wins.
 * Top-level sessions receive the full `'1h'` default so the operator context
 * survives long idle waits between human turns.
 *
 * The system/tools breakpoint uses `getCacheTtl()` and stays at `'1h'` so the
 * shared framework prefix is still reusable across sibling forks and date
 * rollovers. Anthropic requires longer-TTL breakpoints to precede shorter ones;
 * system-then-messages satisfies this. See issue #5415.
 */
export function getMessagesTtl(isForkedChild: boolean): '5m' | '1h' {
  const raw = env.AFK_PROMPT_CACHE_TTL;
  // Explicit operator override wins in every context.
  if (raw === '5m') return '5m';
  if (raw === '1h') return '1h';
  // Forked children default to the cheap 5-minute tier; top-level sessions
  // keep the full 1-hour default so the operator context survives idle waits.
  return isForkedChild ? CHILD_MESSAGES_TTL : TTL_DEFAULT;
}

/**
 * Contract: effective TTL for the **message-history** cache breakpoint,
 * accounting for long inter-round gaps.
 *
 * Identical to {@link getMessagesTtl} except when ALL of the following hold:
 *  - the session is a forked child (`isForkedChild = true`),
 *  - no `AFK_PROMPT_CACHE_TTL` override is set,
 *  - `lastRequestStartedAt` is provided (an earlier request of this turn was
 *    sent, so a `'5m'` messages entry was written at roughly that time), and
 *  - the wall-clock gap since then is at least
 *    {@link LONG_INTER_ROUND_THRESHOLD_MS} (≈ 4m 50s).
 *
 * In that case the result is upgraded to {@link getCacheTtl} (`'1h'`): the
 * previous `'5m'` entry has likely expired, so this request rewrites the prefix
 * at full write cost anyway, and the longer TTL keeps it alive for the rest of
 * the run. See issue #5415.
 *
 * Invariant: the result never exceeds `getCacheTtl()` — the upgrade returns
 * `getCacheTtl()` itself, and every other `'1h'` path is `getMessagesTtl`'s.
 * So a `'1h'` result implies the system breakpoint is `'1h'` too, which is
 * exactly what {@link isExtendedCacheTtlActive} keys the beta header on. The
 * single-authority coupling therefore holds for the gap path without that
 * predicate needing to know about inter-round gaps (pinned by tests in
 * `cache-policy.test.ts` and `extended-cache-ttl-beta.test.ts`).
 */
export function getEffectiveMessagesTtl(
  isForkedChild: boolean,
  lastRequestStartedAt?: number,
): '5m' | '1h' {
  const base = getMessagesTtl(isForkedChild);
  // Already at the long tier — no upgrade needed. The `base === '1h'` branch
  // covers every path that already returns '1h':
  //   • top-level sessions (isForkedChild=false, no override)
  //   • AFK_PROMPT_CACHE_TTL='1h' (operator override, any context)
  // When AFK_PROMPT_CACHE_TTL='5m', getMessagesTtl returns '5m' AND getCacheTtl()
  // also returns '5m', so `return getCacheTtl()` below would yield the same '5m'
  // as `return base`. The guard is therefore redundant and is intentionally absent.
  if (base === '1h') return base;
  if (
    lastRequestStartedAt !== undefined &&
    Date.now() - lastRequestStartedAt >= LONG_INTER_ROUND_THRESHOLD_MS
  ) {
    return getCacheTtl();
  }
  return base;
}

/**
 * Contract: true exactly when a request will carry a `ttl: '1h'` breakpoint,
 * i.e. when the header layer MUST negotiate `extended-cache-ttl-2025-04-11`
 * for that TTL to be honored. Sole authority for that coupling — header
 * assembly (`buildRequestHeaders`) asks this rather than re-deriving the
 * enablement/TTL pair, so "asks for 1h" and "sends the activating beta" can
 * never diverge.
 *
 * Both branches matter:
 *  - cache disabled (local shim via `baseUrl`, or `AFK_DISABLE_PROMPT_CACHE`)
 *    → no breakpoint is stamped, so the beta must NOT be sent (keeps the
 *    local-mode invariant that no `anthropic-beta` reaches a shim).
 *  - `AFK_PROMPT_CACHE_TTL=5m` → the 5m default needs no beta.
 *
 * Covers the message-history breakpoint too: neither `getMessagesTtl` nor the
 * gap-upgraded `getEffectiveMessagesTtl` (#5415) ever returns a TTL longer than
 * `getCacheTtl()`, so whenever any breakpoint asks for `'1h'` this is true.
 */
export function isExtendedCacheTtlActive(opts?: { baseUrl?: string }): boolean {
  return isCacheEnabled(opts) && getCacheTtl() === '1h';
}

/**
 * Return a new array where the last block carries
 * `cache_control: { type: 'ephemeral', ttl }`. Returns the input unchanged
 * when the array is empty or when the tail is a thinking block (the SDK
 * does not accept `cache_control` on thinking/redacted_thinking).
 *
 * Caches `tools + system` together when used on the `system` array.
 */
export function withSystemBreakpoint(
  blocks: ContentBlockParam[],
  ttl: '5m' | '1h',
): ContentBlockParam[] {
  if (blocks.length === 0) return blocks;
  const tail = blocks[blocks.length - 1]!;
  const stamped = stampCacheControl(tail, ttl);
  if (stamped === tail) return blocks;
  return [...blocks.slice(0, -1), stamped];
}

/**
 * Return a new array where the last message has its last content block
 * carrying `cache_control: { type: 'ephemeral', ttl }`. Returns the input
 * unchanged when the array is empty.
 *
 * String-content tails are converted to a single text block carrying the
 * marker (the API accepts both string and content-block forms; the marker
 * lives only on blocks).
 *
 * Critically non-mutating: callers in the tool-use loop hold a reference
 * to the canonical messages array, and any leakage of `cache_control`
 * back into stored history would accumulate markers across iterations and
 * break prefix-hash matching.
 */
export function withMessagesBreakpoint(
  messages: MessageParam[],
  ttl: '5m' | '1h',
): MessageParam[] {
  if (messages.length === 0) return messages;
  const tail = messages[messages.length - 1]!;
  // Invariant: SystemMessageParam.content was narrowed to string | TextBlockParam[]
  // in SDK v1.0, making ContentBlockParam[] spreads a TS2322 error for that arm.
  // Cache breakpoints are only meaningful on user/assistant turns anyway — system
  // content is stamped separately via withSystemBreakpoint — so we skip system
  // messages rather than stamp them.
  if (tail.role === 'system') return messages;
  const stampedTail = stampLastContent(tail, ttl);
  if (stampedTail === tail) return messages;
  return [...messages.slice(0, -1), stampedTail];
}

function stampLastContent(
  msg: UserMessageParam | AssistantMessageParam,
  ttl: '5m' | '1h',
): UserMessageParam | AssistantMessageParam {
  const content = msg.content;
  if (typeof content === 'string') {
    if (content.length === 0) return msg;
    return {
      ...msg,
      content: [
        {
          type: 'text',
          text: content,
          cache_control: { type: 'ephemeral', ttl },
        },
      ],
    };
  }
  if (!Array.isArray(content) || content.length === 0) return msg;
  const last = content[content.length - 1]!;
  const stamped = stampCacheControl(last, ttl);
  if (stamped === last) return msg;
  return { ...msg, content: [...content.slice(0, -1), stamped] };
}

/**
 * Stamp `cache_control` on a single block. Returns the block unchanged
 * when its type doesn't accept `cache_control` (thinking variants), so
 * callers can swap-or-keep without an extra check.
 */
function stampCacheControl(
  block: ContentBlockParam,
  ttl: '5m' | '1h',
): ContentBlockParam {
  if (block.type === 'thinking' || block.type === 'redacted_thinking') {
    return block;
  }
  return { ...block, cache_control: { type: 'ephemeral', ttl } };
}

/**
 * True when a content block carries an active `cache_control` breakpoint.
 * The field can be `null` (API-level opt-out) or absent — only a non-null
 * `{ type: 'ephemeral' }` value counts as a breakpoint.
 */
function blockHasBreakpoint(block: { cache_control?: { type: string } | null }): boolean {
  return block.cache_control != null;
}

/** Strip `cache_control` from a single content block (non-mutating). */
function stripBreakpoint(block: ContentBlockParam): ContentBlockParam {
  if (!('cache_control' in block)) return block;
  const { cache_control: _cc, ...rest } = block as ContentBlockParam & { cache_control?: unknown };
  return rest as ContentBlockParam;
}

/**
 * Count `cache_control` breakpoints across the full request payload
 * (system blocks + tool definitions + message content blocks).
 *
 * Exported for unit tests; callers should use `clampBreakpoints` instead.
 */
export function countBreakpoints(params: {
  system?: readonly ContentBlockParam[];
  tools?: readonly CacheableToolLike[];
  messages: readonly MessageParam[];
}): number {
  let count = 0;
  for (const blk of params.system ?? []) {
    // ThinkingBlockParam and redacted_thinking have no cache_control field.
    if (blk.type !== 'thinking' && blk.type !== 'redacted_thinking' && blockHasBreakpoint(blk as { cache_control?: { type: string } | null })) {
      count++;
    }
  }
  for (const tool of params.tools ?? []) {
    if (blockHasBreakpoint(tool)) count++;
  }
  for (const msg of params.messages) {
    const content = msg.content;
    if (typeof content === 'string') continue;
    if (Array.isArray(content)) {
      for (const blk of content) {
        if (typeof blk === 'object' && blk !== null && blockHasBreakpoint(blk as { cache_control?: { type: string } | null })) {
          count++;
        }
      }
    }
  }
  return count;
}

/**
 * Minimal shape required of any tool entry passed to `clampBreakpoints`.
 * The function only reads and strips `cache_control`; all other fields are
 * preserved verbatim via the generic `T` parameter, so callers with a
 * concrete tool type (e.g. `WireToolDef`) receive the same type back without
 * a re-cast.
 */
export interface CacheableToolLike {
  name: string;
  cache_control?: { type: string } | null;
}

/**
 * Guard the Anthropic 4-breakpoint limit across the full request (tools +
 * system + messages). If the assembled params would exceed `MAX_CACHE_BREAKPOINTS`,
 * strips the lowest-value breakpoints deterministically — without throwing —
 * so the request always succeeds.
 *
 * **Removal priority** (highest value → kept first, lowest value → dropped first):
 *
 * 1. `messages` end breakpoint — kept last: it floats to the newest context
 *    every turn and drives prefix-hash matching within the tool-use loop.
 * 2. `system` end breakpoint — kept second: implicitly covers all tool schemas
 *    (Anthropic caches tools → system → messages in order).
 * 3. Earlier `system` breakpoints — kept third: stable-prefix blocks reuse the
 *    most tokens across sessions, subagent forks, and date rollovers.
 * 4. `tools` breakpoints — dropped first: already covered by the system end.
 * 5. Earlier `messages` breakpoints — dropped next: older turns are least likely
 *    to produce a prefix-hash hit on subsequent calls.
 *
 * The generic `T` preserves the caller's tool element type so callers with a
 * concrete wire type (e.g. `WireToolDef`) receive `T[]` back and need no
 * re-cast at the call site.
 *
 * Non-mutating: returns the input unchanged when no clamping is needed.
 */
export function clampBreakpoints<T extends CacheableToolLike>(params: {
  system?: readonly ContentBlockParam[];
  tools?: readonly T[];
  messages: readonly MessageParam[];
}): {
  system?: readonly ContentBlockParam[];
  tools?: readonly T[];
  messages: readonly MessageParam[];
} {
  const total = countBreakpoints(params);
  if (total <= MAX_CACHE_BREAKPOINTS) return params;

  let toRemove = total - MAX_CACHE_BREAKPOINTS;

  // Step 1: strip tool breakpoints (lowest value — covered by system end).
  let tools = params.tools;
  if (toRemove > 0 && tools !== undefined) {
    const stripped: T[] = [];
    for (const t of tools) {
      if (toRemove > 0 && blockHasBreakpoint(t)) {
        const { cache_control: _cc, ...rest } = t;
        // Safe cast: `CacheableToolLike` declares `cache_control` as optional,
        // so `Omit<T, 'cache_control'> ⊆ T` structurally — stripping an
        // optional field cannot produce a value that is missing a required one.
        // A future `T` with a *required* `cache_control` would need to revisit
        // this assumption (the cast would still compile but the callee would
        // receive an incomplete object).
        stripped.push(rest as T);
        toRemove--;
      } else {
        stripped.push(t);
      }
    }
    tools = stripped;
  }

  // Step 2: strip earlier message content breakpoints (keep only the last one).
  let messages = params.messages;
  if (toRemove > 0) {
    // Collect all (msgIdx, blockIdx) pairs that carry a breakpoint, oldest first.
    const msgMarkers: Array<{ msgIdx: number; blockIdx: number }> = [];
    for (let mi = 0; mi < messages.length; mi++) {
      const content = messages[mi]!.content;
      if (!Array.isArray(content)) continue;
      for (let bi = 0; bi < content.length; bi++) {
        const blk = content[bi]!;
        if (typeof blk === 'object' && blk !== null && blockHasBreakpoint(blk as { cache_control?: { type: string } | null })) {
          msgMarkers.push({ msgIdx: mi, blockIdx: bi });
        }
      }
    }
    // Protect the LAST breakpoint (end-of-messages) — strip the rest oldest-first.
    const toStrip = msgMarkers.slice(0, Math.min(toRemove, Math.max(0, msgMarkers.length - 1)));
    if (toStrip.length > 0) {
      const msgsCopy = messages.map((m) => ({ ...m }));
      for (const { msgIdx, blockIdx } of toStrip) {
        const content = msgsCopy[msgIdx]!.content;
        if (!Array.isArray(content)) continue;
        const blk = content[blockIdx];
        if (blk === undefined || typeof blk !== 'object' || blk === null) continue;
        const stripped = stripBreakpoint(blk as ContentBlockParam);
        msgsCopy[msgIdx]!.content = [
          ...content.slice(0, blockIdx),
          stripped,
          ...content.slice(blockIdx + 1),
        ] as typeof content;
        toRemove--;
      }
      messages = msgsCopy;
    }
  }

  // Step 3: strip earlier system breakpoints (keep only the last one).
  let system = params.system;
  if (toRemove > 0 && system !== undefined && system.length > 0) {
    // Find all indices with a breakpoint; protect the last one.
    const sysMarkers: number[] = [];
    for (let i = 0; i < system.length; i++) {
      if (blockHasBreakpoint(system[i]! as { cache_control?: { type: string } | null })) {
        sysMarkers.push(i);
      }
    }
    const toStrip = sysMarkers.slice(0, Math.min(toRemove, Math.max(0, sysMarkers.length - 1)));
    if (toStrip.length > 0) {
      const sysCopy = [...system];
      for (const idx of toStrip) {
        sysCopy[idx] = stripBreakpoint(sysCopy[idx]!);
        toRemove--;
      }
      system = sysCopy;
    }
  }

  return { system, tools, messages };
}
