# Publish workflow

> Companion doc for `.github/workflows/publish.yml`.

## TL;DR

Releases are **manual**. Merging to `main` publishes nothing. A release
happens only when a maintainer pushes a `vX.Y.Z` tag, which fires
`publish.yml` (lint + test + tag-vs-package guardrail + `npm publish
--provenance` + GitHub Release).

The `auto-release.yml` workflow, which bumped, tagged, and published on
every releasable merge to `main`, has been removed.

## Cutting a release

1. Make sure your local `main` matches `origin/main`.
2. Fill the `## [Unreleased]` section of `CHANGELOG.md`. Preview
   entries from conventional commits since the last tag with this
   read-only snippet (no build needed):

   ```bash
   pnpm exec tsx --eval "import('./src/changelog.ts').then(m=>{const c=m.parseCommits(process.cwd()).filter(e=>!/^v\d+\.\d+\.\d+$/.test(e.subject));console.log(m.formatEntries(c,{includeHash:true}))})"
   ```

   Paste those entries under `## [Unreleased]`, or write entries by
   hand. `scripts/release.mjs` refuses to run on an empty
   `[Unreleased]`.

   > **Warning:** do **not** run `scripts/generate-changelog.mjs`
   > before `pnpm release`. It moves the new entries under a dated
   > version heading (the heading `release.mjs` writes itself) and leaves
   > `[Unreleased]` empty, so `pnpm release` then refuses to run.
3. If `engines.node` changed since the last tag, check whether the floor
   was raised (a raised floor is a breaking change, so the release must be
   a major):

   ```bash
   pnpm exec tsx scripts/check-engines-node-floor.ts
   ```

4. Before releasing, verify a completed, successful `ci.yml` run for the
   exact source commit on `main`, including any changelog prep commit.
   Both macOS shards and both Windows shards must each conclude `success`.
   The wrapper checks do not count. macOS shards run only on the nightly
   schedule or manual dispatch. Windows shards also run on pull requests.
   A push to `main` skips both platforms' shards.

   If no run qualifies, start `gh workflow run ci.yml --ref main`. Verify
   that the run's `headSha` matches the source commit, wait for it, and
   check the workflow and shard conclusions. A failed or incomplete run
   blocks the release. The `afk-release` skill performs this preflight;
   `scripts/release.mjs` does not check CI itself.

   This covers the source commit only. The `chore(release)` commit that
   `scripts/release.mjs` creates and tags changes only `package.json` and
   `CHANGELOG.md`. It gets no macOS or Windows shard run: its push run skips
   both platforms, and `publish.yml` runs lint and tests on Ubuntu.

5. Dry-run, then release:

   ```bash
   pnpm release:dry patch   # or minor | major | x.y.z
   pnpm release patch
   ```

   `release.mjs` bumps `package.json`, stamps `[Unreleased]` into a dated
   version heading, commits `chore(release): vX.Y.Z`, tags, and pushes the
   branch and tag with your own credentials.

6. The tag push fires `publish.yml`. Watch it with
   `gh run watch` or in the Actions tab.

Choosing the bump is a human decision now. The Conventional Commits
mapping the old workflow used is still a good default: `!:` or a
`BREAKING CHANGE:` footer means major, `feat:` means minor,
`fix|perf|refactor:` means patch, and docs/chore/test/ci-only means no
release.

## Retrying a failed publish

If `publish.yml` fails after the tag is already on the remote (flaky test,
registry hiccup), re-run it against the existing tag:

```bash
gh workflow run publish.yml --ref vX.Y.Z
```

The "Verify tag matches package.json version" step refuses to publish a
ref whose `package.json` version differs from the tag.

### Missing macOS assets

After the release exists, `publish.yml` calls `macos-app.yml`, which builds
`Agent AFK.app` on a macOS runner and attaches `Agent-AFK.dmg` and
`Agent-AFK.app.zip` to the release. agentafk.com's download button points at
`releases/latest/download/Agent-AFK.dmg`, so a release without the DMG
gives a 404 there. If the release exists but its assets are missing, re-attach
them from `main` (not from the tag, whose copy of the workflow may be stale or
absent):

```bash
gh workflow run macos-app.yml --ref main -f tag=vX.Y.Z
```

The bundle is ad-hoc signed only. It has no Developer ID signature and is
not notarized, so Gatekeeper still warns on first launch.

## What `publish.yml` checks

- **Tag vs `package.json` version.** Prevents publishing anything other
  than what the tag points at.
- **Lint** (`pnpm lint`) and **Test** (`pnpm test`). Runs on
  GitHub-hosted `ubuntu-latest`; npm provenance attestation requires a
  public GitHub-hosted runner.
- **Publish** with the npm CLI, not `pnpm publish` (see the Invariant on
  that step in `publish.yml`).

## Incident history (from the auto-release era)

These incidents happened while `auto-release.yml` existed and the release
jobs ran on self-hosted runners. They are kept for context only; neither
condition holds today.

### v3.46.0: orphan tag race

Auto-release's non-atomic `git push` left `v3.46.0` as an orphan tag off
the main lineage, so every later run recomputed `NEXT=3.46.0` and failed
with "tag already exists". Fixed then with `git push --atomic`.
`v3.46.0` was deprecated on npm.

### v3.47.1: import-shape timeouts

Publish's Test step hit the vitest 5s default under self-hosted runner
load. Fixed by PR #579 (`testTimeout: 15_000`). The tag exists but npm
never received it; the change shipped in v3.48.0.

### v3.50.0: assertion-race flake

FS-write-visibility races in `src/agent/worktree-sweep.test.ts` under
double load (CI and publish on the same laptop). Recovered with
`gh workflow run publish.yml --ref v3.50.0` once the runners were idle.

## Cutting a beta release

Beta releases publish to the `beta` dist-tag on npm (`npm install
agent-afk@beta`). They do not modify the CHANGELOG or use `release.mjs`.
The stable `latest` dist-tag is never touched.

1. Bump `package.json` to a prerelease version:

   ```bash
   npm version 7.4.0-beta.0 --no-git-tag-version
   ```

2. Commit and tag:

   ```bash
   git add package.json
   git commit -F - <<'EOF'
   chore(release): v7.4.0-beta.0
   EOF
   git tag -a v7.4.0-beta.0 -m "v7.4.0-beta.0"
   ```

3. Push the branch and tag:

   ```bash
   git push --atomic origin main refs/tags/v7.4.0-beta.0
   ```

4. The tag push fires `publish-beta.yml`, which publishes with
   `--tag beta`. The stable `publish.yml` also triggers on the tag but
   exits immediately — its guard step rejects prerelease versions.

For subsequent betas, increment the prerelease number:
`7.4.0-beta.1`, `7.4.0-beta.2`, etc. When the stable release is ready,
cut it normally with `pnpm release` — the CHANGELOG `[Unreleased]`
section accumulates all changes across betas and the final stable.

### Pulling a bad beta

```bash
npm dist-tag rm agent-afk beta
npm deprecate agent-afk@7.4.0-beta.0 "Known critical bug — upgrade to a newer beta or the stable release"
```

This removes the `beta` tag so `npm install agent-afk@beta` fails until
a replacement is published. Users who already installed the specific
version are unaffected until they update.

### Prerelease tag hygiene

Tools that call `git describe --tags --abbrev=0` (changelog preview,
engines-node-floor check, afk-release skill preflight) use
`--exclude '*-*'` so prerelease tags never become the baseline for
stable-release tooling.

## Cross-references

- `.github/workflows/publish.yml`: the stable publish workflow
- `.github/workflows/publish-beta.yml`: the beta/prerelease publish workflow
- `.github/workflows/ci.yml`: the PR and `main` test gate and the full
  nightly and manual matrix
- `scripts/release.mjs`: the release script behind `pnpm release`
- `scripts/check-engines-node-floor.ts`: manual major-bump check for a
  raised Node floor
- `scripts/generate-changelog.mjs`: stamps conventional-commit entries and
  a version heading in one step (formerly called by auto-release)
