/**
 * Provider-side wiring helpers for persistent mode, shared by both providers
 * so their dispatcher/tool-list/system-prompt handling cannot drift.
 *
 * @module agent/persistent/wiring
 */

import type { AnthropicToolDef, ToolHandler } from '../tools/types.js';
import { EXIT_PLAN_MODE_TOOL_NAME } from '../tools/handlers/exit-plan-mode.js';
import { createPersistentHandlers, filterPersistentTools, persistentToolSchemas } from './tools.js';
import { PersistentModeState, isPersistentEligibleConfig } from './state.js';
import type { AgentConfig } from '../types/config-types.js';

/**
 * Attach a fresh, OFF {@link PersistentModeState} to a top-level session
 * config. Forks (parentSessionId set) and configs that already carry one are
 * returned unchanged. Called once from the `AgentSession` constructor.
 */
export function attachPersistentMode(config: AgentConfig): AgentConfig {
  if (config.parentSessionId !== undefined || config.persistentMode !== undefined) return config;
  return { ...config, persistentMode: new PersistentModeState(isPersistentEligibleConfig(config)) };
}

/** Register the persistent handlers RESIDENT when the session owns a state. */
export function addPersistentHandlers(handlers: Map<string, ToolHandler>, state: PersistentModeState | undefined): void {
  if (state === undefined) return;
  for (const [name, h] of createPersistentHandlers(state)) if (!handlers.has(name)) handlers.set(name, h);
}

/** Schemas appended LAST (after MCP + exit_plan_mode) so the cached tool prefix is unchanged. */
export function persistentSchemasFor(state: PersistentModeState | undefined): AnthropicToolDef[] {
  return state === undefined ? [] : [...persistentToolSchemas];
}

/**
 * Per-turn advertised tool list: drops `exit_plan_mode` outside plan mode and
 * the persistent tools while the mode is off.
 */
export function filterTurnTools<T>(
  tools: T[],
  nameOf: (t: T) => string,
  permissionMode: string,
  state: PersistentModeState | undefined,
): T[] {
  const planned = permissionMode === 'plan' ? tools : tools.filter((t) => nameOf(t) !== EXIT_PLAN_MODE_TOOL_NAME);
  return filterPersistentTools(planned, nameOf, state);
}
