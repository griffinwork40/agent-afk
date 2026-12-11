import type { AgentConfig } from '../../types/config-types.js';

/** Opt-in comes from the interactive surface builder, never model arguments. */
export function lspInstallEligible(config: Pick<AgentConfig,
  'lspInstallAllowed' | 'surface' | 'isNonInteractive' | 'depth' | 'parentSessionId' | 'subagentId'>): boolean {
  return config.lspInstallAllowed === true
    && (config.surface === 'cli' || config.surface === 'telegram' || config.surface === 'repl')
    && config.isNonInteractive !== true
    // `depth` is undefined for the main session (not a subagent), which is the
    // intended eligible case. The `?? 0` coercion makes that work, but it also
    // means a fork whose config fails to carry a depth is treated as top-level
    // and incorrectly allowed. The parentSessionId/subagentId guards below are
    // the second line of defence against that edge case.
    && (config.depth ?? 0) === 0
    && config.parentSessionId === undefined && config.subagentId === undefined;
}
