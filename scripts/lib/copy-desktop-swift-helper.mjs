#!/usr/bin/env node
/**
 * Shared copy step for the macOS desktop input helper's Swift source, used by
 * BOTH build paths (same reasoning as ./copy-bundled-plugins.mjs).
 *
 * Invariant: `src/desktop/backend.macos.swift-helper.ts` compiles this source on
 * first use and resolves it from `<dir of the running module>/swift/`. The two
 * builds put that module in different directories, so each caller passes its own:
 *   - scripts/build-dist.mjs  (esbuild) → dist/{cli,telegram,index}.mjs → dist/swift/
 *   - scripts/copy-prompts.js (tsc)     → dist/desktop/*.js     → dist/desktop/swift/
 * Neither esbuild nor tsc emits `.swift` files, so without this copy every
 * macOS desktop input tool fails with "Could not read Swift helper source".
 */

import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Basename the runtime resolver looks up. */
export const DESKTOP_SWIFT_HELPER = 'afk-desktop-input.swift';

/**
 * Copy `<srcRoot>/desktop/swift/afk-desktop-input.swift` to `<moduleDir>/swift/`.
 * Copies only that file: the directory also holds tests that must not ship.
 *
 * @param {string} srcRoot    Absolute path to the source root (e.g. <repo>/src).
 * @param {string} moduleDir  Absolute path to the directory the built module runs from.
 * @returns {string} Absolute path of the copied file.
 * @throws When the source is missing, not a regular file, or empty. Unlike the
 *         optional trees in copy-bundled-plugins.mjs, absence is always fatal.
 */
export function copyDesktopSwiftHelper(srcRoot, moduleDir) {
  const src = join(srcRoot, 'desktop', 'swift', DESKTOP_SWIFT_HELPER);
  const stats = statSync(src, { throwIfNoEntry: false });
  if (!stats?.isFile() || stats.size === 0) {
    throw new Error(
      `Desktop Swift helper source is missing or empty: ${src}. ` +
        `The build would ship macOS desktop input tools that cannot run.`,
    );
  }
  const destDir = join(moduleDir, 'swift');
  const dest = join(destDir, DESKTOP_SWIFT_HELPER);
  mkdirSync(destDir, { recursive: true });
  copyFileSync(src, dest);
  return dest;
}
