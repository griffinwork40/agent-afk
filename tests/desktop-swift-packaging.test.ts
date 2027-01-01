import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The published package shipped without the Swift source that the macOS input
// tools compile on first use. These tests run the REAL resolver from the two
// layouts the builds produce. Nothing here compiles Swift or runs the helper.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = join(repoRoot, 'src');
const HELPER = 'afk-desktop-input.swift';
const helperSource = join(srcRoot, 'desktop', 'swift', HELPER);

let copyDesktopSwiftHelper: (srcRoot: string, moduleDir: string) => string;

beforeAll(async () => {
  const url = pathToFileURL(join(repoRoot, 'scripts', 'lib', 'copy-desktop-swift-helper.mjs')).href;
  ({ copyDesktopSwiftHelper } = (await import(url)) as {
    copyDesktopSwiftHelper: typeof copyDesktopSwiftHelper;
  });
});

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'afk-swift-pack-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Bundle the real resolver to `outfile`, so `import.meta.url` is that layout's. */
async function loadResolver(outfile: string): Promise<(candidate: string) => Promise<string>> {
  await build({
    entryPoints: [join(srcRoot, 'desktop', 'backend.macos.swift-helper.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile,
    logLevel: 'silent',
  });
  const mod = (await import(pathToFileURL(outfile).href)) as {
    resolveSwiftSourcePath: (candidate: string) => Promise<string>;
  };
  return mod.resolveSwiftSourcePath;
}

describe('copyDesktopSwiftHelper', () => {
  it('copies the source byte for byte and nothing else from that directory', () => {
    const dest = copyDesktopSwiftHelper(srcRoot, tmp);
    expect(dest).toBe(join(tmp, 'swift', HELPER));
    expect(readFileSync(dest).equals(readFileSync(helperSource))).toBe(true);
    expect(readdirSync(join(tmp, 'swift'))).toEqual([HELPER]);
  });

  it('throws when the source is missing, so the build fails', () => {
    expect(() => copyDesktopSwiftHelper(join(tmp, 'no-src'), join(tmp, 'dist'))).toThrow(
      /missing or empty/,
    );
    expect(existsSync(join(tmp, 'dist'))).toBe(false);
  });

  it('throws when the source is empty', () => {
    const dir = join(tmp, 'src', 'desktop', 'swift');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, HELPER), '');
    expect(() => copyDesktopSwiftHelper(join(tmp, 'src'), join(tmp, 'dist'))).toThrow(
      /missing or empty/,
    );
  });
});

describe.each([
  { layout: 'esbuild publish bundle', moduleDir: 'dist', file: 'cli.mjs' },
  { layout: 'tsc build', moduleDir: join('dist', 'desktop'), file: 'backend.macos.swift-helper.mjs' },
])('runtime resolution from the $layout layout', ({ moduleDir, file }) => {
  it('finds the copied source, and still refuses one outside swift/', async () => {
    const dir = join(tmp, moduleDir);
    const resolveSource = await loadResolver(join(dir, file));
    const expected = join(dir, 'swift', HELPER);

    // Before the copy step this is exactly the published failure.
    await expect(resolveSource(expected)).rejects.toThrow(/Could not read Swift helper source/);

    copyDesktopSwiftHelper(srcRoot, dir);
    const resolved = await resolveSource(expected);
    expect(readFileSync(resolved).equals(readFileSync(helperSource))).toBe(true);

    const outside = join(dir, 'outside.swift');
    writeFileSync(outside, '// not ours');
    await expect(resolveSource(outside)).rejects.toThrow(/Refusing to compile/);
  });
});

describe('build scripts', () => {
  it('copy-prompts.js puts the source where the tsc tree looks for it', () => {
    // Runs the real script against a scratch repo root, which it derives from
    // its own location, so this never touches the checkout's dist/.
    mkdirSync(join(tmp, 'scripts'));
    cpSync(join(repoRoot, 'scripts', 'copy-prompts.js'), join(tmp, 'scripts', 'copy-prompts.js'));
    cpSync(join(repoRoot, 'scripts', 'lib'), join(tmp, 'scripts', 'lib'), { recursive: true });
    writeFileSync(join(tmp, 'package.json'), '{"type":"module"}');
    copyDesktopSwiftHelper(srcRoot, join(tmp, 'src', 'desktop'));

    execFileSync(process.execPath, [join(tmp, 'scripts', 'copy-prompts.js')]);

    const shipped = join(tmp, 'dist', 'desktop', 'swift', HELPER);
    expect(readFileSync(shipped).equals(readFileSync(helperSource))).toBe(true);
  });

  it('build-dist.mjs copies the source to dist/, where the flat bundles run', () => {
    // Cheap early signal only: CI's Publish Bundle Smoke job checks the tarball.
    const script = readFileSync(join(repoRoot, 'scripts', 'build-dist.mjs'), 'utf8');
    expect(script).toMatch(/^\s*copyDesktopSwiftHelper\(join\(repoRoot, 'src'\), distDir\);/m);
  });
});
