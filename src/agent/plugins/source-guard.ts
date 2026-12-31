/**
 * Shared guards for reading plugin-authored markdown off disk.
 *
 * Both plugin loaders — `extractPluginSkills` (SKILL.md) and
 * `extractPluginCommands` (commands/*.md) — read third-party files that the
 * user installed but did not write. The two helpers here are the properties
 * both loaders must agree on, extracted so they cannot drift.
 *
 * @module agent/plugins/source-guard
 */

import { realpathSync } from 'fs';
import { sep } from 'path';

/**
 * Normalise plugin markdown before any frontmatter check.
 *
 * Contract: strips one leading UTF-8 BOM, converts both CRLF and a lone CR to
 * LF, and strips NUL and other C0 control chars (keeping `\n` and `\t`).
 * Order is load-bearing: newline normalisation must run before control
 * stripping (a lone CR is folded to `\n` before the control-char pass, so it
 * survives instead of being dropped). Callers MUST apply this to the raw `readFileSync`
 * result before inspecting the frontmatter delimiter — a `---\r\n` or
 * `\uFEFF---\n` prefix otherwise fails a byte-exact `startsWith('---\n')` test
 * and the whole frontmatter block is mistaken for prompt body.
 *
 * Invariant: both third-party markdown loaders — `extractPluginCommands`
 * (command-files.ts, plain-body path) and `parseSkillMetadata`
 * (tool-injector.ts, SKILL.md frontmatter+body) — read untrusted plugin files
 * through this one function, so the normalisation and control-char strip apply
 * uniformly to `commands/*.md` and `SKILL.md` alike.
 *
 * History: this function used to truncate to a 64 KiB character cap. The cut
 * was silent (no marker, no warning), so a long-but-legitimate skill such as
 * pr-triage (~92K chars) reached the model missing its last ~425 lines and
 * the model only noticed because the text ended mid-sentence. File length is
 * not a security signal, and a skill the user installed is meant to be read
 * whole, so the body is now passed through at full length. This function
 * never throws and never collapses non-control content to `''`.
 */
export function normalizeSkillSource(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  // Strip NUL and every other C0 control char, keeping \t (0x09) and \n (0x0A).
  return normalized.replace(/[\x00-\x08\x0B-\x1F]/g, '');
}

/**
 * Resolve `candidate` and return its real path only when it stays inside `root`.
 *
 * Contract: returns `undefined` for a broken link, an unreadable path, or any
 * entry whose resolved target escapes `root` — so a plugin shipping
 * `commands/help.md -> ~/.aws/credentials` is skipped rather than registered as a
 * dispatchable prompt body. Symlinks that stay *within* the plugin tree are
 * deliberately still followed: sharing one prompt across two command names is
 * legitimate authoring, and banning links outright would break it.
 *
 * @param root - The containment root, as a raw (not-yet-resolved) path.
 * @param candidate - The path being checked for containment within `root`.
 * @param preResolvedRoot - Optional `realpathSync(root)` result, computed once
 *   by the caller. When a caller walks many candidates under the same root
 *   (e.g. a directory tree), resolving `root` fresh on every call lets a
 *   symlink swap mid-walk silently shift the containment baseline between
 *   entries; passing the root's realpath once up front pins it for the whole
 *   walk. Callers that omit it keep today's per-call `realpathSync(root)`
 *   behavior.
 */
export function resolveContained(
  root: string,
  candidate: string,
  preResolvedRoot?: string,
): string | undefined {
  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = preResolvedRoot ?? realpathSync(root);
    realCandidate = realpathSync(candidate);
  } catch {
    return undefined;
  }
  if (realCandidate === realRoot) return realCandidate;
  return realCandidate.startsWith(realRoot + sep) ? realCandidate : undefined;
}
