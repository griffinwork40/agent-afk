/**
 * System-prompt assembly and cwd-rebuild wiring for one
 * `OpenAICompatibleProvider.query()` call.
 *
 * Extracted from `index.ts` (#2711/#2721 ratchet-collision fix) so the
 * fragment-collection, assembly, and cwd-/base-rebuild factories live in one
 * place and the `query()` body stays within the function-size ceiling.
 *
 * Ordering mirrors AnthropicDirectProvider.query():
 *   [toolBase, userSystem?, memoryPrompt, workspace?, hotMemory?, goalPrompt?,
 *    envFragment, manifest?, agentTypeListing?, episodeRecall?]
 *
 * `envFragment` is the ONLY cwd-dependent piece — see `buildSystemPromptWiring`
 * below (#876) for why the rest are computed once and treated as stable across
 * a cwd re-anchor.
 *
 * @module agent/providers/openai-compatible/system-prompt-wiring
 */

import type { AgentConfig } from '../../types/config-types.js';
import type { RuntimeStateSource } from '../../awareness/index.js';
import type { SkillExecutor } from '../../tools/skill-executor.js';
import { formatEnvironmentFragment } from '../../awareness/index.js';
import {
  resolveToolSystemPrompt,
  resolveMemorySystemPrompt,
  resolveWorkspaceSystemPrompt,
} from '../../tools/system-prompt.js';
import { buildSkillManifest } from '../../tools/skill-bridge.js';
import { normalizeSystemPromptOverlay } from '../shared/system-prompt.js';

/**
 * Parameters forwarded from `query()` — all explicit, no closure over locals.
 */
export interface SystemPromptWiringArgs {
  config: AgentConfig;
  /**
   * The wired skill executor, when present. Controls manifest inclusion and
   * provides `getManifestScope()` for plugin/allowlist scoping.
   */
  skillExecutor?: SkillExecutor;
  /**
   * Whether to include the skill manifest. Computed at the call site via
   * `skillManifestGranted()` so both providers share one decision rule.
   * When false the manifest is omitted even if a skill executor is present.
   */
  includeSkillManifest?: boolean;
  /** Whether the `# Shared Workspace` fragment is included: a store is present AND
   *  both workspace tools are granted (`grantsWorkspacePrompt`, #4060). */
  workspacePromptEnabled: boolean;
  /** Whether the memory store is read-only. */
  readOnlyMemory: boolean | undefined;
  /** Whether the state store is read-only. */
  readOnlyState: boolean | undefined;
  /**
   * Stable resolved session id for the `# Environment` block (#2353).
   * `config.sessionId` is absent on fresh telegram/daemon sessions; use the
   * resolved id from `resolveSessionId` instead.
   */
  resolvedSessionId: string | undefined;
  /** Surface tag forwarded from provider options. */
  surface: string;
  /** Getter for the current mutable cwd cell inside query(). */
  getCurrentCwd: () => string;
  /** Awareness source used to read the workspace snapshot. */
  runtimeStateSource: RuntimeStateSource;
  /**
   * Dynamic "Available agent types" listing produced by
   * `subagentExecutor.describeAgentTypeListing()`.  Empty string (or omitted)
   * when no named agents are registered.  Injected into the volatile tail of
   * the system prompt (after `# Environment` / manifest) so agent-set
   * differences between sessions never break the prefix cache (#4217).
   */
  agentTypeListing?: string;
}

/**
 * Result returned to `query()` for wiring into `buildOpts`.
 */
export interface SystemPromptWiringResult {
  /** Fully assembled system prompt for the initial turn. */
  initialSystemPrompt: string;
  /**
   * Re-assembles the system prompt after a `setCwd()` call. The caller MUST
   * update `_currentCwd` BEFORE invoking this so `getCurrentCwd()` returns the
   * new directory (load-bearing ordering — mirrors anthropic-direct's
   * cwd-dependents.ts invariant). The caller assigns the return value into
   * `patchedConfig.systemPrompt` in-place.
   */
  rebuildAfterCwdChange: () => string;
  /**
   * Factory for `buildOpts.systemPromptRebuildFactory`. Stores the new base
   * prompt in `_currentBaseRef` so a subsequent `setCwd()` rebuild uses the
   * replacement base, not the construction-time default (#2420 P1 invariant).
   */
  systemPromptRebuildFactory: (base: string | undefined) => string;
  /**
   * Snapshot of the cwd-independent named fragments captured at construction
   * time (#4449). Used by the caller to emit per-fragment token-count logging
   * to the witness trace without re-deriving the fragments from config.
   * The cwd-dependent `# Environment` fragment is NOT included here — it is
   * recomputed per `setCwd()` and its size varies continuously.
   */
  stableFragments: {
    toolBase: string;
    userSystem: string | undefined;
    memoryPrompt: string;
    workspacePrompt: string;
    hotMemory: string;
    goalPrompt: string;
    manifest: string;
    agentTypeListing: string;
    projectRecall: string; // runtime always produces a string (empty when disabled)
    episodeRecall: string; // runtime always produces a string (empty when disabled)
  };
}

/**
 * Collect system-prompt fragments and return the assembled initial prompt plus
 * the cwd-/base-rebuild factories needed by `buildQueryFromConfig`.
 *
 * All parameters are explicit — no closure over `query()` locals. The mutable
 * `_currentCwd` cell is read via `getCurrentCwd` (a getter the caller provides),
 * and the mutable `_currentBaseRef` cell is owned here and shared between
 * `rebuildAfterCwdChange` and `systemPromptRebuildFactory`.
 */
export function buildSystemPromptWiring(args: SystemPromptWiringArgs): SystemPromptWiringResult {
  const {
    config, skillExecutor, workspacePromptEnabled, readOnlyMemory, readOnlyState,
    resolvedSessionId, surface, getCurrentCwd, runtimeStateSource,
  } = args;
  const agentTypeListing = args.agentTypeListing ?? '';

  // --- Stable fragments (computed once; not cwd-dependent) ---
  // Named agents get base-only (or read-only) conventions — never the full
  // interactive compound which includes slash-command routing, bash-passthrough,
  // background-subagent result delivery, queued-message flush, and peer-message
  // blocks that named agents can never receive (#5309, #5312).
  const toolBase = resolveToolSystemPrompt(
    config.isSkillDispatch,
    config.isUnnamedWorker,
    config.isNamedAgent,
    config.isReadOnlyAgent,
  );
  // Named agents: derive memory tier from the actual tool grant so research-agent
  // (memory_search only) gets search-only rather than the readonly variant
  // that still mentions memory_update (#5310).
  const namedAgentTools = config.isNamedAgent ? config.namedAgentGrantedTools : undefined;
  const memoryPrompt = resolveMemorySystemPrompt(readOnlyMemory, readOnlyState, namedAgentTools);
  // Invariant: kept in lockstep with anthropic-direct's call site.
  // `excludeName` omits the executing skill's own entry for a skill-dispatch
  // fork (AgentConfig.skillDispatchName); `cwd` is forwarded so project skills
  // resolve against the session's dir, not the host process's (#876).
  // `pluginConfigs` and `skillAllowlist` from `getManifestScope()` scope the
  // manifest to the executor's configured boundaries.
  // Gate: include iff executor present AND call site granted `skill` via
  // `skillManifestGranted()` in index.ts so both providers share one rule.
  const includeManifest = args.includeSkillManifest !== false && skillExecutor !== undefined;
  const manifestScope = includeManifest ? skillExecutor?.getManifestScope?.() : undefined;
  const manifest = includeManifest
    ? buildSkillManifest(undefined, {
        ...(typeof config.cwd === 'string' && config.cwd.length > 0
          ? { cwd: config.cwd }
          : {}),
        ...(typeof config.skillDispatchName === 'string' &&
        config.skillDispatchName.length > 0
          ? { excludeName: config.skillDispatchName }
          : {}),
        ...(manifestScope?.pluginConfigs !== undefined
          ? { pluginConfigs: manifestScope.pluginConfigs }
          : {}),
        ...(manifestScope?.skillAllowlist !== undefined
          ? { skillAllowlist: manifestScope.skillAllowlist }
          : {}),
      })
    : '';
  const hotMemory = typeof config.hotMemory === 'string' ? config.hotMemory : '';
  const goalPrompt = typeof config.goalPrompt === 'string' ? config.goalPrompt : '';
  const projectRecall = typeof config.projectRecall === 'string' ? config.projectRecall : '';
  const episodeRecall = typeof config.episodeRecall === 'string' ? config.episodeRecall : '';
  // Fix #3261: use the shared normalizer so a preset { append } is forwarded,
  // not silently dropped. Previously `typeof ... === 'string'` discarded the
  // `append` text of preset objects.
  const existingSys = normalizeSystemPromptOverlay(config.systemPrompt) ?? undefined;

  // Mutable cell shared between rebuildAfterCwdChange and systemPromptRebuildFactory.
  // Invariant (#2420 P1): `setSystemPrompt(base)` on the query stores `base`
  // here via `systemPromptRebuildFactory` so that a subsequent `setCwd()`
  // rebuild uses the REPLACEMENT base prompt — not the construction-time default.
  // Without this shared ref, `setSystemPrompt(newBase)` works only until the
  // next `setCwd()`, which would silently resurrect the old base prompt.
  //
  // `set` tracks whether systemPromptRebuildFactory has ever been called (#3305).
  // We cannot use `current === undefined` as that sentinel because the factory
  // may be called with `undefined` (explicit clear), leaving both the
  // never-called and cleared states looking identical.
  const _currentBaseRef: { set: boolean; current: string | undefined } = {
    set: false,
    current: undefined,
  };

  /** Build the cwd-dependent `# Environment` fragment. */
  const buildEnvFragment = (): string =>
    formatEnvironmentFragment({
      cwd: getCurrentCwd(),
      ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
      surface,
      ...(config.depth !== undefined ? { depth: config.depth } : {}),
      ...(config.maxDepth !== undefined ? { maxDepth: config.maxDepth } : {}),
      workspace: runtimeStateSource.getWorkspace(),
    });

  /**
   * Join all fragments into the full system prompt.
   *
   * `resolvedBase` is the already-resolved base overlay (string or undefined
   * for "cleared"). The caller is responsible for deciding which base to pass:
   * construction-time `existingSys`, the stored `_currentBaseRef.current`,
   * or a new value. There is no default parameter — this function does not
   * distinguish "no arg" from "explicit undefined".
   */
  const assemble = (envFragment: string, resolvedBase: string | undefined): string => {
    // toolBase is '' for unnamed workers (TOOL_SYSTEM_PROMPT_BASE already embedded
    // in their systemPrompt via UNNAMED_SUBAGENT_WORKER_PROMPT — #3359). Skip so
    // the join does not produce a leading blank line.
    const parts: string[] = toolBase.length > 0 ? [toolBase] : [];
    if (resolvedBase !== undefined && resolvedBase.length > 0) parts.push(resolvedBase);
    parts.push(memoryPrompt);
    const workspacePrompt = resolveWorkspaceSystemPrompt(workspacePromptEnabled);
    if (workspacePrompt) parts.push(workspacePrompt);
    for (const frag of [hotMemory, goalPrompt]) { if (frag.length > 0) parts.push(frag); }
    parts.push(envFragment);
    if (manifest.length > 0) parts.push(manifest);
    // Agent-type listing is placed after the manifest in the volatile tail so
    // sessions differing only in their agent sets keep a stable prefix (#4217).
    if (agentTypeListing.length > 0) parts.push(agentTypeListing);
    // Project recall is placed before episode recall in the volatile tail so
    // per-session fact sets never invalidate the stable-prefix cache.
    if (projectRecall.length > 0) parts.push(projectRecall);
    // Episode recall is placed last in the volatile tail so per-session episode
    // sets never invalidate the stable-prefix cache (#4680).
    if (episodeRecall.length > 0) parts.push(episodeRecall);
    return parts.join('\n\n');
  };

  return {
    initialSystemPrompt: assemble(buildEnvFragment(), existingSys),
    stableFragments: {
      toolBase,
      userSystem: existingSys ?? undefined,
      memoryPrompt,
      workspacePrompt: resolveWorkspaceSystemPrompt(workspacePromptEnabled) ?? '',
      hotMemory,
      goalPrompt,
      manifest,
      agentTypeListing,
      projectRecall,
      episodeRecall,
    },
    rebuildAfterCwdChange: (): string => {
      // Contract: when systemPromptRebuildFactory was never called (`set` is
      // false), fall back to the construction-time `existingSys` so the preset
      // append is preserved. When it WAS called (even with `undefined` to
      // clear), use the stored value — which may be `undefined`, meaning
      // "cleared". This is the fix for #3305.
      const base = _currentBaseRef.set ? _currentBaseRef.current : existingSys;
      return assemble(buildEnvFragment(), base);
    },
    systemPromptRebuildFactory: (base: string | undefined): string => {
      _currentBaseRef.set = true;
      _currentBaseRef.current = base;
      return assemble(buildEnvFragment(), base);
    },
  };
}
