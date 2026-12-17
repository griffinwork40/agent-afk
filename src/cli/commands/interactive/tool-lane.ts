import { mergeAgentLabel } from './tool-lane.labels.js';
import { formatSkillIdentity, type SkillIdentity } from '../../_lib/skill-identity-format.js';
import type { ToolResultChunk } from '../../../agent/types/message-types.js';
import { SUBAGENT_TOOLS, SKILL_TOOLS } from '../../tool-category.js';
import { formatToolLine, formatToolResultLine } from './tool-lane-format.js';
import type { DiffPayload } from '../../../utils/diff.js';
import { stripAnsi } from '../../display.js';
import {
  freshToolEntry,
  type ToolEntry,
  type TextEntry,
  type Entry,
} from './tool-lane-render.js';
import type { ToolLaneFlash } from './tool-lane-flash.js';
import { liveChildAgentCount, trailingCompletedRootToolName } from './tool-lane.queries.js';
import { renderToolLaneOverlay } from './tool-lane-overlay.js';
import { propagateChildFailure as propagateChildFailureIn } from './tool-lane.ancestry.js';
import { elapsedDisplayNeedsUpdate } from './tool-lane.elapsed-check.js';
import {
  flushSource as flushSourceImpl,
  flushCompletedRoots as flushCompletedRootsImpl,
  flush as flushImpl,
} from './tool-lane.flush.js';
import { resolveModelTier } from './tool-lane-model-tier.js';

// Re-export types from render module for consumers
export type { ToolEntry, TextEntry, Entry };

/**
 * Maximum number of root-level tool entries to render in the live overlay.
 * Long multi-tool turns (e.g. 14 tool calls over 2 minutes) otherwise
 * accumulate a row per tool, filling the screen. When the count exceeds
 * this cap, {@link ToolLane.getOverlay} elides the oldest *completed* root
 * entries — in-progress entries are always shown so the user can see what's
 * currently running. Scrollback (via {@link ToolLane.flush}) is unaffected.
 */
export const MAX_OVERLAY_ROOTS = 6;

/**
 * Buffers tool-use starts and results during execution, renders them as an
 * ephemeral overlay, and flushes a grouped compact summary to scrollback.
 * Mirrors ThinkingLane: overlay shows live detail, scrollback gets headlines.
 *
 * Also stores subagent text-content children (kind: 'text') under their
 * synthetic Agent parent; the streaming renderer drives these via
 * {@link upsertTextChild} and {@link removeTextChildrenUnder} so a subagent's
 * narration renders nested under its Agent entry alongside its tool calls.
 */
export class ToolLane {
  private entries = new Map<string, Entry>();
  private order: string[] = [];
  private agentIdStack: string[] = [];
  /**
   * Synthetic ids absorbed by a prior {@link flushSource} call. Checked in
   * {@link addStartWithAgentContext} to drop tool events whose parent was
   * already committed to scrollback — prevents orphan roots in committed
   * scrollback when a still-running child calls into a deleted parent lane row.
   *
   * Populated by {@link flushSource} (via {@link ToolLaneFlushHost.absorbedIds});
   * cleared by {@link flush} when the whole lane is reset at turn end.
   */
  private absorbedIds = new Set<string>();
  /**
   * Tracks the last displayed elapsed-second value per in-flight tool entry so
   * {@link checkElapsedDisplayNeedsUpdate} can detect second-boundary crossings
   * without repainting on every 80 ms tick. Keyed by `toolUseId`; entries are
   * cleared lazily (on the next scan) once the tool resolves or is removed.
   */
  private lastElapsedSecond = new Map<string, number>();

  /**
   * Live tool-activity state (Phase 2, issue #516).
   *
   * Set by {@link notifyToolActivity} when a `tool-activity` event arrives.
   * `toolUseIds` is the set of calls the dispatcher reports as RUNNING right
   * now; `activeCount` is that set's size (≥ 2). The overlay renders a `∥i/N`
   * badge on each in-flight row whose `toolUseId` is a member, using `toolIndex`
   * to show the 1-based position of each call within the wave.
   *
   * Invariant: this is replaced wholesale on every update and cleared when the
   * dispatcher reports fewer than two active calls — the lane never infers
   * membership or decay on its own, because only the dispatcher can observe
   * what is actually running. That is why {@link addResult} does NOT clear it:
   * a result arriving is not evidence about the remaining set, and guessing
   * there was the source of stale/sticky badges.
   *
   * `null` when no parallel wave is in flight.
   */
  private activeTools: { activeCount: number; toolUseIds: Set<string>; toolIndex: Map<string, number> } | null = null;

  /**
   * Optional flash tracker for 150ms glyph pulses on tool completion.
   * Set by `StreamRenderer.arm()` after the OverlayComposer is ready.
   * `null` on non-TTY surfaces (no overlay to repaint) and in tests.
   */
  flash: ToolLaneFlash | null = null;

  /**
   * The most recent `capturePath` from any bash tool result with a captured
   * output file. Updated in {@link addResult} when `chunk.capturePath` is
   * present. Used by the Ctrl+G viewer to open the last capture without
   * requiring the user to know the exact file path.
   */
  private lastCapturePath: string | undefined = undefined;

  /** Return the most recent bash capture path, or `undefined` if none. */
  getLastCapturePath(): string | undefined { return this.lastCapturePath; }

  /**
   * When `true`, completed subagent blocks are flushed to scrollback in
   * compact form: agent header + Done summary + any errored tool children.
   * The full tool-call tree is suppressed because it was already visible
   * in the live overlay while the agent ran.
   *
   * Set to `true` by `StreamRenderer` when running on a TTY surface.
   * Left `false` (default) on non-TTY surfaces (logs, CI) so the full
   * tree appears in the only output channel available.
   */
  compactScrollback = false;

  addStart(toolUseId: string, toolName: string, toolInput: string): void {
    // Strip ANSI from toolInput at storage time: it originates from LLM
    // tool_use blocks and can carry OSC/CSI escapes that would render
    // verbatim through palette.dim() on breadcrumb paths (see
    // tool-lane-render.ts renderOverlayChildren and getOverlay below).
    // Stripping once at storage covers every downstream surface.
    const safeInput = stripAnsi(toolInput);
    const prefix = formatToolLine(toolName + safeInput);
    const agentContext = this.agentIdStack.at(-1) ?? undefined;
    const entry = freshToolEntry(toolUseId, toolName, safeInput, prefix, agentContext);
    this.entries.set(toolUseId, entry);
    this.order.push(toolUseId);
    if (SUBAGENT_TOOLS.has(toolName)) {
      this.agentIdStack.push(toolUseId);
    }
  }

  /**
   * Like {@link addStart} but the caller specifies `agentContext` directly
   * instead of consulting the FIFO `agentIdStack`. Used by the skill-streaming
   * renderer to nest sub-agent tool calls under their synthesized
   * `Agent(...)` parent — stack-based nesting can't disambiguate "which agent
   * does this child belong to?" when multiple agents are active simultaneously.
   *
   * Does NOT push onto `agentIdStack`. Mixing this method with `addStart`
   * inside the same parent context is supported — the stack-based path
   * remains the natural way to track sequential nesting (the main turn
   * handler), while explicit-context is the natural way to track
   * concurrent fan-out.
   */
  addStartWithAgentContext(
    toolUseId: string,
    toolName: string,
    toolInput: string,
    agentContext: string | undefined,
    maxWidth?: number,
    model?: string,
  ): void {
    // Drop events whose agentContext was absorbed by a prior flushSource.
    // The parent's lane row no longer exists; creating a child under it would
    // produce a dangling agentContext that surfaces as an orphan root in
    // committed scrollback. The overlay loses live detail for that child, but
    // scrollback stays clean — this is the Direction 2 trade-off chosen in #4329.
    if (agentContext !== undefined && this.absorbedIds.has(agentContext)) return;
    // Same rationale as addStart: strip ANSI at storage time so LLM-emitted
    // escapes can't reach palette.dim() on any downstream render surface.
    const safeInput = stripAnsi(toolInput);
    const existing = this.entries.get(toolUseId);
    if (existing?.kind === 'tool') {
      existing.toolInput = safeInput;             // stripped, untruncated — preserved for flush()
      existing.prefix = formatToolLine(toolName + safeInput, maxWidth);  // truncated prefix for overlay
      if (agentContext !== undefined) existing.agentContext = agentContext;
      if (model !== undefined) { existing.model = model; existing.modelTier = resolveModelTier(model); }
      return;
    }
    const prefix = formatToolLine(toolName + safeInput, maxWidth);
    const entry = freshToolEntry(toolUseId, toolName, safeInput, prefix, agentContext, model);
    this.entries.set(toolUseId, entry);
    this.order.push(toolUseId);
  }

  /**
   * Update-only relabel of an EXISTING tool entry's display input (the stall
   * annotation / heartbeat path). Returns `false` and does nothing when the
   * entry is absent.
   *
   * Invariant: this never creates an entry. An absent id means the agent's
   * block was already committed to scrollback — usually absorbed into an
   * ancestor's flushSource block — and re-creating it would leave a ghost
   * root that later commits as a separate block below its parent's Done row.
   * Use {@link addStartWithAgentContext} only where creation is intended.
   */
  annotateIfPresent(toolUseId: string, toolName: string, toolInput: string): boolean {
    if (!this.hasEntry(toolUseId)) return false;
    this.addStartWithAgentContext(toolUseId, toolName, toolInput, undefined);
    return true;
  }

  /** In-flight nesting children directly under `parentId`. See {@link liveChildAgentCount}. */
  countLiveChildAgents(parentId: string): number {
    return liveChildAgentCount(this.entries, parentId);
  }

  mergeAgentLabel(parentToolUseId: string, label: string, maxWidth?: number): boolean {
    return mergeAgentLabel(this.entries, parentToolUseId, label, maxWidth);
  }

  /** Attach the resolved model string to an existing entry for ◉ tier coloring. */
  setModel(toolUseId: string, model: string): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind === 'tool') { entry.model = model; entry.modelTier = resolveModelTier(model); }
  }

  /** Update display only; never mutate the actual tool invocation. */
  setSkillIdentity(toolUseId: string, identity: SkillIdentity): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind !== 'tool' || !SKILL_TOOLS.has(entry.toolName)) return;
    entry.toolInput = `(${formatSkillIdentity(identity, 240)})`;
    entry.prefix = formatToolLine(entry.toolName + entry.toolInput);
  }

  /** Update an existing entry's nesting, without changing its identity. */
  setAgentContext(toolUseId: string, agentContext: string | undefined): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind === 'tool') {
      if (agentContext === undefined) {
        delete entry.agentContext;
      } else {
        entry.agentContext = agentContext;
      }
    }
  }

  /**
   * Attach a summary line to an `Agent` (tool) entry, rendered after its
   * children by {@link ToolLane.flush}. Used by the streaming renderer to
   * surface a `Done (...)` line on synthesized concurrent-mode Agent entries.
   * No-op if the entry doesn't exist or is a text entry.
   */
  setAgentResultSummary(toolUseId: string, summary: string): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind === 'tool') entry.agentResultSummary = summary;
  }

  /**
   * Propagate a child-failure signal upward through the ancestor chain.
   *
   * Starting from `failedId`, walks the `agentContext` links to find each
   * live ancestor NESTING_TOOLS entry and increments its `failedChildCount`.
   * This allows the live overlay to show a compact badge (e.g. `⚠ 2`) on
   * every ancestor row so an operator can spot nested failures at a glance
   * without scrolling the entire tree.
   *
   * Called by the stream-renderer's error handler immediately after the
   * errored agent entry receives its synthetic result.
   *
   * Invariant: only NESTING_TOOLS entries (Agent / skill / compose / Task)
   * receive the badge — plain leaf tools cannot act as parents so the field
   * is never set on them. Non-existent or already-flushed ancestors are
   * silently skipped (the walk stops when the agentContext lookup misses).
   */
  propagateChildFailure(failedId: string): void {
    propagateChildFailureIn(this.entries, failedId);
  }

  /**
   * Set (or clear with `undefined`) the in-place thinking tail on an entry.
   * Rendered as a dim italic continuation line under the entry's prefix in
   * the live overlay only — never in {@link ToolLane.flush}, since scrollback
   * is post-mortem and the thinking summary belongs in `agentResultSummary`.
   * No-op if the entry doesn't exist or is a text entry.
   */
  setThinkingTail(toolUseId: string, tail: string | undefined): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind !== 'tool') return;
    if (tail === undefined) {
      delete entry.thinkingTail;
    } else {
      entry.thinkingTail = tail;
    }
  }

  /**
   * Set (or clear with `undefined`) the live bash output tail on an entry.
   * Called by the stream-renderer orchestrator when the bash tool's
   * RollingTailBuffer fires a throttled notification (issue #1506).
   *
   * Rendered as dim italic continuation lines under the in-flight bash row in
   * the live overlay only — never in {@link ToolLane.flush}, because scrollback
   * is post-mortem. Cleared immediately (set to `undefined`) when the command
   * completes or is aborted so the tail row disappears on the next repaint.
   *
   * No-op if the entry doesn't exist or is a text entry.
   */
  setBashOutputTail(toolUseId: string, tail: string | undefined): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind !== 'tool') return;
    if (tail === undefined) {
      delete entry.outputTail;
    } else {
      entry.outputTail = tail;
    }
  }

  addResult(toolUseId: string, chunk: ToolResultChunk): void {
    const entry = this.entries.get(toolUseId);
    // Clear previewDiff on the same tick as result — preview is now obsolete.
    // Stamp finishedAt so the overlay can freeze the elapsed display for
    // completed entries instead of letting it drift on every repaint.
    if (entry?.kind === 'tool') { entry.result = chunk; entry.previewDiff = undefined; entry.finishedAt = Date.now(); }
    if (this.agentIdStack.at(-1) === toolUseId) {
      this.agentIdStack.pop();
    }
    // Track the most recent bash capture path for the Ctrl+G viewer (#1505).
    if (chunk.capturePath !== undefined) this.lastCapturePath = chunk.capturePath;
    // Deliberately does NOT touch `activeTools`. The dispatcher is the only
    // observer of what is actually running and pushes a fresh snapshot on every
    // start and settle (see notifyToolActivity), so inferring the live set from
    // arriving results would race that authoritative feed and re-introduce the
    // sticky badge this design removes.
    //
    // Flash: mark the glyph as flashing for 150ms so the overlay renderer can
    // apply a bold highlight on the next frame. The flash-on repaint fires
    // naturally (the caller always calls setComposedOverlay after addResult);
    // the flash-off repaint is triggered by ToolLaneFlash.onRepaint.
    this.flash?.flashTool(toolUseId);
  }

  /**
   * Record the tool calls currently RUNNING (Phase 2, issue #516).
   *
   * Called by the streaming renderer for each `tool-activity` event. Replaces
   * the previous snapshot wholesale, so {@link getOverlay} always badges the
   * genuinely-in-flight rows and nothing else. The overlay reads `activeTools`
   * on every repaint, so the change lands on the next frame.
   *
   * Invariant: an `activeCount < 2` update CLEARS the badge rather than
   * rendering `[×1]` or `[×0]`. The dispatcher's reporting rule already drops
   * the single-active frame, so this is both the belt and the braces: whether
   * the surface hears "1 active" or hears nothing until "0 active", the badge
   * ends up absent, and a stale wave can never outlive its execution.
   *
   * @param activeCount      Number of handlers running right now.
   * @param activeToolUseIds Ids of the calls running right now.
   */
  notifyToolActivity(activeCount: number, activeToolUseIds: string[]): void {
    if (activeCount < 2) {
      this.activeTools = null;
      return;
    }
    const toolIndex = new Map<string, number>();
    for (let i = 0; i < activeToolUseIds.length; i++) {
      toolIndex.set(activeToolUseIds[i]!, i + 1); // 1-based position
    }
    this.activeTools = { activeCount, toolUseIds: new Set(activeToolUseIds), toolIndex };
  }

  /**
   * Attach a render-only diff payload to an existing tool entry. Called by
   * the streaming consumer when a `tool_diff` chunk arrives — sidecar to
   * the preceding `tool_result` chunk, keyed by `toolUseId`. No-op if the
   * entry doesn't exist (event arrived after the lane flushed) or is a
   * text entry (defensive — diffs only apply to tool entries).
   */
  addDiff(toolUseId: string, diff: DiffPayload): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind === 'tool') entry.diff = diff;
  }

  /**
   * Attach a pre-execution diff preview to an in-flight tool entry. Called by
   * the edit-preview hook at PreToolUse time, before the edit executes.
   * No-op if the entry doesn't exist or is not a tool entry.
   *
   * The preview is rendered in the live overlay only (while `!entry.result`).
   * It does NOT appear in scrollback (flush). Once the tool_result arrives
   * and the post-execution diff sidechannel takes over, the preview is no
   * longer shown.
   */
  addPreviewDiff(toolUseId: string, diff: DiffPayload): void {
    const entry = this.entries.get(toolUseId);
    if (entry?.kind === 'tool') entry.previewDiff = diff;
  }

  /**
   * Create or replace the `text` of a {@link TextEntry} child. Used by the
   * streaming renderer to drive a subagent's live narration under its
   * synthetic Agent entry — each content delta calls this with the
   * accumulated text buffer.
   */
  upsertTextChild(toolUseId: string, agentContext: string, text: string): void {
    const existing = this.entries.get(toolUseId);
    if (existing?.kind === 'text') {
      existing.text = text;
      existing.agentContext = agentContext;
      return;
    }
    const entry: TextEntry = { kind: 'text', toolUseId, text, agentContext };
    this.entries.set(toolUseId, entry);
    this.order.push(toolUseId);
  }

  /**
   * Remove every {@link TextEntry} whose `agentContext` equals the given
   * parent id. Used by the streaming renderer to enforce "last block wins"
   * — when a new subagent text block starts (after a `tool_use_detail`
   * interrupt), any prior text under the same Agent is dropped.
   */
  removeTextChildrenUnder(agentContext: string): void {
    const toRemove: string[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.kind === 'text' && entry.agentContext === agentContext) {
        toRemove.push(id);
      }
    }
    for (const id of toRemove) {
      this.entries.delete(id);
    }
    if (toRemove.length > 0) {
      const removed = new Set(toRemove);
      this.order = this.order.filter((id) => !removed.has(id));
    }
  }

  /**
   * Check whether any in-flight tool entry's displayed elapsed counter has
   * advanced to a new second since the last call. Returns `true` when at
   * least one entry's elapsed display has changed — the caller should mark
   * the tool-lane overlay slot dirty to trigger a repaint.
   *
   * Called by `checkPauseAnnotations` on every 80 ms tick so silent tool
   * commands (those that emit no events) still display a live elapsed counter.
   * Tracks per-entry last-seen second in {@link lastElapsedSecond}; stale
   * entries (completed or removed) are pruned on each scan.
   *
   * Intentionally does NOT count seconds below {@link ELAPSED_GRACE_MS}: the
   * grace-period branch of `formatElapsed` emits an empty string, so there is
   * nothing to repaint until the grace period expires.
   */
  checkElapsedDisplayNeedsUpdate(): boolean {
    return elapsedDisplayNeedsUpdate(this.entries, this.order, this.lastElapsedSecond);
  }

  hasPending(): boolean {
    return this.entries.size > 0;
  }

  /**
   * Returns `true` if `id` is registered as a `tool` entry (not a text entry).
   * Used by the streaming renderer to distinguish a registered tool_use_id
   * (a valid nesting parent — e.g. a compose entry) from an arbitrary
   * session UUID that happens to be set as `meta.parentId` on regular
   * subagents. Without this gate, the parentId-as-tool-use-id fallback
   * orphans Agent entries by setting `agentContext` to an unregistered key.
   */
  hasEntry(id: string): boolean {
    const entry = this.entries.get(id);
    return entry?.kind === 'tool';
  }

  /**
   * Returns the toolUseId of the most-recent live `SKILL_TOOLS` entry in the
   * lane (scanning `order` from newest to oldest), or `undefined` if none.
   *
   * Used by the orchestrator's skill-nesting gate: when a skill-dispatch turn
   * is active (`ctx.activeSkillName` set) and the model dispatches a NESTING
   * tool (`agent`, `Agent`, `Task`, `compose`), this id becomes the
   * `agentContext` so the subagent nests under the skill spine instead of
   * anchoring a second root.
   *
   * "Live" means the entry is still present in `this.entries` — flushed
   * entries no longer appear in the lane and are not valid nesting parents.
   */
  findLastSkillEntryId(): string | undefined {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const id = this.order[i]!;
      const entry = this.entries.get(id);
      if (entry?.kind === 'tool' && SKILL_TOOLS.has(entry.toolName)) {
        return id;
      }
    }
    return undefined;
  }

  /**
   * Returns the toolName of the trailing completed *flat* root — the most
   * recent entry (scanning {@link order} newest→oldest) that is a leaf tool
   * with a result and no `agentContext` — or `undefined` when that trailing
   * root is in-flight, is a NESTING tool, or the lane has no such root.
   *
   * Drives the orchestrator's cross-flush run-accumulation gate: when the
   * incoming tool matches this name (and no thinking phase is pending), the
   * eager per-tool flush is skipped so consecutive same-tool roots stay in the
   * lane and commit as one grouped `toolName ×N` block via
   * {@link flushCompletedRoots} → {@link renderGroupedRootTools}. Returns
   * undefined for NESTING roots so dispatch tools (which commit via their own
   * subagent-done path) never trigger a hold, and undefined for an in-flight
   * trailing root so parallel blocks keep their existing accumulate-then-flush
   * behavior untouched.
   */
  peekTrailingCompletedRootToolName(): string | undefined {
    return trailingCompletedRootToolName(this.entries, this.order);
  }

  getOverlay(): string {
    return renderToolLaneOverlay(this.entries, this.order, this.activeTools, this.flash, MAX_OVERLAY_ROOTS);
  }

  /**
   * Flush only the entries belonging to a single source — identified by
   * `parentId` (the synthetic Agent tool-use ID). Collects the parent entry
   * and all descendants (children + grandchildren via `agentContext`), removes
   * them from the lane, and renders via {@link formatAgentSummary}.
   *
   * Other sources' entries remain in the lane and continue to render in the
   * live overlay. Used by the subagent done-event path so parallel sub-agents
   * don't steal each other's entries.
   *
   * Nesting preservation: if the targeted source has surviving in-lane
   * ancestors (e.g. a `skill` parent that hasn't yet completed), the flushed
   * block is indented `ancestorDepthOf(parentId)` levels deeper than root so
   * the committed scrollback visually aligns with the live overlay's nesting.
   * Without this, a subagent that finishes inside a still-running skill would
   * commit at the root indent and visually "escape" its parent — a classic
   * unparenting bug. See pattern card on ordered-sequences governed by
   * append-only scrollback: indent must be resolved at commit time, never
   * after.
   *
   * Eager ancestor-header emission: before committing the child's block,
   * walks the ancestor chain (outermost first) and emits the header line for
   * any ancestor that has not yet been committed to scrollback
   * (entry.headerEmitted !== true). Each emitted header is marked
   * `headerEmitted = true` so subsequent sibling `flushSource` calls and
   * the dispose-time `flush()` do NOT re-emit it. This ensures the
   * ancestor's visual frame header always appears ABOVE its first child in
   * append-only scrollback, regardless of when the ancestor resolves.
   */
  flushSource(parentId: string, homeDir?: string): string[] {
    // Cast: ToolLane satisfies ToolLaneFlushHost structurally; private modifiers
    // prevent the direct assignment. The cast is safe: the flush helpers only
    // access the declared fields (entries, order, compactScrollback), all present.
    return flushSourceImpl(this as unknown as import('./tool-lane.flush.js').ToolLaneFlushHost, parentId, homeDir);
  }

  /**
   * Selective sibling of {@link flush}: commit ONLY root entries whose
   * dispatch has resolved (entry.result !== undefined), leaving in-flight
   * roots (and their descendants) in the lane for future calls.
   *
   * Used by {@link flushToolLaneToScrollback} on every orchestrator content
   * chunk — the previous behavior (`flush()` nuking everything) was
   * destroying still-running subagent rows when the orchestrator emitted
   * prose interleaved with subagent dispatches. With selective removal,
   * completed roots commit to scrollback in causal order while live
   * subagent rows survive in the overlay.
   *
   * Semantics:
   *   - Rendering reuses the same path as {@link flush} (renderGroupedRootTools
   *     for leaf-tool roots, formatAgentSummary / formatAgentChildren for
   *     NESTING_TOOL roots — including the headerEmitted=true closer-only
   *     branch). A completed NESTING_TOOL root's still-in-lane children are
   *     rendered as part of its block (same as flush()).
   *   - Removal is BFS-scoped to the flushed roots: each completed root and
   *     every descendant of it (walked via agentContext) are deleted; other
   *     entries are untouched.
   *   - {@link agentIdStack} is left intact. Completed dispatch tools have
   *     already been popped at addResult time (tool-lane.ts:174); in-flight
   *     ones must remain so subsequent addStart calls inherit the right
   *     agentContext. Filtering would be a no-op in practice — defensive
   *     and unnecessary.
   *
   * @returns rendered lines for the caller to commit to scrollback. Empty
   *   when no roots have completed yet — the caller should skip the gap +
   *   scrollback writes in that case but should still refresh the overlay
   *   to {@link getOverlay} so in-flight rows persist visually.
   */
  flushCompletedRoots(homeDir?: string): string[] {
    return flushCompletedRootsImpl(this as unknown as import('./tool-lane.flush.js').ToolLaneFlushHost, homeDir);
  }

  flush(homeDir?: string): string[] {
    // Clear the absorbed-id set on full flush (turn end). The set is
    // turn-scoped: once the whole lane is reset, a new turn starts fresh.
    this.absorbedIds.clear();
    return flushImpl(this as unknown as import('./tool-lane.flush.js').ToolLaneFlushHost, homeDir);
  }

  /**
   * Returns `true` if `id` was absorbed by a prior {@link flushSource} or
   * {@link flushCompletedRoots} call during the current turn. Used by tests
   * to assert the absorbed-id guard.
   *
   * @internal
   */
  isAbsorbed(id: string): boolean {
    return this.absorbedIds.has(id);
  }


}

// Re-export public formatting functions
export { formatToolLine, formatToolResultLine };
