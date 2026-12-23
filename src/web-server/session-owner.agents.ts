/**
 * `/agents` on the web surface.
 *
 * Contract: `registerAll()` installs a placeholder `/agents` that says the
 * list is still loading. The REPL replaces it once its session has
 * initialised (`registerPluginAgents`). The web process has no boot-time
 * session, so nothing ever replaced it and `/agents` answered "still loading"
 * forever. Here the session that received the command is asked for its
 * agents at the moment the command runs, which also keeps the answer true
 * for that session rather than for whichever session asked first.
 *
 * The command is built directly from this session's `supportedAgents()` —
 * no process-wide registry write — so concurrent `/agents` calls from
 * different sessions cannot observe each other's results.
 */

import type { AgentSession } from '../agent/session/agent-session.js';
import type { SlashCommand } from '../cli/slash/types.js';

/**
 * Resolve the `/agents` command for `session`. Falls back to `fallback` (the
 * command the caller already looked up) when the agent query fails, so a
 * provider hiccup degrades to the placeholder instead of an error.
 *
 * Builds the command directly from `session.supportedAgents()` rather than
 * writing to the process-wide slash registry, so concurrent calls from
 * different sessions cannot race.
 */
export async function liveAgentsCommand(session: AgentSession, fallback: SlashCommand): Promise<SlashCommand> {
  // Dynamic import: the slash layer must not join the web server's static
  // import graph (it reaches the provider runtime and the memory store).
  const { makeLiveAgentsCmd } = await import('../cli/slash/plugin-agents.js');
  let agents;
  try {
    agents = await session.supportedAgents();
  } catch {
    return fallback;
  }
  return makeLiveAgentsCmd(agents) ?? fallback;
}
