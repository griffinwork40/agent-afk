#!/usr/bin/env tsx
/**
 * Growth-only ratchet: test files must not add bare `vi.waitFor` calls
 * (no timeout option) or fixed-duration sleeps.
 *
 * Modes:
 *   (default) / --check   fail when any count exceeds its baseline.
 *   --list                print every current finding.
 *   --update-baseline     rewrite `.test-waits-baseline.json` from disk.
 *
 * The ratchet only refuses GROWTH.  Shrinkage passes and prints a hint to
 * update the baseline (run `pnpm audit:test-waits:update`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BASELINE_REL,
  buildBaseline,
  compareToBaseline,
  loadBaseline,
  scanTree,
  serializeBaseline,
  type FileCounts,
} from './lib/test-waits-scan.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const baselinePath = path.join(repoRoot, BASELINE_REL);

function totals(scan: Map<string, FileCounts>): string {
  let bw = 0;
  let fs_ = 0;
  for (const c of scan.values()) {
    bw += c.bareWaitFor;
    fs_ += c.fixedSleep;
  }
  return `bareWaitFor=${bw} fixedSleep=${fs_}`;
}

function update(): void {
  const scan = scanTree(repoRoot);
  const entries = buildBaseline(scan);
  fs.writeFileSync(baselinePath, serializeBaseline(entries), 'utf8');
  console.log(
    `✓ ${BASELINE_REL}: ${Object.keys(entries).length} file(s) baselined (${totals(scan)}).`,
  );
}

function list(): void {
  const scan = scanTree(repoRoot);
  for (const [file, counts] of scan) {
    if (counts.bareWaitFor > 0)
      console.log(`bareWaitFor  ${file}  ${counts.bareWaitFor}`);
    if (counts.fixedSleep > 0)
      console.log(`fixedSleep   ${file}  ${counts.fixedSleep}`);
  }
  console.log(`\n(${totals(scan)})`);
}

function check(): void {
  const baseline = loadBaseline(baselinePath);
  const scan = scanTree(repoRoot);
  const { growth, shrunk } = compareToBaseline(scan, baseline);

  if (shrunk.length > 0) {
    console.log(
      `  hint: ${shrunk.length} count(s) shrank — run \`pnpm audit:test-waits:update\` to lower the baseline.`,
    );
  }

  if (growth.length === 0) {
    const gran = Object.keys(baseline.entries).length;
    console.log(`✓ test-waits: no new bare waits or fixed sleeps (${gran} file(s) grandfathered).`);
    if (!baseline.fileExisted) {
      console.log(`  (no ${BASELINE_REL}; run \`pnpm audit:test-waits:update\` to create it)`);
    }
    return;
  }

  for (const g of growth) {
    console.error(
      `✗ ${g.file}: ${g.field} grew ${g.baseline} → ${g.current}` +
        ` (+${g.current - g.baseline})`,
    );
  }
  console.error(
    `\n✗ test-waits: ${growth.length} file(s) grew. Migrate new bare vi.waitFor calls to` +
      ` waitFor() from src/__test-utils__/wait-for.ts, or replace fixed sleeps with` +
      ` polling. Then run \`pnpm audit:test-waits:update\` to lower the baseline.`,
  );
  process.exit(1);
}

const argv = process.argv.slice(2);
if (argv.includes('--update-baseline')) update();
else if (argv.includes('--list')) list();
else check();
