/**
 * Contract:
 * Core scanner for the test-waits audit ratchet.  Pure: no I/O, no process
 * exits, no side effects.  Callers own printing and exiting.
 *
 * WHAT WE COUNT (per test file, repo-relative POSIX path):
 *   bareWaitFor  — `vi.waitFor(` calls that carry NO `timeout:` option.
 *                  These fall back to Vitest's 1 000 ms default and are the
 *                  primary flake source on slow Windows CI runners.
 *   fixedSleep   — fixed-duration sleeps: `setTimeout(r, N)` where N > 0 (as
 *                  a Promise resolve/reject callback), `await sleep(N)`,
 *                  `await tick(N)`, `await delay(N)`.  Zero-delay yields
 *                  (setTimeout(r, 0)) are excluded — they are legitimate
 *                  microtask-ordering tools, not timing hacks.
 *
 * RATCHET SEMANTICS (growth-only):
 *   • A file whose count GROWS above its baseline → gate fails.
 *   • A file whose count SHRINKS → gate passes; prints a hint to run --update.
 *   • A new file with count > 0 → gate fails.
 *   • A baselined file that disappears → ignored (deleted files are fine).
 *
 * SCOPE:
 *   Only `*.test.*` files and files under `src/__test-utils__/` or `tests/`
 *   are scanned.  Production source is out of scope.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export const BASELINE_REL = '.test-waits-baseline.json';

export interface FileCounts {
  bareWaitFor: number;
  fixedSleep: number;
}

export interface BaselineEntry {
  bareWaitFor: number;
  fixedSleep: number;
}

export type Baseline = Record<string, BaselineEntry>;

export interface BaselineFile {
  entries: Baseline;
  fileExisted: boolean;
}

export interface GrowthItem {
  file: string;
  field: keyof FileCounts;
  baseline: number;
  current: number;
}

export interface CompareResult {
  growth: GrowthItem[];
  shrunk: { file: string; field: keyof FileCounts; baseline: number; current: number }[];
}

// ── Path filtering ────────────────────────────────────────────────────────────

const SCAN_ROOTS = ['src', 'tests'] as const;
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '__fixtures__', 'web-ui-assets']);
const INCLUDED_EXT = /\.(test|spec)\.[cm]?[jt]sx?$/;
const TEST_UTILS = /\bsrc\/__test-utils__\b/;

export function isTestFile(rel: string): boolean {
  const posix = rel.replaceAll('\\', '/');
  const segs = posix.split('/');
  if (!SCAN_ROOTS.includes(segs[0] as (typeof SCAN_ROOTS)[number])) return false;
  if (segs.some((s) => EXCLUDED_DIRS.has(s))) return false;
  const base = segs[segs.length - 1] ?? '';
  if (!base.endsWith('.ts') && !base.endsWith('.tsx')) return false;
  return INCLUDED_EXT.test(base) || TEST_UTILS.test(posix);
}

// ── Counting ──────────────────────────────────────────────────────────────────

/**
 * Count bare `vi.waitFor(` calls — ones WITHOUT a `timeout:` property in
 * their options argument.  We use a two-pass approach: collect all call sites,
 * then exclude those that have `timeout:` within the same call expression.
 *
 * We look ahead up to 6 lines from the opening paren for `timeout:`.
 * That covers the vast majority of multi-line option objects in this codebase.
 */
export function countBareWaitFor(text: string): number {
  const lines = text.split('\n');
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.includes('vi.waitFor(')) continue;
    // Check this line and the next 6 for timeout:
    const window = lines.slice(i, i + 7).join('\n');
    // Match vi.waitFor( ... ) — does the window contain timeout: before the
    // closing paren of the call?  Look for `timeout:` after the opening.
    const afterOpen = window.slice(window.indexOf('vi.waitFor(') + 11);
    // Find the first `)` that closes the call — be conservative: if `timeout:`
    // appears anywhere in the 7-line window for this call, skip it.
    if (/\btimeout\s*:/.test(afterOpen)) continue;
    count++;
  }
  return count;
}

/**
 * Count fixed-duration sleeps (N > 0):
 *   new Promise(...setTimeout(r, N)...)  where N is a numeric literal > 0
 *   await sleep(N) / tick(N) / delay(N) where N > 0
 */
export function countFixedSleeps(text: string): number {
  let count = 0;
  // setTimeout(r, N) or setTimeout(resolve, N) with N a positive integer literal
  // inside a Promise constructor — catches the common patterns.
  const setTimeoutRe = /setTimeout\s*\(\s*\w+\s*,\s*([1-9][0-9]*)\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = setTimeoutRe.exec(text)) !== null) {
    // Confirm it's inside a new Promise (look back 200 chars)
    const pre = text.slice(Math.max(0, m.index - 200), m.index);
    if (/new\s+Promise/.test(pre) || /\bPromise\s*\(/.test(pre)) {
      count++;
    }
  }
  // await sleep/tick/delay(N) with N > 0
  const sleepRe = /\bawait\s+(?:sleep|tick|delay)\s*\(\s*([1-9][0-9]*)\s*\)/g;
  while ((m = sleepRe.exec(text)) !== null) {
    count++;
  }
  return count;
}

export function countFile(text: string): FileCounts {
  return {
    bareWaitFor: countBareWaitFor(text),
    fixedSleep: countFixedSleeps(text),
  };
}

// ── Tree scan ─────────────────────────────────────────────────────────────────

function walk(dir: string, repoRoot: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) walk(path.join(dir, entry.name), repoRoot, out);
    } else if (entry.isFile()) {
      const rel = path.relative(repoRoot, path.join(dir, entry.name)).replaceAll('\\', '/');
      if (isTestFile(rel)) out.push(rel);
    }
  }
}

/** Scan the repo tree and return counts per file (only files with count > 0). */
export function scanTree(repoRoot: string): Map<string, FileCounts> {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walk(path.join(repoRoot, root), repoRoot, files);
  const result = new Map<string, FileCounts>();
  for (const rel of files) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    const counts = countFile(text);
    if (counts.bareWaitFor > 0 || counts.fixedSleep > 0) {
      result.set(rel, counts);
    }
  }
  return result;
}

// ── Baseline I/O ──────────────────────────────────────────────────────────────

export function loadBaseline(baselinePath: string): BaselineFile {
  if (!fs.existsSync(baselinePath)) return { entries: {}, fileExisted: false };
  const raw = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as { entries: Baseline };
  return { entries: raw.entries ?? {}, fileExisted: true };
}

export function serializeBaseline(entries: Baseline): string {
  const sorted: Baseline = {};
  for (const key of Object.keys(entries).sort()) {
    sorted[key] = entries[key]!;
  }
  return JSON.stringify({ entries: sorted }, null, 2) + '\n';
}

// ── Comparison ────────────────────────────────────────────────────────────────

export function compareToBaseline(
  scan: Map<string, FileCounts>,
  baseline: BaselineFile,
): CompareResult {
  const growth: GrowthItem[] = [];
  const shrunk: CompareResult['shrunk'] = [];

  const fields: (keyof FileCounts)[] = ['bareWaitFor', 'fixedSleep'];

  // Check all scanned files against baseline
  for (const [file, counts] of scan) {
    const base = baseline.entries[file];
    for (const field of fields) {
      const current = counts[field];
      const baseVal = base?.[field] ?? 0;
      if (current > baseVal) {
        growth.push({ file, field, baseline: baseVal, current });
      } else if (current < baseVal) {
        shrunk.push({ file, field, baseline: baseVal, current });
      }
    }
  }

  // Also check files in baseline that now have 0 (not in scan) — that's fine,
  // counts going to 0 is always allowed.

  return { growth, shrunk };
}

export function buildBaseline(scan: Map<string, FileCounts>): Baseline {
  const entries: Baseline = {};
  for (const [file, counts] of scan) {
    if (counts.bareWaitFor > 0 || counts.fixedSleep > 0) {
      entries[file] = { bareWaitFor: counts.bareWaitFor, fixedSleep: counts.fixedSleep };
    }
  }
  return entries;
}
