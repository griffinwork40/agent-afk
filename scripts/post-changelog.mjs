#!/usr/bin/env node
/**
 * post-changelog.mjs — Post a Threads update for a given agent-afk release.
 *
 * Usage:
 *   node scripts/post-changelog.mjs [version] [--dry-run]
 *
 * Examples:
 *   node scripts/post-changelog.mjs 3.25.2
 *   node scripts/post-changelog.mjs --dry-run          # uses package.json version
 *   node scripts/post-changelog.mjs 3.25.2 --dry-run
 *
 * Requires:
 *   - Either AFK_RELEASE_THREADS_TOKEN env var (preferred for CI — routes to a
 *     release-dedicated account) OR ~/.config/threads-cli/config.json (default
 *     fallback for ad-hoc terminal use).
 *     Keeping the env-var name distinct (AFK_RELEASE_*) prevents accidental
 *     bleed from local shells that already export THREADS_ACCESS_TOKEN.
 *
 * Optional:
 *   - AFK_RELEASE_THREADS_TOPIC_TAG env var — when set, passes topic_tag to
 *     the Threads API container-create call. Meta-curated tags only (e.g.
 *     "Agent AFK"). Invalid/unknown tags surface as a 400 from the API.
 *
 * Idempotency:
 *   Already-posted versions are tracked in ~/.local/share/threads-data/posted-versions.json.
 *   Re-running for the same version exits 0 without posting.
 *
 * Exit codes:
 *   0 — posted successfully, or already posted (idempotent no-op)
 *   1 — failure (parse error, API error, etc.)
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const versionArg = args.find((a) => !a.startsWith('--'));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fail(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Resolve version
// ---------------------------------------------------------------------------

let version;
if (versionArg) {
  // Accept with or without leading 'v'
  version = versionArg.replace(/^v/, '');
} else {
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
  version = pkg.version;
}

if (!/^\d+\.\d+\.\d+/.test(version)) {
  fail(`Invalid version: ${version}`);
}

// ---------------------------------------------------------------------------
// Idempotency check
// ---------------------------------------------------------------------------

const stateDir = resolve(homedir(), '.local', 'share', 'threads-data');
const stateFile = resolve(stateDir, 'posted-versions.json');

function loadState() {
  if (!existsSync(stateFile)) return { posted: [] };
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return { posted: [] };
  }
}

function saveState(state) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

const state = loadState();
if (state.posted.includes(version)) {
  console.log(`Already posted v${version}, skipping.`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Parse CHANGELOG.md for the target version
// ---------------------------------------------------------------------------

const changelogPath = resolve(repoRoot, 'CHANGELOG.md');
const changelog = readFileSync(changelogPath, 'utf8');

/**
 * Extract the markdown section for `version` from the changelog.
 * Returns the lines between `## [X.Y.Z]` and the next `## [` heading.
 */
function extractVersionSection(text, ver) {
  const lines = text.split('\n');
  const startPattern = new RegExp(`^## \\[${ver.replace(/\./g, '\\.')}\\]`);
  const nextVersionPattern = /^## \[/;

  let inSection = false;
  const sectionLines = [];

  for (const line of lines) {
    if (!inSection) {
      if (startPattern.test(line)) {
        inSection = true;
        // Don't include the heading itself — we compose our own
      }
      continue;
    }
    // Stop at the next version heading
    if (nextVersionPattern.test(line)) break;
    sectionLines.push(line);
  }

  return sectionLines;
}

const sectionLines = extractVersionSection(changelog, version);
if (sectionLines.length === 0) {
  fail(`No changelog section found for v${version}`);
}

// ---------------------------------------------------------------------------
// Parse subsections (Added, Changed, Fixed, Removed)
// ---------------------------------------------------------------------------

/**
 * Parse the section lines into a map of { sectionName -> bullet[] }.
 * Bullet text strips the leading `- ` and trailing ` (hash)` commit suffix.
 */
function parseSections(lines) {
  // Desired display order
  const ORDER = ['Added', 'Changed', 'Fixed', 'Removed'];
  const sections = {};
  let current = null;

  for (const line of lines) {
    const headingMatch = line.match(/^### (.+)/);
    if (headingMatch) {
      current = headingMatch[1].trim();
      sections[current] = [];
      continue;
    }
    if (current && line.startsWith('- ')) {
      // Strip trailing commit hash like ` (abc1234)` or ` (#123) (abc1234)`
      const text = line
        .slice(2)
        .replace(/\s+\([0-9a-f]{7,}\)$/, '')
        .replace(/\s+\(#\d+\)\s+\([0-9a-f]{7,}\)$/, '')
        .replace(/\s+\(#\d+\)$/, '')
        .trim();
      if (text.startsWith('Merge ')) continue;
      if (text) sections[current].push(text);
    }
  }

  // Return in canonical order, omitting empty/absent sections
  return ORDER.filter((name) => sections[name] && sections[name].length > 0).map((name) => ({
    name,
    bullets: sections[name],
  }));
}

const sections = parseSections(sectionLines);
if (sections.length === 0) {
  fail(`No bullet entries found in changelog section for v${version}`);
}

// ---------------------------------------------------------------------------
// Format the Threads post
// ---------------------------------------------------------------------------

const MAX_CHARS = 500;

// Invariant: the footer URL must be visible on every post regardless of
// truncation. The body is sized against MAX_CHARS - FOOTER.length so a
// trailing '…' (when bullets overflow) lands BEFORE the footer, never
// after. Threads auto-linkifies bare domains, so no `https://` prefix
// needed — keeps the footer compact (14 chars including the leading
// blank line).
const FOOTER = '\n\nagentafk.com';

/**
 * Build the post text from the parsed sections.
 * If it exceeds MAX_CHARS, drop trailing bullets one at a time until it fits,
 * then append '…'. The footer URL is appended last and always preserved.
 */
function formatPost(ver, parsedSections) {
  const header = `agent-afk v${ver}`;
  const bodyBudget = MAX_CHARS - FOOTER.length;

  // Build lines for each section
  const bodyLines = [];
  for (const { name, bullets } of parsedSections) {
    bodyLines.push('');
    bodyLines.push(name);
    for (const b of bullets) {
      bodyLines.push(`• ${b}`);
    }
  }

  const fullText = header + bodyLines.join('\n');
  if (fullText.length <= bodyBudget) return fullText + FOOTER;

  // Truncate: drop bullets from the end until it fits (with '…')
  // Work with a flat list of all bullet lines tagged by section
  const allBulletLines = [];
  for (const { name, bullets } of parsedSections) {
    for (const b of bullets) {
      allBulletLines.push({ section: name, text: `• ${b}` });
    }
  }

  // Binary-search style: drop from the tail
  while (allBulletLines.length > 0) {
    allBulletLines.pop();

    // Rebuild from remaining bullets
    const grouped = {};
    for (const { section, text } of allBulletLines) {
      if (!grouped[section]) grouped[section] = [];
      grouped[section].push(text);
    }

    const truncatedLines = [];
    for (const { name } of parsedSections) {
      if (!grouped[name]) continue;
      truncatedLines.push('');
      truncatedLines.push(name);
      for (const t of grouped[name]) truncatedLines.push(t);
    }

    const candidate = header + truncatedLines.join('\n') + '\n…';
    if (candidate.length <= bodyBudget) return candidate + FOOTER;
  }

  // Edge case: header alone exceeds budget (shouldn't happen with sane versions)
  return (header + '\n…').slice(0, bodyBudget) + FOOTER;
}

const postText = formatPost(version, sections);

// ---------------------------------------------------------------------------
// Dry-run output
// ---------------------------------------------------------------------------

if (dryRun) {
  console.log('--- DRY RUN — would post to Threads ---\n');
  console.log(postText);
  console.log(`\n--- ${postText.length} / ${MAX_CHARS} chars ---`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Post to Threads via API (native fetch, no Python CLI dependency)
// ---------------------------------------------------------------------------

const API_BASE = 'https://graph.threads.net/v1.0';

// Resolve access token: AFK_RELEASE_THREADS_TOKEN (CI, release-dedicated
// account) → THREADS_ACCESS_TOKEN → ~/.config/threads-cli/config.json.
const releaseToken = process.env['AFK_RELEASE_THREADS_TOKEN'];
const token = releaseToken
  || process.env['THREADS_ACCESS_TOKEN']
  || (() => {
    try {
      const cfgPath = resolve(homedir(), '.config', 'threads-cli', 'config.json');
      return JSON.parse(readFileSync(cfgPath, 'utf8')).access_token;
    } catch { return null; }
  })();

if (!token) {
  fail('No access token: set AFK_RELEASE_THREADS_TOKEN, THREADS_ACCESS_TOKEN, or save one to ~/.config/threads-cli/config.json');
}

const tokenSource = releaseToken
  ? 'AFK_RELEASE_THREADS_TOKEN'
  : process.env['THREADS_ACCESS_TOKEN']
    ? 'THREADS_ACCESS_TOKEN'
    : '~/.config/threads-cli/config.json (default)';

const topicTag = (process.env['AFK_RELEASE_THREADS_TOPIC_TAG'] ?? '').trim();
const tagSuffix = topicTag ? ` with topic tag "${topicTag}"` : '';
console.log(`Posting v${version} to Threads via ${tokenSource}${tagSuffix}...`);

const authHeader = { Authorization: `Bearer ${token}` };

// Step 1: Resolve user ID
const meRes = await fetch(`${API_BASE}/me?fields=id`, { headers: authHeader });
if (!meRes.ok) fail(`API error (me): HTTP ${meRes.status}`);
const meData = await meRes.json();
if (meData.error) fail(`API error (me): ${meData.error.message}`);
const userId = meData.id;

// Step 2: Create container
const containerParams = new URLSearchParams({
  text: postText,
  media_type: 'TEXT',
});
if (topicTag) containerParams.set('topic_tag', topicTag);

const createRes = await fetch(`${API_BASE}/${userId}/threads`, {
  method: 'POST',
  headers: authHeader,
  body: containerParams,
});
if (!createRes.ok) fail(`API error (create container): HTTP ${createRes.status}`);
const createData = await createRes.json();
if (createData.error) fail(`API error (create container): ${createData.error.message}`);
const containerId = createData.id;

// Step 2.5: Poll container status until FINISHED
// Threads API requires the container to reach FINISHED status before publish.
const MAX_POLL_ATTEMPTS = 12;
const POLL_INTERVAL_MS = 5000;
let containerReady = false;
for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
  const statusRes = await fetch(
    `${API_BASE}/${containerId}?fields=status,error_message`,
    { headers: authHeader },
  );
  if (!statusRes.ok) fail(`API error (poll container): HTTP ${statusRes.status}`);
  const statusData = await statusRes.json();
  if (statusData.error) fail(`API error (poll container): ${statusData.error.message}`);
  if (statusData.status === 'FINISHED') {
    containerReady = true;
    break;
  }
  if (statusData.status === 'ERROR') {
    fail(`Container failed with error: ${statusData.error_message ?? 'unknown'}`);
  }
  // status is IN_PROGRESS or similar — wait before next check
  await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
}
if (!containerReady) {
  fail(`Container ${containerId} did not reach FINISHED status after ${MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS / 1000}s`);
}

// Step 3: Publish after container is confirmed FINISHED
const publishRes = await fetch(`${API_BASE}/${userId}/threads_publish`, {
  method: 'POST',
  headers: authHeader,
  body: new URLSearchParams({ creation_id: containerId }),
});
if (!publishRes.ok) fail(`API error (publish): HTTP ${publishRes.status}`);
const publishData = await publishRes.json();
if (publishData.error) fail(`API error (publish): ${publishData.error.message}`);

console.log(`Posted: thread ${publishData.id}`);

// ---------------------------------------------------------------------------
// Record idempotency
// ---------------------------------------------------------------------------

state.posted.push(version);
saveState(state);
console.log(`Recorded v${version} in ${stateFile}`);
