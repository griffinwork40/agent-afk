#!/usr/bin/env node
/**
 * Production build: bundles agent-afk into minified .mjs files with
 * all .md prompt files inlined as string literals.
 *
 * Strategy:
 * 1. Copy src/ to a temp directory, transforming .md-reading code into
 *    inlined string literals
 * 2. Point esbuild at the transformed copy
 * 3. Clean up the temp directory
 *
 * Usage: node scripts/build-dist.mjs
 */

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, mkdirSync, statSync, chmodSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareSources } from './esbuild-plugin-inline-prompts.mjs';
import { assertNoRemainingPromptReads } from './assert-inlined-prompts.mjs';
import { copyBundledPlugins, copyWebUiAssets } from './lib/copy-bundled-plugins.mjs';
import { copyDesktopSwiftHelper } from './lib/copy-desktop-swift-helper.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');
const distDir = join(repoRoot, 'dist');

// Invariant: the published artifact must not ship test scaffolding or stray
// internal references. This final pass drops *.test.ts / *.spec.ts files
// (test scaffolding that should never have shipped in the published package).
// The name-replacement pass is kept as a safety net for any remaining private
// identifiers that survive source scrubbing; on a clean public build it is a no-op.
const PRIVATE_NAME_REPLACEMENTS = [];
function scrubPublishedArtifact(dir) {
  let scrubbed = 0;
  let removed = 0;
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) {
        walk(p);
        continue;
      }
      if (!ent.isFile()) continue;
      if (/\.(test|spec)\.[mc]?[jt]s$/.test(ent.name)) {
        rmSync(p);
        removed++;
        continue;
      }
      if (!/\.(mjs|js|ts|md|json)$/.test(ent.name)) continue;
      const before = readFileSync(p, 'utf-8');
      let after = before;
      for (const [re, sub] of PRIVATE_NAME_REPLACEMENTS) after = after.replace(re, sub);
      if (after !== before) {
        writeFileSync(p, after);
        scrubbed++;
      }
    }
  };
  walk(dir);
  return { scrubbed, removed };
}

const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'));
// Externalize both `dependencies` AND `optionalDependencies`. The optional
// path matters for `playwright` (the browser-control backend): we never want
// to bundle 300MB of chromium drivers into dist/. esbuild leaves `import …
// from 'playwright'` as-is in the output; if the user skipped the optional
// install, the lazy import boundary in `registry.ts` short-circuits before
// the playwright module is touched.
const externalDeps = [
  ...Object.keys(pkg.dependencies || {}),
  ...Object.keys(pkg.optionalDependencies || {}),
];

console.log('Building agent-afk for distribution...');
console.log(`  External deps: ${externalDeps.length}`);

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// Step 1: pre-transform sources
const { tmpSrc, tmpBase } = prepareSources();

try {
  // Step 1b: fail CLOSED before bundling if any prompt read survived inlining
  // (#776). Checked on the prepared tree rather than dist/ — see the module
  // docblock for why the bundle is the wrong layer to grep.
  const scannedForPromptReads = assertNoRemainingPromptReads(tmpSrc);
  console.log(`  [assert-inlined-prompts] ${scannedForPromptReads} files verified: no runtime .md reads`);

  // Step 2: bundle from transformed sources
  await build({
    entryPoints: {
      cli: join(tmpSrc, 'cli', 'index.ts'),
      telegram: join(tmpSrc, 'telegram.ts'),
      index: join(tmpSrc, 'index.ts'),
    },
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    // Invariant: keep identifiers unminified so npm consumers get readable
    // stack traces when filing issues.  Syntax and whitespace minification
    // remain on -- they shrink output without harming debuggability.
    minifySyntax: true,
    minifyWhitespace: true,
    minifyIdentifiers: false,
    sourcemap: false,
    external: externalDeps,
    outdir: distDir,
    outExtension: { '.js': '.mjs' },
    tsconfig: join(repoRoot, 'tsconfig.json'),
    logLevel: 'warning',
    define: {
      __AFK_VERSION__: JSON.stringify(pkg.version),
    },
  });

  // Invariant: package.json advertises dist/index.d.ts as the public types
  // entry. esbuild emits JavaScript only, so the clean publish path must run a
  // declaration-only TypeScript pass before the artifact is considered valid.
  execFileSync('pnpm', ['exec', 'tsc', '-p', 'tsconfig.declarations.json'], {
    cwd: repoRoot,
    stdio: 'inherit',
    // On Windows, pnpm is a .cmd shim, not a native binary. execFileSync
    // without shell:true skips PATH resolution for .cmd files and throws
    // ENOENT. This is the same pattern build-web-ui.mjs uses for vite.
    shell: process.platform === 'win32',
  });
  const typesEntry = join(distDir, 'index.d.ts');
  if (!existsSync(typesEntry)) {
    throw new Error('build:dist did not produce dist/index.d.ts');
  }

  // Post-process: ensure exactly one shebang at the top of executable entry points
  for (const name of ['cli.mjs', 'telegram.mjs']) {
    const filePath = join(distDir, name);
    let content = readFileSync(filePath, 'utf-8');
    // Strip any existing shebangs (esbuild may preserve them from source)
    content = content.replace(/^#![^\n]*\n/gm, '');
    writeFileSync(filePath, '#!/usr/bin/env node\n' + content);
    chmodSync(filePath, 0o755);
  }

  // postinstall is NOT copied into dist/: package.json#scripts.postinstall runs
  // scripts/postinstall.mjs directly, and package.json#files ships it (#2523).

  // Copy the bundled-plugins tree (awa-bundled orchestration skills) into dist/.
  // esbuild only emits the four JS entry points; these data files are read from
  // disk at runtime (src/paths.ts getBundledPluginsDir → <dist>/bundled-plugins/),
  // so without this copy the published npm tarball ships none of the bundled
  // skills. Shared with scripts/copy-prompts.js via the same helper.
  const bundled = copyBundledPlugins(join(repoRoot, 'src'), distDir);
  if (!bundled.copied || bundled.fileCount === 0) {
    throw new Error(
      `build:dist did not copy any bundled-plugins files from ${bundled.src}. ` +
        `The published tarball would omit all bundled skills.`,
    );
  }

  // The `afk web` browser bundle. Built here (not assumed pre-built) so a clean
  // publish from a fresh checkout cannot ship a tarball whose `afk web` serves
  // a 503. Fails closed for the same reason as bundled-plugins above.
  execFileSync('node', [join(repoRoot, 'scripts/build-web-ui.mjs')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  const webUi = copyWebUiAssets(join(repoRoot, 'src'), distDir);
  if (!webUi.copied || webUi.fileCount === 0) {
    throw new Error(
      `build:dist did not copy any web-ui assets from ${webUi.src}. ` +
        `The published tarball would ship an \`afk web\` that cannot serve its UI.`,
    );
  }

  // The macOS desktop input helper is compiled from source on first use. The
  // bundles run from dist/ itself, so the source must sit at dist/swift/, not
  // dist/desktop/swift/. Throws (failing this build) when the source is missing.
  copyDesktopSwiftHelper(join(repoRoot, 'src'), distDir);

  // Final pass: drop test scaffolding (+ scrub any private names) from the
  // published artifact (see scrubPublishedArtifact).
  const scrub = scrubPublishedArtifact(distDir);
  console.log(`  [scrub] ${scrub.scrubbed} files scrubbed, ${scrub.removed} test files dropped`);

  console.log('\nBuild complete:');
  for (const name of ['cli.mjs', 'telegram.mjs', 'index.mjs']) {
    const size = statSync(join(distDir, name)).size;
    const kb = (size / 1024).toFixed(1);
    console.log(`  dist/${name}: ${kb} KB`);
  }
  console.log(`  dist/bundled-plugins/: ${bundled.fileCount} files (copied)`);
  console.log(`  dist/web-ui-assets/: ${webUi.fileCount} files (copied)`);
  console.log('  dist/swift/: desktop input helper source (copied)');
} catch (error) {
  console.error('Build failed:', error.message);
  process.exit(1);
} finally {
  // Step 3: clean up temp directory
  rmSync(tmpBase, { recursive: true, force: true });
}
