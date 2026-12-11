/**
 * Pure tool-allowlist composition for dispatch hops (agent tool, skill fork).
 *
 * Leaf module: no imports, no I/O. Every function takes tool-name lists and
 * returns a new list (or one of its inputs unchanged), so the cage rules that
 * decide what a child may do are unit-testable without an executor harness.
 *
 * Vocabulary:
 * - `undefined` list = unrestricted (no allowlist at this layer).
 * - cage = the allowlist a parent imposes on what it dispatches.
 * - ceiling = the hard bound on a subtree that scoped delegation can never
 *   widen past (e.g. a read-only skill cage above a research-agent).
 *
 * @module agent/tools/tool-policy
 */

/**
 * Narrow `tools` to `cage`. Fail-closed: the result never contains a tool
 * that either side lacks, and an absent side imposes no restriction.
 *
 *   tools ∩ cage   when both are set
 *   cage           when only the cage is set
 *   tools          when only tools are set (or both absent → undefined)
 *
 * Returns an input array by reference when one side is absent; callers that
 * mutate the result must copy it first.
 */
export function narrowToCage(
  tools: string[] | undefined,
  cage: readonly string[] | string[] | undefined,
): string[] | undefined {
  if (tools === undefined) return cage === undefined ? undefined : (cage as string[]);
  if (cage === undefined) return tools;
  return tools.filter((t) => cage.includes(t));
}

/**
 * The hard bound a scoped parent's delegates are held to. Presence of the
 * object is the signal that the executor was wired for scoped delegation;
 * `tools: undefined` inside it means "no ceiling above this subtree".
 * An executor without this object never widens (fail-closed).
 */
export interface DelegationCeiling {
  readonly tools: readonly string[] | undefined;
}

// Contract: the cage for ONE dispatch from a parent whose definition named
// the target in a scoped `Agent(X)` grant. A named delegate is self-caged by
// its own definition (see SubagentExecutorContext.nestedAgentAllowlist), so
// the parent's narrower surface must not strip tools the delegate declares —
// that is how #5638 left research-agent's git-investigator without bash.
// The widening is bounded three ways:
//   1. only tools the target EXPLICITLY declares are added (an inherit-all
//      target with no allowlist gets the parent cage unchanged, so it cannot
//      pick up a sibling delegate's tools);
//   2. the result is intersected with the ceiling (an outer read-only skill
//      cage still strips bash);
//   3. no ceiling object → no widening (unwired executors stay at #5546).
export function scopedDelegateCage(
  parentCage: string[] | undefined,
  targetTools: string[] | undefined,
  ceiling: DelegationCeiling | undefined,
): string[] | undefined {
  if (parentCage === undefined || targetTools === undefined || ceiling === undefined) return parentCage;
  const widened = [...parentCage];
  for (const t of targetTools) if (!widened.includes(t)) widened.push(t);
  return narrowToCage(widened, ceiling.tools);
}
