/**
 * Cwd-dependent query rebuild helpers for {@link AnthropicDirectProvider.query}.
 *
 * The returned factory rebuilds the cwd-sensitive system prompt fragment and
 * tool dispatcher when setCwd() is called mid-session. Shared root arrays are
 * mutated in place, never snapshot-copied, preserving by-reference grant state
 * across old and new dispatchers.
 *
 * @module agent/providers/anthropic-direct/query/cwd-dependents
 */

import type { AgentConfig } from '../../../types/config-types.js';
import type { SubagentExecutor } from '../../../tools/subagent-executor.js';
import type { SkillExecutor } from '../../../tools/skill-executor.js';
import type { ComposeExecutor } from '../../../tools/compose-executor.js';
import type { ToolDispatcher } from '../tool-dispatcher.js';
import type { RuntimeStateSource } from '../../../awareness/index.js';
import { assembleSystemPrompt, type StableSystemParts } from './system-prompt.js';
import { isHeadlessSession } from '../../shared/headless-session.js';

export type CwdDependentsFactory = (newCwd: string) => {
  userSystem: string;
  dispatcher: ToolDispatcher;
};

/** @internal */
export interface CwdDependentsFactoryArgs {
  stableSystemPrefix: StableSystemParts;
  config: AgentConfig;
  /** The resolved (minted or resumed) session id — use instead of
   * `config.sessionId` which is only populated on `--resume` paths. */
  resolvedSessionId: string | undefined;
  surface: string;
  runtimeStateSource: RuntimeStateSource;
  getCurrentCwd: () => string | undefined;
  setCurrentCwd: (cwd: string) => void;
  getCurrentPermissionMode: () => string;
  sharedReadRoots: string[] | undefined;
  sharedWriteRoots: string[] | undefined;
  subagentExecutor: SubagentExecutor | undefined;
  skillExecutor: SkillExecutor | undefined;
  composeExecutor: ComposeExecutor | undefined;
  buildDispatcher: (permissionMode: string, opts: {
    cwd?: string;
    slotModel?: string;
    env?: Record<string, string>;
    readRoots?: string[];
    writeRoots?: string[];
    isolatedWorktreePath?: string;
    sessionId?: string;
    parentSessionId?: string;
    rootSessionId?: string;
    traceWriter?: AgentConfig['traceWriter'];
    runtimeStateSource?: RuntimeStateSource;
    hookRegistry?: AgentConfig['hookRegistry'];
    planExitControls?: AgentConfig['planExitControls'];
    persistentMode?: AgentConfig['persistentMode'];
    isNonInteractive?: boolean;
  }) => ToolDispatcher;
}

/** Build the cwdDependentsFactory passed to AnthropicDirectQuery. */
export function createCwdDependentsFactory(args: CwdDependentsFactoryArgs): CwdDependentsFactory {
  return (newCwd: string): { userSystem: string; dispatcher: ToolDispatcher } => {
    // 1. In-place migration of shared roots: swap `oldCwd → newCwd` so
    //    /allow-dir grants accumulated during the old-cwd window survive
    //    intact, and so all dispatchers sharing these arrays see the
    //    new path immediately.
    const oldCwd = args.getCurrentCwd();
    if (args.sharedReadRoots && oldCwd !== undefined && oldCwd !== newCwd) {
      const rIdx = args.sharedReadRoots.indexOf(oldCwd);
      if (rIdx !== -1) {
        args.sharedReadRoots[rIdx] = newCwd;
      } else if (!args.sharedReadRoots.includes(newCwd)) {
        args.sharedReadRoots.push(newCwd);
      }
    }
    if (args.sharedWriteRoots && oldCwd !== undefined && oldCwd !== newCwd) {
      const wIdx = args.sharedWriteRoots.indexOf(oldCwd);
      if (wIdx !== -1) {
        args.sharedWriteRoots[wIdx] = newCwd;
      } else if (!args.sharedWriteRoots.includes(newCwd)) {
        args.sharedWriteRoots.push(newCwd);
      }
    }
    args.setCurrentCwd(newCwd);

    // 1b. Re-anchor the forked sub-agent / skill / compose executors so
    //     child tool calls (the `agent`, skill, and compose tools) land in
    //     the new worktree instead of the host's process.cwd(). Without
    //     this, a born-named `afk -w` worktree leaves the executors frozen
    //     on the launch dir.
    args.subagentExecutor?.setCwd(newCwd);
    args.skillExecutor?.setCwd(newCwd);
    args.composeExecutor?.setCwd(newCwd);

    // 2. Rebuild the system prompt with the new `# Environment` line via the
    //    SAME assembler the first-turn path uses (query/system-prompt.ts), so
    //    the two can never drift. Identity fields (surface/depth/maxDepth) are
    //    stable across cwd swaps, so we reuse the config snapshot.
    //
    //    Invariant: `workspace` is NOT stable across a cwd swap — a different
    //    worktree is a different branch and HEAD — so it MUST be re-read from
    //    the live source, and `args.setCurrentCwd(newCwd)` above MUST have
    //    already run. `getWorkspace()` resolves the cwd through the provider's
    //    live `getCwd` accessor, so re-reading before that assignment would
    //    re-gather git state for the OLD checkout and pin the `- Workspace:`
    //    line to the launch directory for the rest of the session.
    const newUserSystem = assembleSystemPrompt(args.stableSystemPrefix, newCwd, {
      surface: args.surface,
      sessionId: args.resolvedSessionId,
      depth: args.config.depth,
      maxDepth: args.config.maxDepth,
      workspace: args.runtimeStateSource.getWorkspace(),
    });

    // 3. Build the new dispatcher. Its bash/grep/glob handlers close over
    //    `newCwd` so future fall-through reads (where context is absent)
    //    use the new path. The shared root arrays are passed by reference
    //    so any future grant survives across both old and new dispatchers.
    //    The same `runtimeStateSource` from the outer query() scope is
    //    forwarded so the new dispatcher's handler map still contains
    //    `get_runtime_state`. The source's `getEnabledToolNames` closure
    //    will continue to reference the original `queryDispatcher` — an
    //    accepted minor staleness window for Phase 1 (worktree rename
    //    rarely coincides with mid-session MCP tool refresh).
    // Use the LIVE permission mode (not the captured construction-time
    // `permissionMode`) so a cwd re-anchor after a `/bypass` toggle rebuilds
    // the dispatcher with the current allowAll, never reverting the toggle.
    const newDispatcher = args.buildDispatcher(args.getCurrentPermissionMode(), {
      cwd: newCwd,
      // Keep the per-slot deny list across a cwd re-anchor (parity with dispatcher-wiring.ts).
      ...(typeof args.config.model === 'string' ? { slotModel: args.config.model } : {}),
      readRoots: args.sharedReadRoots,
      writeRoots: args.sharedWriteRoots,
      isolatedWorktreePath: args.config.isolatedWorktreePath,
      ...(args.config.env !== undefined ? { env: args.config.env } : {}),
      sessionId: args.resolvedSessionId,
      ...(args.config.elicitationKey !== undefined ? { elicitationKey: args.config.elicitationKey } : {}),
      parentSessionId: args.config.parentSessionId,
      // #2442: keep root attribution across a cwd re-anchor (parity with
      // dispatcher-wiring.ts), else a depth-2 child's artifacts are lost.
      ...(args.config.rootSessionId !== undefined ? { rootSessionId: args.config.rootSessionId } : {}),
      traceWriter: args.config.traceWriter,
      runtimeStateSource: args.runtimeStateSource,
      hookRegistry: args.config.hookRegistry,
      // Carry the resident plan-exit handler across a cwd rebuild — omitting
      // this previously dropped `exit_plan_mode` after a cwd re-anchor while planning.
      planExitControls: args.config.planExitControls,
      ...(args.config.persistentMode !== undefined ? { persistentMode: args.config.persistentMode } : {}),
      // #2302: a cwd re-anchor must not drop the headless bash floor.
      ...(isHeadlessSession(args.config) ? { isNonInteractive: true } : {}),
    });
    return { userSystem: newUserSystem, dispatcher: newDispatcher };
  };
}
