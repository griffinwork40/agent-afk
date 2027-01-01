/**
 * Contract: system-prompt resolution for ONE daemon task session. A scheduled
 * agent task gets the same instruction layering as every
 * other top-level surface: the framework base (`system-prompt.md`) with the
 * operator overlay (`AFK_SYSTEM_PROMPT` > `afk.config.json` > `AFK.md`)
 * appended beneath the `# Operator configuration` header. It goes through
 * `resolveTaskSystemPrompt()`, which shares its precedence and provenance
 * code with the resolver `afk chat`, the REPL, web and ACP use.
 *
 * Invariant (which directory): project-scope instructions come from the
 * TASK's resolved cwd, never from the directory the daemon process was
 * started in. One daemon runs tasks pinned to different projects; a task must
 * not inherit another project's instructions. See `resolveTaskSystemPrompt()`
 * for the exact scoping of each source and for per-task AFK.md freshness.
 *
 * Trust: `<task cwd>/AFK.md` is loaded without an opt-in, exactly as an
 * interactive session loads the AFK.md of the directory it runs in. That is
 * weaker gating than project hooks (`allowProjectHooks`) and project
 * `.mcp.json` (`AFK_ALLOW_PROJECT_MCP`), which stay opt-in because they run
 * commands; AFK.md is instruction text. A task runs with permissions
 * bypassed, so a task should only be pinned to a directory whose AFK.md the
 * operator trusts.
 *
 * Contract (what is NOT changed): permission mode, tool allowlist, budgets,
 * model routing, hooks and cwd are untouched. This only supplies instruction
 * text. A caller that sets `sessionConfig.systemPrompt` itself (any defined
 * value, including `''`) keeps exactly that prompt and gets nothing resolved
 * here, for the session or its children. The standalone path in
 * `spawnDaemonSession` (no session factory) is not covered: it lives in the
 * agent layer, which may not import the CLI-layer resolver. `afk daemon`
 * always supplies the factory.
 *
 * Fail-closed: `resolveTaskSystemPrompt()` throws on an unreadable or relative
 * `AFK_FRAMEWORK_PROMPT_FILE`. That throw is deliberately not caught. The task
 * fails with the error rather than running without the framework prompt.
 *
 * @module cli/commands/daemon-session-prompt
 */

import { assembleSystemPrompt } from '../../agent/routing-directive.js';
import type { AgentConfig } from '../../agent/types.js';
import { resolveTaskSystemPrompt } from '../system-prompt.js';

export interface DaemonTaskPrompt {
  /** Spread into the task session's `AgentConfig`, after the incoming config. */
  readonly session: Pick<AgentConfig, 'systemPrompt' | 'systemPromptSource'>;
  /** Spread into `wireExecutors()` so forked children match the session. */
  readonly children: { systemPrompt?: string; operatorOverlay?: string };
}

/** The caller supplied its own prompt: resolve nothing, change nothing. */
const CALLER_OWNED: DaemonTaskPrompt = { session: {}, children: {} };

/**
 * Resolve the prompt for one daemon task.
 *
 * @param config      The per-task config `spawnDaemonSession` built. `cwd` is
 *                    the task's resolved working directory.
 * @param fallbackCwd Daemon-wide cwd, used only when `config.cwd` is absent
 *                    (direct factory calls in tests; production always sets it).
 */
export function resolveDaemonTaskPrompt(
  config: Pick<AgentConfig, 'systemPrompt' | 'cwd'>,
  fallbackCwd?: string,
): DaemonTaskPrompt {
  if (config.systemPrompt !== undefined) return CALLER_OWNED;

  const { prompt, source, overlay } = resolveTaskSystemPrompt(config.cwd ?? fallbackCwd);
  // A daemon task is headless, like one-shot `afk chat`: no skill-routing
  // directive and no interactive end-of-turn block. Going through the shared
  // assembler keeps that a surface decision made in one place.
  const systemPrompt = assembleSystemPrompt(prompt, false, 'one-shot');

  return {
    session: {
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      systemPromptSource: source,
    },
    children: {
      ...(prompt !== undefined ? { systemPrompt: prompt } : {}),
      ...(overlay !== undefined ? { operatorOverlay: overlay } : {}),
    },
  };
}
