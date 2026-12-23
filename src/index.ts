/**
 * Agent AFK library entry point.
 * Re-exports agent (core) and telegram modules.
 * @module agent-afk
 */

export {
  AgentSession,
  BudgetExceededError,
  query,
  queryText,
  queryStructured,
  run,
  SubagentManager,
  createCanUseToolHook,
  OpenAICompatibleProvider,
  openaiCompatibleProvider,
  providerForModel,
  resolveProvider,
  tool,
} from './agent/index.js';
export type {
  AccountInfo,
  AgentConfig,
  AgentModelInput,
  BundledProviderName,
  ProviderId,
  ProviderInput,
  CanUseTool,
  CanUseToolContext,
  ClaudeModel,
  ForkSubagentOptions,
  IAgentSession,
  McpServerStatus,
  Message,
  MessageChunk,
  MessageRole,
  ModelInfo,
  ModelProvider,
  OutputEvent,
  PermissionBubbler,
  PermissionDecision,
  PermissionMode,
  ProviderEvent,
  ProviderQuery,
  ProviderUserTurn,
  QueryOptions,
  RenderHints,
  ResponseMetadata,
  SDKStatus,
  SendMessageOptions,
  StructuredMessageOptions,
  SessionIdentity,
  SessionMetadata,
  SessionState,
  SessionRef,
  SlashCommand,
  SubagentHandle,
  SubagentManagerOptions,
  SubagentResult,
  SubagentStatus,
  ToolConfig,
  ToolDiffChunk,
  ToolPermission,
  ToolPermissionMode,
  ToolPermissionRules,
  ToolResultChunk,
  CustomToolDef,
} from './agent/index.js';
export type { DiffHunk, DiffLine, DiffPayload } from './utils/diff.js';

// SDK opt-in executors (#3442): build the `agent` / `skill` / `compose` tool
// executors for a library-constructed session (`AgentConfig.executors`, also
// accepted by query()/queryText() via QueryOptions).
// #4063: export McpManager so embedders can build and pass a manager themselves.
export { McpManager } from './agent/mcp/manager.js';
export type { McpManagerInitOptions, McpClientState, McpServerConfig } from './agent/mcp/index.js';

export { createWiredExecutors } from './agent/session/create-wired-executors.js';
export type {
  CreateWiredExecutorsOptions,
  CreatedWiredExecutors,
} from './agent/session/create-wired-executors.js';
export type {
  SessionExecutors,
  SessionExecutorsBindTarget,
} from './agent/session/session-executors.js';

// Framework SDK surface for out-of-tree skill plugins.
// These re-exports expose the core symbols an external skill plugin installed
// under ~/.afk/plugins/ needs to register skills and read session facets at
// boot, so a plugin can depend on the published `agent-afk` package instead of
// reaching into the source tree. Purely additive — no behavior change.
export {
  registerSkill,
  listSkills,
  getSkill,
} from './skills/skill-registry.js';
export type { SkillExecutionContext, SkillMetadata } from './skills/skill-registry.js';
export { loadSkillPrompts } from './skills/_lib/prompt-loader.js';
// PluginApi: the host runtime API injected into a code-backed plugin's
// default-export entrypoint. A plugin types its entrypoint as
// `export default (api: PluginApi) => { … }` and consumes the host runtime
// through `api` — the registry trio + `loadSkillPrompts` (so its skills land in
// the host's singleton registry regardless of install layout) plus the runtime
// values (`env`, `SubagentManager`, `describeFailure`, `discoverPluginSkillBodies`,
// paths getters) a marketplace-cloned plugin can't `import 'agent-afk'` to reach.
export type { PluginApi } from './agent/plugins/load-entrypoints.js';

export {
  deriveSessionFacet,
  getOrDeriveFacet,
  listSessionIds,
  loadStoredSession,
} from './agent/facets/index.js';
export type {
  SessionFacet,
  StoredSessionInput,
  ToolEventInput,
} from './agent/facets/index.js';

export { describeFailure } from './agent/subagent/result.js';
export { discoverPluginSkillBodies } from './agent/tools/skill-bridge.js';

// Journal helpers: exported so SDK consumers can resolve a prior session's
// messages without shelling out. `loadJournalMessages` is what the CLI calls
// internally via `resumeConfigFor()`; exporting it lets callers use the same
// path for out-of-band inspection or custom resume logic.
export {
  loadJournalMessages,
  loadJournalFold,
  journalExists,
  foldJournal,
  hydrateMessages,
} from './agent/journal/index.js';
export type { JournalMessage, JournalLocator, FoldResult } from './agent/journal/index.js';

// Health check for the Anthropic credential an SDK session would use; primes
// (refreshes) the stored Claude Code login the same way a session does.
export { checkAnthropicCredential } from './agent/auth/anthropic-credential-check.js';
export type { AnthropicCredentialStatus } from './agent/auth/anthropic-credential-check.js';
export { env } from './config/env.js';
export { getSessionsDir, getSkillsDir, getAgentFrameworkDir } from './paths.js';

export { TelegramBot, SessionManager } from './telegram/index.js';
export type { BotOptions, SessionManagerOptions } from './telegram/index.js';
