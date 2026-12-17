/**
 * Pre-flight resource gate consumer for the session-scoped ToolCallLedger
 * (issue #4476, acceptance criterion: "Pre-flight resource gate consumer —
 * generalizes the usage dispatch gate").
 *
 * ## Motivation
 *
 * Some tool families fail with a distinctive error class when a shared resource
 * is exhausted: `web_scrape` hits Exa rate limits, `worktree` hits slug-
 * collision errors, etc. Each tool historically needed its own bespoke error-
 * message enrichment. The ledger makes it possible to handle the common shape
 * uniformly: if a tool has failed with a known resource-exhaustion signature
 * within the current window, block re-execution before it fires again.
 *
 * ## Design
 *
 * A {@link PreflightResourceRegistry} maps a tool name (or tool-name prefix) to
 * a {@link ResourcePrecondition}. `checkPreflightResourceGate` consults the
 * registry before each dispatch and returns a blocking `ToolResult` when a
 * matching precondition is violated, quoting the most-recent failure for
 * actionability — the same pattern as `checkCrossTurnRepeatFailure`.
 *
 * ### Invariants (mirror `checkCrossTurnRepeatFailure`)
 *
 * - **Read-only from the ledger.** This gate never writes the ledger; writes
 *   happen only via `noteSettledOutcome` after a call settles.
 * - **Failure-isolated.** A ledger lookup error degrades gracefully to `null`
 *   (allow the call through) so a buggy registry can never permanently block.
 * - **Success clears the gate.** A single success resets the resource-
 *   exhaustion signal for that tool, matching the per-turn guard's contract.
 * - **Observe-only on parallel paths.** The gate is skipped on `parallelSafe`
 *   paths for consistency with the sibling failure guards.
 *
 * @module agent/tools/dispatcher.preflight-resource-gate
 */

import { debugLog } from '../../utils/debug.js';
import type { ToolCall, ToolResult } from '../providers/anthropic-direct/types.js';
import type { ToolCallLedgerReader } from './dispatcher.ledger.js';

// ---------------------------------------------------------------------------
// Registry types
// ---------------------------------------------------------------------------

/**
 * A predicate that inspects a single tool-result content string and returns
 * `true` when the result signals resource exhaustion for a tool family.
 */
export type ResourceExhaustionPredicate = (errorContent: string) => boolean;

/**
 * A single registered precondition: a tool name (exact match), the predicate
 * that recognises the exhaustion signal, and the minimum number of matching
 * failures within the turn window before the gate fires.
 *
 * Setting `threshold` to 1 means "fire after a single resource-exhaustion
 * error"; higher values absorb transient blips that recover on their own.
 */
export interface ResourcePrecondition {
  /**
   * Exact tool name this precondition applies to (e.g. `"web_scrape"`).
   * The registry key; matched case-sensitively against `call.name`.
   */
  readonly toolName: string;
  /**
   * Returns `true` when a tool-result content string signals that the
   * associated resource is exhausted (rate-limited, quota-hit, etc.).
   */
  readonly isExhaustionError: ResourceExhaustionPredicate;
  /**
   * Number of matching exhaustion failures required before the gate fires.
   * Must be a positive integer. Defaults to {@link DEFAULT_RESOURCE_GATE_THRESHOLD}
   * when not explicitly supplied.
   */
  readonly threshold?: number;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Default minimum failure count before a resource-gate fires.
 *
 * 2 is intentionally conservative: a single transient rate-limit hit should
 * not permanently suppress the tool within the window. Two consecutive
 * exhaustion errors signal a persistent resource constraint.
 */
export const DEFAULT_RESOURCE_GATE_THRESHOLD = 2;

// ---------------------------------------------------------------------------
// Built-in preconditions
// ---------------------------------------------------------------------------

/**
 * Rate-limit and quota-exhaustion signals for `web_scrape`.
 *
 * Covers both the Exa API quota message (`search mode is unavailable`) and
 * the generic SSRF/rate-limit surface (`rate limit`, `429`). The missing-key
 * arm is anchored to the backend's `Set EXA_API_KEY` remediation phrase so an
 * unrelated error that merely mentions the variable name does not count.
 */
const WEB_SCRAPE_EXHAUSTION_RE =
  /search mode is unavailable|rate.?limit|429 Too Many|\bHTTP 429\b|quota.?exceeded|Set EXA_API_KEY/i;

// Ignore rate-limit tokens in URLs appended to raw HTTP errors.
function stripUrlSuffix(content: string): string {
  return content.replace(/ for https?:\/\/\S+/gi, '');
}

/**
 * Built-in precondition for `web_scrape` search-mode rate limits.
 *
 * Fires after {@link DEFAULT_RESOURCE_GATE_THRESHOLD} consecutive exhaustion
 * errors to surface a targeted "change search mode or wait" hint, rather than
 * letting the model blindly retry the same failing call.
 */
export const WEB_SCRAPE_RATE_LIMIT_PRECONDITION: ResourcePrecondition = {
  toolName: 'web_scrape',
  isExhaustionError: (content) => WEB_SCRAPE_EXHAUSTION_RE.test(stripUrlSuffix(content)),
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * Immutable registry of {@link ResourcePrecondition} entries, keyed by tool
 * name. Looked up at pre-dispatch time by {@link checkPreflightResourceGate}.
 *
 * Production code should use {@link DEFAULT_PREFLIGHT_REGISTRY}. Tests can
 * supply a custom registry.
 */
export class PreflightResourceRegistry {
  private readonly byTool: ReadonlyMap<string, ResourcePrecondition>;

  constructor(preconditions: readonly ResourcePrecondition[]) {
    const m = new Map<string, ResourcePrecondition>();
    for (const p of preconditions) {
      m.set(p.toolName, Object.freeze({ ...p }));
    }
    this.byTool = m;
  }

  /** Look up the precondition for `toolName`, or `undefined` if none. */
  get(toolName: string): ResourcePrecondition | undefined {
    return this.byTool.get(toolName);
  }

  /** Number of registered preconditions. */
  get size(): number {
    return this.byTool.size;
  }
}

/**
 * Production registry — covers every tool family with a known resource-
 * exhaustion signal. Extend by adding entries to this array; the registry is
 * consumed at session construction time and never mutated at runtime.
 */
export const DEFAULT_PREFLIGHT_REGISTRY = new PreflightResourceRegistry([
  WEB_SCRAPE_RATE_LIMIT_PRECONDITION,
]);

// ---------------------------------------------------------------------------
// Gate function
// ---------------------------------------------------------------------------

/**
 * Pre-flight resource gate consumer (#4476 item 2).
 *
 * Before dispatching `call`, consults the {@link PreflightResourceRegistry}
 * and the session-scoped {@link ToolCallLedger}. If the tool has a registered
 * precondition and that precondition has been violated at least `threshold`
 * times after the last success within the current turn window, the call is
 * refused with a targeted hint — without executing it again.
 *
 * Returns the blocking `ToolResult` when the gate fires, or `null` to proceed.
 * Never throws — a lookup or predicate failure degrades gracefully to `null`.
 *
 * ### "Success clears the gate" contract
 *
 * Mirroring `checkCrossTurnRepeatFailure`: only errors AFTER the last success
 * count toward the threshold. A tool that hits a rate limit, backs off, and
 * succeeds once resets cleanly — the gate does not fire for the next call.
 *
 * @internal Called from {@link runPreDispatchGates} as step 2d.
 */
export function checkPreflightResourceGate(
  call: ToolCall,
  ledger: ToolCallLedgerReader,
  registry: PreflightResourceRegistry = DEFAULT_PREFLIGHT_REGISTRY,
): ToolResult | null {
  let precondition: ResourcePrecondition | undefined;
  try {
    precondition = registry.get(call.name);
  } catch {
    // Failure-isolated: a throwing registry must never block execution.
    return null;
  }
  if (precondition === undefined) return null;

  let history;
  try {
    history = ledger.lookup(call);
  } catch {
    // Failure-isolated: a throwing ledger must never block execution.
    return null;
  }
  if (history.length === 0) return null;

  // Apply "success clears the gate" — only count errors after the last success.
  const lastSuccessIdx = history.reduce(
    (best, e, i) => (e.result.isError !== true ? i : best),
    -1,
  );
  const tail = lastSuccessIdx === -1 ? history : history.slice(lastSuccessIdx + 1);
  if (tail.length === 0) return null;

  // Count exhaustion-pattern errors in the post-success tail. The predicate is
  // caller-supplied (custom registries), so it is failure-isolated like the
  // ledger lookup: a throwing predicate degrades to `null` (allow the call).
  let exhaustionErrors;
  try {
    exhaustionErrors = tail.filter(
      (e) => e.result.isError === true && precondition.isExhaustionError(e.result.content),
    );
  } catch {
    return null;
  }

  const threshold = precondition.threshold ?? DEFAULT_RESOURCE_GATE_THRESHOLD;
  if (exhaustionErrors.length < threshold) return null;

  // Quote the most recent exhaustion error for actionability, sanitized to
  // strip ANSI/control sequences (prompt-injection amplification vector).
  const lastError = exhaustionErrors.at(-1);
  const rawSummary =
    lastError?.result.content.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  const sanitized = rawSummary
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F-\x9F]/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  const truncated = sanitized.length > 240 ? `${sanitized.slice(0, 240)}…` : sanitized;

  debugLog(
    `[preflight-resource-gate #4476] refused ${call.name} after ${exhaustionErrors.length} exhaustion errors`,
  );

  return {
    content:
      `Pre-flight resource gate: "${call.name}" has hit a resource-exhaustion error ` +
      `${exhaustionErrors.length} time(s) within recent turns, so this call was NOT executed again. ` +
      `The last exhaustion error was: ${truncated}\n\n` +
      `Retrying it verbatim will fail the same way. Wait for the resource to recover, ` +
      `change the tool arguments (e.g. use a different mode), or stop and report the blocker.`,
    isError: true,
    failureClass: 'repeat-failure',
  };
}
