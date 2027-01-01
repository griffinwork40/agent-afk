/**
 * Plan-mode gate hook factory.
 *
 * Returns a `HookHandler` that blocks state-mutating tool calls when the session
 * is in 'plan' mode. The handler reads the current mode at call time (not at
 * construction time), so toggling the mode mid-session is reflected immediately
 * without reconstructing the registry.
 *
 * Blocked operations:
 *   - Any tool categorized as `'write'` by `tool-category.ts` — always blocked
 *     in plan mode. Covers `write_file`, `edit_file`, `memory_update`,
 *     `procedure_write`, and `config_set`: the tools that persist state to disk
 *     or memory. This is the meaningful, non-bypassable no-mutation guarantee.
 *   - `remote_agent` — always blocked in plan mode. The remote runs under its
 *     own configured permissionMode, which defaults to `bypassPermissions`, so
 *     a single call can mutate arbitrary state on another machine. It is risk
 *     class `high` and must never fire silently during a planning session.
 *   - `bash` — blocked when `classifyBashCommand` (`tools/readonly-bash.ts`)
 *     judges the command state-mutating; read-only recon (`git status/log/diff`,
 *     `ls`, `cat`, `grep`, `find`, and chains thereof) passes through. This is
 *     the SAME best-effort classifier that gates read-only skill phases (the
 *     dispatcher's `readOnlyBash` path), so the mutation rules live in one place
 *     and the two consumers cannot drift apart.
 *   - `test_run` — blocked when `coverage: true` is set; coverage writes artifact
 *     files to disk (`coverage.out`, `lcov.info`, `/coverage/` directories) which
 *     are a state mutation indistinguishable from a write_file call. Without
 *     coverage, test_run is read-only: it spawns a child process and returns
 *     structured results, with no filesystem side-effects.
 *
 * The bash check is an honesty guardrail, NOT a security boundary. Because bash
 * is Turing-complete, no classifier is exhaustive — obfuscated writes
 * (`eval "$(printf …)"`, `sh -c "…"`) slip through, as `readonly-bash.ts` itself
 * documents. It catches the mutation shapes a cooperative model naturally emits
 * while planning and surfaces refusal so the user can `/plan off` rather than
 * silently allow the side-effect.
 *
 * @module agent/plan-mode-gate
 */

import type { HookContext, HookDecision } from './hooks.js';
import type { PermissionMode } from './types/sdk-types.js';
import { categorizeTool } from './tool-category.js';
import { classifyBashCommand } from './tools/readonly-bash.js';
import { isSubagentContext } from './hooks/hook-utils.js';
import { isBackgroundBashLaunch } from './tools/bash-background-flag.js';

export function createPlanModeGate(
  getMode: () => PermissionMode,
): (context: HookContext) => HookDecision {
  return function planModeGate(context: HookContext): HookDecision {
    if (context.event !== 'PreToolUse') return {};
    // Subagent guard: plan mode is a main-session conversation affordance —
    // the user is planning, not executing. A forked subagent is an isolated
    // worker whose tool calls (incl. writes to its own worktree) are task
    // output, not main-conversation mutations. It inherits the parent's
    // registry, so without this guard it would be plan-gated too. Skip it.
    if (isSubagentContext(context)) return {};
    if (getMode() !== 'plan') return {};

    const { toolName } = context;

    // External constraint (semantic invariant): any tool categorized as 'write'
    // persists state to disk or memory. Block all of them — write_file,
    // edit_file, memory_update, procedure_write, config_set.
    if (categorizeTool(toolName, context.input) === 'write') {
      return {
        decision: 'block',
        reason: `plan mode: ${toolName} is refused. Use /plan off to exit plan mode.`,
        ruleId: 'plan-mode.write-tool',
      };
    }

    // Invariant: remote_agent is always refused in plan mode. It is risk class
    // `high`: the remote runs under bypassPermissions by default, so one call
    // can mutate arbitrary state on another machine — exactly the kind of silent
    // side-effect plan mode exists to prevent. It is categorized `web`, not
    // `write`, so the write-category block above does not catch it; this
    // explicit check closes that gap.
    //
    // The `agent` tool with a `host` field uses the same SSH transport
    // (RemoteSubagentHandle) — it must be gated identically (#4202).
    if (toolName === 'remote_agent') {
      return {
        decision: 'block',
        reason: 'plan mode: remote_agent is refused. Use /plan off to exit plan mode.',
        ruleId: 'plan-mode.remote-agent',
      };
    }
    if (toolName === 'agent') {
      const host =
        typeof context.input === 'object' && context.input !== null
          ? (context.input as Record<string, unknown>)['host']
          : undefined;
      if (typeof host === 'string' && host.trim() !== '') {
        return {
          decision: 'block',
          reason:
            'plan mode: agent with `host` is refused (same risk class as remote_agent). ' +
            'Use /plan off to exit plan mode.',
          ruleId: 'plan-mode.remote-agent',
        };
      }
    }

    // `worktree` is action-gated: `list` is a read-only dry-run sweep and
    // passes; create/keep/release/remove mutate the git worktree registry
    // and/or filesystem, mirroring the bash classifier's GIT_WORKTREE_MUTATING
    // rule so the two surfaces cannot disagree about what "mutating" means.
    if (toolName === 'worktree') {
      const action =
        typeof context.input === 'object' && context.input !== null
          ? String((context.input as Record<string, unknown>)['action'] ?? '')
          : '';
      if (action !== 'list') {
        return {
          decision: 'block',
          reason:
            `plan mode: worktree "${action}" is refused (mutates the worktree ` +
            `registry). Only action "list" is allowed in plan mode. Use /plan off to act.`,
          ruleId: 'plan-mode.worktree-mutate',
        };
      }
    }

    // `test_run` is input-gated on the `coverage` flag: running tests without
    // coverage is read-only (spawn + return structured output); with coverage,
    // the runner writes artifact files to disk (coverage.out, lcov.info,
    // /coverage/ directories). Block the disk-write path; allow plain test runs.
    if (toolName === 'test_run') {
      const hasCoverage =
        typeof context.input === 'object' && context.input !== null
          ? (context.input as Record<string, unknown>)['coverage'] === true
          : false;
      if (hasCoverage) {
        return {
          decision: 'block',
          reason:
            'plan mode: test_run with coverage=true is refused — coverage writes ' +
            'artifact files to disk. Run without coverage, or use /plan off to act.',
          ruleId: 'plan-mode.test-run-coverage',
        };
      }
    }

    // `bash` is mutation-gated, not blanket-refused: read-only recon runs,
    // state-mutating commands are refused. Reuses the same best-effort
    // classifier as the read-only skill phases (single source of mutation
    // rules). Best-effort, not a sandbox — see the module header.
    if (toolName === 'bash') {
      if (isBackgroundBashLaunch(toolName, context.input)) {
        return {
          decision: 'block',
          reason: 'plan mode: bash run_in_background refused — a background process outlives the call. Use /plan off to act.',
          ruleId: 'plan-mode.bash-background',
        };
      }
      const cmd =
        typeof context.input === 'object' && context.input !== null
          ? String((context.input as Record<string, unknown>)['command'] ?? '')
          : '';
      const verdict = classifyBashCommand(cmd);
      if (verdict.mutating) {
        return {
          decision: 'block',
          reason:
            `plan mode: bash refused — command looks state-mutating ` +
            `(${verdict.reason ?? 'mutation detected'}). Read-only investigation ` +
            `(git status/log/diff, ls, cat, grep, find) is allowed. Use /plan off to act.`,
          ruleId: 'plan-mode.bash-mutating',
        };
      }
    }

    return {};
  };
}
