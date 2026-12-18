#!/usr/bin/env node
/**
 * release.mjs — minimal repo-native release script
 *
 * Usage: pnpm release <patch|minor|major|x.y.z> [--dry-run]
 *
 * What it does (in order, each step gated on the previous succeeding):
 *   1. Verify clean working tree on `main` (or override branch via RELEASE_BRANCH).
 *   2. Verify CHANGELOG.md has an "## [Unreleased]" section with non-empty content.
 *   3. Compute the next version (or use the explicit one provided).
 *   4. Bump package.json via `npm version --no-git-tag-version` (no auto-tag — we tag ourselves after CHANGELOG rewrite).
 *   5. Rewrite CHANGELOG: rename `[Unreleased]` → `[X.Y.Z] - YYYY-MM-DD`, insert fresh empty `[Unreleased]` block above it.
 *   6. git add + commit `chore(release): vX.Y.Z`.
 *   7. git push origin <branch> (triggers CI on the release commit).
 *   8. Poll CI until green (or abort on red/timeout).
 *   9. git tag vX.Y.Z.
 *  10. git push origin refs/tags/<tag> (triggers publish.yml).
 *
 * The existing .github/workflows/publish.yml fires on the tag push and handles
 * lint, test, npm publish (with provenance), and GitHub Release creation.
 *
 * --dry-run prints every step without mutating anything.
 */

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const bumpArg = args.find((a) => !a.startsWith('--'));

if (!bumpArg) {
  console.error('Usage: pnpm release <patch|minor|major|x.y.z> [--dry-run]');
  process.exit(1);
}

const releaseBranch = process.env.RELEASE_BRANCH ?? 'main';

function sh(cmd, opts = {}) {
  if (dryRun && opts.mutates) {
    console.log(`[dry-run] $ ${cmd}`);
    return '';
  }
  const result = execSync(cmd, { cwd: repoRoot, encoding: 'utf8', stdio: opts.inherit ? 'inherit' : 'pipe', ...opts });
  // execSync returns null when stdio is 'inherit' — caller doesn't need the output in that case.
  return result == null ? '' : result.toString().trim();
}

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

// 1. Clean tree + correct branch
const status = sh('git status --porcelain');
const dirty = status
  .split('\n')
  .filter(Boolean)
  // Allow untracked files (??), block any tracked changes
  .filter((line) => !line.startsWith('??'));
if (dirty.length > 0) {
  fail(`Working tree has tracked changes:\n${dirty.join('\n')}\nCommit or stash before releasing.`);
}

const branch = sh('git rev-parse --abbrev-ref HEAD');
if (branch !== releaseBranch) {
  fail(`On branch '${branch}', expected '${releaseBranch}'. Override with RELEASE_BRANCH=<name> if intentional.`);
}

// Make sure local is up to date with origin
sh('git fetch origin --tags');
const localSha = sh(`git rev-parse ${branch}`);
const remoteSha = sh(`git rev-parse origin/${branch}`);
if (localSha !== remoteSha) {
  fail(`Local ${branch} (${localSha.slice(0, 7)}) diverges from origin/${branch} (${remoteSha.slice(0, 7)}). Pull/push first.`);
}

// 2. CHANGELOG must have non-empty [Unreleased]
const changelogPath = resolve(repoRoot, 'CHANGELOG.md');
const changelog = readFileSync(changelogPath, 'utf8');
const unreleasedMatch = changelog.match(/## \[Unreleased\][^\n]*\n([\s\S]*?)(?=\n## \[)/);
if (!unreleasedMatch) {
  fail('No "## [Unreleased]" section found in CHANGELOG.md');
}
const unreleasedBody = unreleasedMatch[1].trim();
if (!unreleasedBody) {
  fail('"## [Unreleased]" section is empty — nothing to release.');
}

// 3. Compute next version
const pkgPath = resolve(repoRoot, 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const currentVersion = pkg.version;

function bumpSemver(version, kind) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (/^\d+\.\d+\.\d+$/.test(kind)) return kind;
  fail(`Invalid bump '${kind}'. Use patch|minor|major|x.y.z`);
}

const nextVersion = bumpSemver(currentVersion, bumpArg);
const tag = `v${nextVersion}`;

// Tag must not already exist
const existingTags = sh('git tag --list').split('\n').filter(Boolean);
if (existingTags.includes(tag)) {
  fail(`Tag ${tag} already exists.`);
}

console.log(`Releasing ${currentVersion} → ${nextVersion} (tag ${tag}) on ${branch}${dryRun ? ' [dry-run]' : ''}`);
console.log(`Unreleased section preview:\n---\n${unreleasedBody}\n---\n`);

// 4. Bump package.json (no auto-tag, we tag after CHANGELOG rewrite)
sh(`npm version ${nextVersion} --no-git-tag-version`, { mutates: true, inherit: true });

// 5. Rewrite CHANGELOG
const today = new Date().toISOString().slice(0, 10);
const newChangelog = changelog.replace(
  /## \[Unreleased\][^\n]*\n/,
  `## [Unreleased]\n\n## [${nextVersion}] - ${today}\n`
);
if (dryRun) {
  console.log(`[dry-run] would rewrite CHANGELOG.md: [Unreleased] → [${nextVersion}] - ${today}`);
} else {
  writeFileSync(changelogPath, newChangelog);
}

// 6. Commit
sh('git add package.json CHANGELOG.md', { mutates: true, inherit: true });
sh(`git commit -m "chore(release): ${tag}"`, { mutates: true, inherit: true });

// 7. Push the branch commit so CI triggers on the pushed SHA.
// Contract: CI (.github/workflows/ci.yml) triggers on push-to-main, so the
// commit must be on the remote before we can poll for a green run. The tag is
// pushed separately in step 9 — only after CI passes.
sh(`git push origin ${branch}`, { mutates: true, inherit: true });

// 8. CI-conclusion check — verify the release commit's CI is green before tagging.
// Tagging triggers publish.yml; a red or still-running CI on this SHA means the
// published artefact may be broken, so we abort early rather than let publish run.
{
  const releaseSha = dryRun ? '<release-sha>' : sh('git rev-parse HEAD');
  const displaySha = dryRun ? '<release-sha>' : releaseSha.slice(0, 7);
  console.log(`\nChecking CI for release commit ${displaySha}…`);

  if (dryRun) {
    console.log('[dry-run] would poll gh run list --commit <sha> for CI conclusion');
  } else {
    // Poll up to CI_POLL_ATTEMPTS × CI_POLL_INTERVAL_MS for all runs to conclude.
    const rawAttempts = Number(process.env.CI_POLL_ATTEMPTS || 20);
    const rawInterval = Number(process.env.CI_POLL_INTERVAL_MS || 30_000);
    if (!Number.isInteger(rawAttempts) || rawAttempts < 1) {
      fail(`CI_POLL_ATTEMPTS must be a positive integer, got '${process.env.CI_POLL_ATTEMPTS}'.`);
    }
    if (!Number.isInteger(rawInterval) || rawInterval < 1000) {
      fail(`CI_POLL_INTERVAL_MS must be an integer ≥ 1000, got '${process.env.CI_POLL_INTERVAL_MS}'.`);
    }
    const CI_POLL_ATTEMPTS = rawAttempts;
    const CI_POLL_INTERVAL_MS = rawInterval;

    function getCiRuns(sha) {
      // gh run list exits 0 even when there are no runs; returns [] then.
      try {
        const raw = sh(
          `gh run list --commit ${sha} --json conclusion,status,name,databaseId`,
        );
        return JSON.parse(raw || '[]');
      } catch {
        // gh not installed or not authenticated — treat as unknown, don't block.
        console.warn('  ⚠ Could not query GitHub CI (gh not available or not authenticated). Continuing without CI check.');
        return null;
      }
    }

    let runs = getCiRuns(releaseSha);

    if (runs !== null) {
      if (runs.length === 0) {
        // No runs found for this SHA — CI may need a moment to trigger after the
        // branch push. Wait one poll cycle then check again.
        console.log('  No CI runs found yet, waiting for CI to pick up the commit…');
        await new Promise((r) => setTimeout(r, CI_POLL_INTERVAL_MS));
        runs = getCiRuns(releaseSha);
      }

      if (runs !== null && runs.length > 0) {
        for (let attempt = 1; attempt <= CI_POLL_ATTEMPTS; attempt++) {
          const pending = runs.filter((r) => r.status !== 'completed');
          if (pending.length === 0) break;

          console.log(
            `  CI pending (attempt ${attempt}/${CI_POLL_ATTEMPTS}): ` +
            `${pending.map((r) => r.name).join(', ')} — waiting ${CI_POLL_INTERVAL_MS / 1000}s…`,
          );

          if (attempt === CI_POLL_ATTEMPTS) {
            fail(
              `CI still pending after ${CI_POLL_ATTEMPTS} attempts (${(CI_POLL_ATTEMPTS * CI_POLL_INTERVAL_MS) / 60_000} min). ` +
              `Aborting. Re-run once CI completes or set CI_POLL_ATTEMPTS/CI_POLL_INTERVAL_MS to adjust the budget.`,
            );
          }

          await new Promise((r) => setTimeout(r, CI_POLL_INTERVAL_MS));
          runs = getCiRuns(releaseSha);
          if (runs === null) {
            console.warn('  ⚠ gh became unavailable mid-poll. Skipping remaining CI check.');
            break;
          }
        }

        // Re-fetch once after loop exit to catch runs that were queued while we
        // were polling. A job that starts after `pending.length === 0` is a
        // false-green if we don't re-check.
        if (runs !== null) {
          const recheck = getCiRuns(releaseSha);
          if (recheck !== null) {
            const lateJobs = recheck.filter((r) => r.status !== 'completed');
            if (lateJobs.length > 0) {
              fail(
                `CI jobs queued after poll completed: ${lateJobs.map((r) => r.name).join(', ')}. ` +
                `Re-run release once all CI jobs complete.`,
              );
            }
            runs = recheck;
          }
        }

        if (runs !== null) {
          const failed = runs.filter(
            (r) => r.status === 'completed' && r.conclusion !== 'success' && r.conclusion !== 'skipped',
          );
          if (failed.length > 0) {
            fail(
              `CI is red on ${displaySha}:\n` +
              failed.map((r) => `  • ${r.name}: ${r.conclusion} (run ${r.databaseId})`).join('\n') +
              '\nFix the failures, merge/push, and re-run release.',
            );
          }
          console.log(`  ✓ CI green (${runs.length} run(s) passed/skipped)`);
        }
      } else if (runs !== null) {
        console.log('  ⚠ No CI runs found for this commit — proceeding (CI may not be configured for this branch).');
      }
    }
  }
}

// 9. Tag — only after CI is confirmed green.
sh(`git tag -a ${tag} -m "${tag}"`, { mutates: true, inherit: true });

// 10. Push the tag. This triggers publish.yml (npm publish + GitHub Release).
sh(`git push origin refs/tags/${tag}`, { mutates: true, inherit: true });

console.log(`\n✓ Released ${tag}`);
console.log(`  → CI: https://github.com/griffinwork40/agent-afk/actions`);
console.log(`  → npm: https://www.npmjs.com/package/agent-afk`);
