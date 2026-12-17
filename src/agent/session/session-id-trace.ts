/**
 * Trace emission helper for the `session_id_assigned` phase event.
 *
 * Extracted so the emission logic is testable in isolation from the full
 * provider-lifecycle wiring. The emitter is called from
 * {@link SessionStateManager}'s `onSessionIdAssigned` callback — itself
 * wired in `buildProviderLifecycle` — so it fires exactly once per new or
 * changed session id, before any dependent work can act on the identity.
 *
 * Consumers: downstream tools (friction analyzer, `afk insights`, harvest)
 * that need to join a trace file (keyed by its directory label) to a
 * SessionFacet or ledger entry (keyed by session id). They should:
 *   1. Scan events for `kind === 'session_phase' && payload.phase === 'session_id_assigned'`.
 *   2. Read `payload.sessionId` as the canonical durable id.
 *   3. Fall back gracefully when the event is absent (old trace format).
 *
 * @module agent/session/session-id-trace
 */

import { emitSessionPhase } from '../trace/emit.js';
import type { TraceSink } from '../trace/index.js';
import { getVersion } from '../../cli/version.js';

/**
 * Emit a `session_id_assigned` trace event.
 *
 * Safe to call fire-and-forget (returns a Promise that the caller need
 * not await). `emitSessionPhase` already swallows writer errors — this
 * wrapper exists solely to name the intent at the call site.
 *
 * @param writer          - The active trace sink, or `undefined` when tracing
 *                          is disabled. No-op when absent.
 * @param sessionId       - The newly assigned provider-issued session id.
 * @param priorSessionId  - The id that was set before this call, or
 *                          `undefined` on first assignment.
 * @param credentialSource - Optional credential/auth source id to surface on
 *                          this event (OpenAI path: `auth.source` from
 *                          `resolveOpenAIAuth`). Absent on the Anthropic path
 *                          (emitted on `session_init_start` there instead).
 * @param subagentId      - The emitting session's own subagent id when it is a
 *                          fork (`AgentConfig.subagentId`). A fork writes into
 *                          its parent's trace, so this attributes the id to the
 *                          child; it also sets `actor: 'subagent'`. Absent for
 *                          a top-level session (`actor: 'main'`).
 */
export function emitSessionIdAssigned(
  writer: TraceSink | undefined,
  sessionId: string,
  priorSessionId: string | undefined,
  credentialSource?: string | undefined,
  subagentId?: string | undefined,
): Promise<void> {
  return emitSessionPhase(writer, {
    phase: 'session_id_assigned',
    sessionId,
    ...(priorSessionId !== undefined ? { priorSessionId } : {}),
    afkVersion: getVersion(),
    ...(credentialSource !== undefined ? { credentialSource } : {}),
    actor: subagentId !== undefined ? 'subagent' : 'main',
    ...(subagentId !== undefined ? { subagentId } : {}),
  });
}
