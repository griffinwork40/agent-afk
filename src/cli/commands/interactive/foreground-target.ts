/**
 * Ctrl+B foreground-target resolver.
 *
 * Selects ONE live delegated unit the user can move to the background and
 * exposes its identity, kind, contextual hint and operation. Selection policy
 * lives here; lifecycle ownership stays with the existing executors (the
 * subagent executor's promotion triggers and the detach registry's compose
 * tokens). No new registry is introduced — the resolver re-reads both owners
 * on every call, so a hint or a keypress never acts on a stale reference.
 *
 * Policy:
 *   - A focused id (when the terminal supplies one) wins if it is eligible.
 *   - Otherwise agent before Compose; oldest registration within each kind.
 *   - Compose is one DAG (one detach token per `compose` call) — its nodes are
 *     never individually eligible.
 *   - Bash and every other tool are ineligible; explicit `run_in_background`
 *     Bash and process management are untouched.
 *
 * Declared structurally so the keyboard layer never imports subagent modules
 * (see `subagent-control-boundary.test.ts`).
 *
 * @module cli/commands/interactive/foreground-target
 */

export type ForegroundTargetKind = 'agent' | 'compose';

/** Structural view of the subagent executor's targeted-promotion seam. */
export interface ForegroundAgentSource {
  listPromotableForeground(): string[];
  promoteForeground(
    id: string,
    queuedNote?: { readonly text: string; claimed: boolean },
  ): Promise<{ jobId: string; label: string; sharesWorktree?: boolean } | null>;
}

/** Structural view of the detach registry's targeted surface. */
export interface ForegroundDetachSource {
  listRunningOfKind(kind: 'compose'): string[];
  detach(toolUseId: string, kind: 'compose'): boolean;
}

export interface ForegroundTargetSources {
  subagentControl?: ForegroundAgentSource | undefined;
  detachRegistry?: ForegroundDetachSource | undefined;
}

export interface ForegroundTarget {
  readonly id: string;
  readonly kind: ForegroundTargetKind;
  /** Contextual hint for the live progress banner. */
  readonly hint: string;
}

const HINTS: Record<ForegroundTargetKind, string> = {
  agent: 'ctrl+b to background agent',
  compose: 'ctrl+b to background compose',
};

function listAgents(src: ForegroundTargetSources): string[] {
  try {
    return src.subagentControl?.listPromotableForeground() ?? [];
  } catch {
    return [];
  }
}

function listComposes(src: ForegroundTargetSources): string[] {
  try {
    return src.detachRegistry?.listRunningOfKind('compose') ?? [];
  } catch {
    return [];
  }
}

/**
 * Resolve the single foreground target for Ctrl+B, or `undefined` when no
 * eligible delegated work is live (the hint hides and Ctrl+B is a no-op).
 */
export function resolveForegroundTarget(
  src: ForegroundTargetSources,
  focusedId?: string,
): ForegroundTarget | undefined {
  const agents = listAgents(src);
  const composes = listComposes(src);
  if (focusedId !== undefined) {
    if (agents.includes(focusedId)) return { id: focusedId, kind: 'agent', hint: HINTS.agent };
    if (composes.includes(focusedId)) return { id: focusedId, kind: 'compose', hint: HINTS.compose };
  }
  const agent = agents[0];
  if (agent !== undefined) return { id: agent, kind: 'agent', hint: HINTS.agent };
  const compose = composes[0];
  if (compose !== undefined) return { id: compose, kind: 'compose', hint: HINTS.compose };
  return undefined;
}

/** Live contextual hint (or `undefined` to hide it). */
export function foregroundHint(src: ForegroundTargetSources): string | undefined {
  return resolveForegroundTarget(src)?.hint;
}
