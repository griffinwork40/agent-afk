# #3847 — shared path policy, incremental slices

## Verified base and scope

Base / starting HEAD: `d97a3747d320eb3d927ca22ab9bad9ba4c8554d1`.
The base is an ancestor of this proposal. #4036 already introduced the shared
read credential floor. This change extends that implementation rather than
recreating it. It is a **partial proposal**, not closure of #3847.

## Shipped in slice 2 (PRs #4036, #4555)

- `decidePathAccess(path, op, actorScope, fallbackBase)` now decides the read or
  write credential floor **before** actor-root containment. Denials distinguish
  `credential` from `roots` and carry the anchored absolute path.
- `resolveAndContain`, path approval, and patch validation consume that decision.
  Protected writes never prompt for grants that the write handler would reject.
  Patch validation retains `write_denied` versus `path_containment` error codes.
- Root containment lives in `path-policy.roots.ts`. The existing
  `wouldBeRestricted` adapter, including bash's extracted-path advisory caller,
  uses that same root decision. Its result is intentionally **roots-only**.
- Plain and native write-floor canonical forms remain separate, preserving the
  Windows 8.3 long-name guard. Read carve-outs remain exact-file exceptions;
  operator read-denylist entries still outrank them. No write carve-outs exist.
- Undefined resolve base remains unconfined; an explicitly empty roots array
  with a concrete base remains deny-all except for write-only scratch. Scratch
  cannot override the credential floor. Existing symlink/dangling-target
  revalidation and live write-denylist resolution remain in place.

## Shipped in slice 3 (this PR — Refs #3847, step B)

Base: `aec7a556c0ab9a234f0256020abaa4c2ef060b7a`.

- **Bash hard restriction hook check 2 consults `decidePathAccess` for the
  message only, reading the returned `matched` value to annotate the block
  reason** (#3847 step B, partial). The lexical scan
  (`mentionsRestrictedRoot`) identifies the matched root and blocks unconditionally.
  The policy result does not yet control the block decision.
- Extracted `restrictedPathBlock(sub, headless)` helper from
  `createBashRestrictionHook` to stay under the 200-line function ceiling. The
  helper calls `decidePathAccess(sub, 'read')` (no scope — floor-only, consistent
  with check 2's intent). Originally it replaced the displayed root with the
  canonical denylist entry. The #5098 follow-up preserves the matched root
  candidate and adds the policy match in parentheses for credential roots;
  bash-only extras have no floor annotation. This is not the raw command operand:
  home references and Windows separators have already been normalized.
- Behaviour-preserving: `decidePathAccess` returns `deny/credential` for
  BUILTIN_READ_DENYLIST paths and `allow` for bash-only extras (e.g.
  `~/Library/Application Support`, LaunchAgents). Both classes still block — no
  allow/deny outcome changes.
- **49 equivalence (golden/characterization) tests** written BEFORE the change in
  `bash-restriction-hook.check2-policy.test.ts` pin current allow/deny outcomes
  for credential roots, bash-only extras, headless floor, interactive carve-outs,
  grant-filtered paths, and the documented variable-assembly bypass. All 49 pass
  unchanged after the migration.
- The advisory (non-blocking) bash path extractor (`wouldBeRestricted` adapter)
  is unchanged; it deliberately has no credential floor.
- No baseline files increased; all source files remain below 350 code lines and
  all functions below 200 lines; all 23 `check:audits` gates passed.

## Independent review and verification (slice 2)

A separate security reviewer read the diff and the new policy modules, ran
scoped tests, and approved with no blocking bypass or regression found. Review
notes: retain the redundant write-handler floor checks during incremental
migration, and document the advisory's deliberately floor-free contract.
Existing patch validation tests cover both structured denial codes; the native
canonical-spelling test also exercises `decidePathAccess` directly.

Verified locally: handler suite, hook suite (including Windows-spelling bash
goldens), file-checkpoint suite, AFK-mode gate, cross-classifier goldens,
subagent root validation, live bypass toggling, POSIX guard, `pnpm lint`,
`pnpm build`, test-typecheck ratchet, and all 16 `check:audits` gates. No baseline
files were increased and all source files remain below 350 code lines.

## Shipped in slice 4 (this PR — Refs #3847, sensitive-root derivation)

Base: 234b2864ef0f118b1f78ee143a17fb84525d35b8.

- **Sensitive-root candidate derivation centralized** into
  `bash-restriction-hook.policy.ts` (`buildSensitiveRootCandidates()`).
  The identical four-source candidate assembly that existed independently in
  `deriveRestrictedSubstrings` (line 943-950) and `headlessRestrictedSubstrings`
  (line 1034-1042) of `bash-restriction-hook.ts` is now a single shared call.
  `readDenylistExtrasAsSpelled` moved to the new sibling file alongside it.
- Behaviour-preserving: the interactive grant-filter and headless unfiltered
  semantics are unchanged — `deriveRestrictedSubstrings` still applies the
  grant filter; `headlessRestrictedSubstrings` still returns the full set
  with no filter. No path denied today becomes allowed; none allowed becomes denied.
- **18 characterization (golden) tests** written BEFORE the change in
  `bash-restriction-hook.sensitive-roots.test.ts` pin current allow/deny
  outcomes for the candidate set, grant-filter semantics, headless floor,
  and derivation stability. All 18 pass unchanged after the migration.
- All 49 existing check2-policy equivalence tests, 190 main hook tests,
  25 win32 tests, and 107 readonly-gate tests also pass (389 total / 1
  pre-existing skip).
- No baseline files increased; all source files remain below 350 code lines
  and all functions below 200 lines; all 23 `check:audits` gates passed.

## Exact remaining scope (keep issue open)

1. ~~Migrate the bash **hard restriction hook's** credential-floor decision to the
   policy (equivalence goldens first).~~ **Done in slice 3.**
2. ~~Centralize sensitive-root candidate derivation into one shared helper.~~
   **Done in slice 4.**
   Next: migrate interactive grant semantics and headless carve-out logic
   incrementally. Do not replace heuristics with the incomplete advisory token
   scan: that would drop protections for interpreter-assembled, embedded,
   variable and Windows spellings.
3. Migrate the AFK-mode gate's workspace-escape decisions only after equivalence
   tests pin its distinct risk/approval semantics.
4. Consolidate remaining duplicate handler floor checks and resolution calls
   after their error attribution and dangling-write-target contracts are pinned.
   Plain and native forms are both required; fresh target revalidation is
   deliberate.
5. Reconcile denial-circuit-breaker integration and consistent safer-alternative
   metadata without changing stable denial markers used by telemetry.

No concurrent sandbox (#3845) or command-classifier (#3846) integration is
included. Bash advisories remain non-blocking under ADR 0001. String checks and
check-before-open are not an adversarial OS security boundary; this change does
not claim to fix shell indirection or filesystem races.
