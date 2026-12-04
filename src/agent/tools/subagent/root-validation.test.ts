/**
 * Direct unit tests for the path-root breadth guards.
 *
 * `isTooBroadRoot` is covered transitively through `input-parse.test.ts` (every
 * rejection message it produces is asserted there); this file covers the #852
 * ancestor guard at the function boundary, plus the coupling property that ties
 * it to the headless bash-restriction floor.
 */

import { describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { isTooBroadRoot, ungatedSensitiveRoot } from './root-validation.js';
import { createBashRestrictionHook, headlessRestrictedSubstrings } from '../hooks/bash-restriction-hook.js';
import type { PreToolUseContext } from '../../hooks.js';

const HOME = os.homedir();

/** The headless bash floor — what the guard must refuse. */
function allCandidates(): string[] {
  return headlessRestrictedSubstrings();
}

describe('ungatedSensitiveRoot (#852)', () => {
  describe('rejects roots that would erase a credential floor', () => {
    it('flags the credential root itself', () => {
      // The issue's vector. Note this root is NOT caught by either pre-existing
      // guard: isTooBroadRoot anchors on / + home + the AFK dirs, and the read
      // denylist covers only the per-browser subtrees beneath it.
      const appSupport = path.join(HOME, 'Library', 'Application Support');
      expect(isTooBroadRoot(appSupport)).toBe(false);
      expect(ungatedSensitiveRoot(appSupport)).toBe(appSupport);
    });

    it('flags a parent of a credential root', () => {
      expect(ungatedSensitiveRoot(path.join(HOME, 'Library'))).toBeDefined();
      expect(ungatedSensitiveRoot(path.join(HOME, '.config'))).toBeDefined();
      expect(ungatedSensitiveRoot(path.join(HOME, '.afk'))).toBeDefined();
      expect(ungatedSensitiveRoot('/etc')).toBeDefined();
    });

    it('returns WHICH credential root the candidate covers, not just a boolean', () => {
      // The parse-layer error embeds this so the model can narrow the grant
      // instead of guessing which of ~25 roots it collided with.
      expect(ungatedSensitiveRoot(path.join(HOME, '.config'))).toBe(
        path.join(HOME, '.config', 'gh'),
      );
    });
  });

  describe('does not over-reject', () => {
    it('allows ordinary out-of-repo dirs', () => {
      for (const p of ['/tmp/scratch', '/abs/data', path.join(HOME, 'Downloads')]) {
        expect(ungatedSensitiveRoot(p)).toBeUndefined();
      }
    });

    it('allows a path INSIDE a sensitive tree', () => {
      // Containment direction: a grant below a credential root does not lift
      // that root, so it is not this guard's concern.
      expect(
        ungatedSensitiveRoot(path.join(HOME, 'Library', 'Application Support', 'App', 'x')),
      ).toBeUndefined();
      expect(ungatedSensitiveRoot(path.join(HOME, '.config', 'someapp'))).toBeUndefined();
    });

    it('allows the deliberately-grantable AFK state + framework dirs', () => {
      // Confined forks legitimately read these (the Gap A / Gap C grants in
      // forkSubagent); neither is an ancestor of ~/.afk/config.
      expect(ungatedSensitiveRoot(path.join(HOME, '.afk', 'state'))).toBeUndefined();
      expect(ungatedSensitiveRoot(path.join(HOME, '.afk', 'agent-framework'))).toBeUndefined();
    });

    it('allows a not-yet-created path without collapsing to its nearest existing ancestor', () => {
      // realpathSafe re-appends the trailing segments for a missing path, so a
      // non-existent grant must not be judged as if it were its existing parent
      // (which would reject nearly everything).
      expect(ungatedSensitiveRoot('/tmp/definitely-not-created-852/a/b')).toBeUndefined();
    });
  });

  // Windows: genuinely POSIX-only — symlinks to /etc require POSIX paths; Windows symlinks require elevation/Developer Mode
  it.skipIf(process.platform === 'win32')('resolves symlinks before judging (a link INTO an ancestor is still rejected)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk852-'));
    const link = path.join(dir, 'link');
    try {
      // Target must EXIST on every platform the suite runs on: realpathSafe
      // falls back to re-appending the trailing segments for an unresolvable
      // path, so a DANGLING link resolves to the link's own path and would
      // silently assert nothing. The home dir exists everywhere and is an
      // ancestor of the home-anchored credential roots (~/.ssh, …); a
      // home-relative target like ~/Library is macOS-only and would make this
      // case vacuous on Linux CI rather than failing loudly.
      fs.symlinkSync(HOME, link, 'dir');
      // Lexically innocuous (/tmp/...), but its realpath is an ancestor of a
      // credential root — the lexical-only check that #664 closed for
      // isTooBroadRoot would have passed it.
      expect(ungatedSensitiveRoot(link)).toBeDefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Invariant: the guard reuses the hook's own headless deriver instead of
  // keeping its own list of roots. If the two ever drift (a root added to the
  // headless bash floor but not to the guard's notion of sensitive), the cases
  // below fail rather than silently reopening #852 for the new root.
  it('lockstep: the guard refuses exactly the roots the headless hook blocks on', () => {
    const hook = createBashRestrictionHook({ disableInterpreterGuard: true });
    const headlessCtx = (command: string): PreToolUseContext => ({
      event: 'PreToolUse', toolName: 'bash', input: { command }, nonInteractive: true,
    });
    const floor = allCandidates();
    expect(floor.length).toBeGreaterThan(0);
    for (const root of floor) {
      expect(ungatedSensitiveRoot(root)).toBeDefined();
      expect(hook(headlessCtx(`ls "${root}"`)).decision).toBe('block');
    }
    // Converse: a root the guard accepts is never at or above a floor root.
    const accepts = (r: string) => floor.every((f) => {
      const rel = path.relative(r, f);
      return rel.startsWith('..') || path.isAbsolute(rel);
    });
    const accepted = [
      '/tmp/scratch',
      '/abs/data',
      path.join(HOME, 'Downloads'),
      path.join(HOME, '.afk', 'state'),
      path.join(HOME, 'Library', 'Application Support', 'App', 'x'),
      path.join(HOME, '.config', 'someapp'),
    ];
    for (const root of accepted) {
      expect(ungatedSensitiveRoot(root)).toBeUndefined();
      expect(accepts(root)).toBe(true);
    }
  });
});
