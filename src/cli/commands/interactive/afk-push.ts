/**
 * Terminal-state push helpers.
 *
 * This module owns the *formatting* and *scrubbing* of terminal-state Telegram
 * pushes, plus the Done-evidence classification helpers re-exported for daemon
 * and turn-handler consumers.
 *
 * Two safety properties, both required by design:
 *
 *   1. Allowlist by construction. The message is built ONLY from the structured
 *      fields of the parsed {@link TerminalState} (the Done/Blocked/Asking/
 *      Interrupted bullets the model emitted). Raw tool output, full turn text,
 *      logs, and file contents never enter the payload because this formatter
 *      never reads them — it only ever sees the parsed verdict struct.
 *   2. Secondary secret scrub. Even the structured fields are passed through
 *      `redactInlineSecrets` before sending, so an API key the model happened to
 *      echo into a bullet is masked before it leaves the machine over HTTPS.
 *
 * @module cli/commands/interactive/afk-push
 */

import type { ToolEvent } from '../../slash/types.js';
import {
  DONE_EVIDENCE_TOOLS as _DONE_EVIDENCE_TOOLS,
  isVerificationCommand as _isVerificationCommand,
  classifyDoneEvidence as _classifyDoneEvidence,
  doneHasCorroboratingEvidence as _doneHasCorroboratingEvidence,
} from '../../../agent/done-evidence.js';

// ---------------------------------------------------------------------------
// "Done" evidence helpers (re-exported for callers in daemon and turn-handler)
// ---------------------------------------------------------------------------

// Contract: tools whose SUCCESSFUL invocation is observable corroboration that
// real work happened this turn. Implementation moved to `src/agent/done-evidence.ts`
// (layering invariant: agent layer must not import from cli). Re-exported here
// so all existing importers (daemon.ts, turn-handler.completion.ts, etc.)
// continue to work unchanged.
//
// ToolEvent (from cli/slash/types.ts) extends ToolEventMin (agent/done-evidence.ts)
// with additional REPL-layer fields; the agent-layer functions accept ToolEventMin
// which is structurally compatible with ToolEvent.

/**
 * Names of tools whose successful invocation is observable corroboration that
 * real work happened this turn. Re-exported from `src/agent/done-evidence.ts`.
 */
export const DONE_EVIDENCE_TOOLS: ReadonlySet<string> = _DONE_EVIDENCE_TOOLS;

/**
 * True when a bash command's flattened input looks like a verification step.
 * Delegates to `src/agent/done-evidence.isVerificationCommand`.
 */
export function isVerificationCommand(input: string): boolean {
  return _isVerificationCommand(input);
}

/**
 * Classify a turn's tool events into one of three evidence states.
 * Delegates to `src/agent/done-evidence.classifyDoneEvidence`.
 */
export function classifyDoneEvidence(
  toolEvents: readonly ToolEvent[],
): 'no-code-changes' | 'verified' | 'unverified' {
  return _classifyDoneEvidence(toolEvents);
}

/**
 * True when this turn has observable evidence supporting the Done claim.
 * Delegates to `src/agent/done-evidence.doneHasCorroboratingEvidence`.
 */
export function doneHasCorroboratingEvidence(toolEvents: readonly ToolEvent[]): boolean {
  return _doneHasCorroboratingEvidence(toolEvents);
}
