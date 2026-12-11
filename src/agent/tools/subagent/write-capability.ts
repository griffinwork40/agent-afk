/**
 * The single write-capability predicate for a child tool surface.
 *
 * Shared by the `agent` tool path (`resolveChildToolAccess` →
 * `childWriteCapable`) and compose node resolution (`resolveComposeNodeAgent`
 * → `readOnly`), so both dispatch paths agree on which named agents are
 * read-only for the #3754 implementation-intent gate.
 *
 * @module agent/tools/subagent/write-capability
 */

/**
 * True when the surface can mutate the filesystem: it can call write_file /
 * edit_file / patch_apply, or it can run bash without the read-only bash gate.
 * An undefined allowlist means inherit-all, which is write-capable.
 *
 * NOTE: `patch_apply` is intentionally included here because it can overwrite
 * arbitrary files and must therefore trigger worktree isolation when requested.
 * Adding it also feeds compose's read-only gate (`compose-agent-resolve.ts`
 * → `isChildWriteCapable`), so a compose node with only `patch_apply` will now
 * be classified as write-capable there too — which is the correct behaviour
 * (L4-07, #5546).
 */
export function isChildWriteCapable(
  effectiveAllowedTools: readonly string[] | undefined,
  effectiveReadOnlyBash: boolean,
): boolean {
  const canWriteFiles =
    effectiveAllowedTools === undefined ||
    effectiveAllowedTools.includes('write_file') ||
    effectiveAllowedTools.includes('edit_file') ||
    effectiveAllowedTools.includes('patch_apply');
  const canMutateViaBash =
    (effectiveAllowedTools === undefined || effectiveAllowedTools.includes('bash')) &&
    effectiveReadOnlyBash !== true;
  return canWriteFiles || canMutateViaBash;
}
