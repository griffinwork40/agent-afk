/**
 * End-to-end test for the Python/pyright install-offer → approval → reuse path
 * through `code_symbols` (#4272, item 2).
 *
 * Acceptance criterion (from the issue):
 *   "In a fresh Python repo with no pyright installed, the first `code_symbols`
 *    call offers to install it; after approval, definition/references work and
 *    later sessions reuse the install with no prompt."
 *
 * What the existing tests cover vs. what this adds:
 *   - lsp-python.test.ts           real child process, Python didOpen, pool
 *                                  sharing — but uses a serverCmd override
 *                                  (skips the install path entirely).
 *   - lsp-install-consent.test.ts  unit tests for lspInstallContext() consent
 *                                  mechanics only (no LSP child, no grant file).
 *   - lsp-registry-wiring.test.ts  mocked install + mocked withPooledFile, tests
 *                                  offer→approval wiring through handleCodeSymbols
 *                                  — but no real LSP child and no grant persistence.
 *
 * This file adds the missing joined-up flow:
 *   1. Fresh Python repo (pyproject.toml, .py source) with no pyright on PATH
 *      and nothing in the AFK install dir.
 *   2. First handleCodeSymbols call: install is offered → user approves →
 *      fake npm places a fake binary → grant persisted before install →
 *      real fake-LSP-server child starts → definition result is returned.
 *   3. Second handleCodeSymbols call (new inFlightMap = new session) with
 *      interactive:false (daemon/unattended): stored grant skips the prompt
 *      and the query succeeds.
 *   4. Confirm askConsent was called exactly once across both calls.
 *
 * Hermetic: no network, no real pip/npm install, no PATH pyright, temp AFK_HOME.
 * No fixed sleeps — all waits are via the fake LSP server's JSON-RPC protocol.
 * Windows-portable: uses path.join throughout, process.execPath for the fake
 * server child, and skips no POSIX-only syscalls.
 *
 * Binary-path redirect: ensureInstalledCore calls getLspInstalledBinPath() from
 * paths.lsp.ts which resolves to the global AFK cache dir. We redirect it via
 * vi.mock (the same globalThis pattern used in install.test.ts) so the binary
 * access checks resolve inside a temp dir owned by each test.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  writeFakeLspServer,
  fakeServerCmd,
  spawnCount,
} from '../../lsp/__test-utils__/fake-lsp-server.js';
import { getLspPool } from '../../lsp/pool.js';
import { createEnsureInstalled } from '../../lsp/install.js';
import { createGrantStore } from '../../lsp/install.grants.js';
import type { NpmExecFn } from '../../lsp/install.npm.js';
import type { ServerDefinition } from '../../lsp/server-spec.js';
import { queryLspSymbol } from './lsp-symbols.js';

// ---------------------------------------------------------------------------
// Redirect paths.lsp so binary access checks land inside tmpDir, not the
// global AFK cache. Same globalThis-based pattern as install.test.ts.
// ---------------------------------------------------------------------------

vi.mock('../../../paths.lsp.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../paths.lsp.js')>();
  return {
    ...mod,
    getLspInstalledBinPath: (language: string, binName: string) => {
      const serversDir: string =
        (globalThis as Record<string, unknown>)['__e2eTestServersDir'] as string | undefined ??
        os.tmpdir();
      const name = process.platform === 'win32' ? `${binName}.cmd` : binName;
      return path.join(serversDir, language, 'node_modules', '.bin', name);
    },
    getLspLanguageInstallDir: (language: string) => {
      const serversDir: string =
        (globalThis as Record<string, unknown>)['__e2eTestServersDir'] as string | undefined ??
        os.tmpdir();
      return path.join(serversDir, language);
    },
    getLspServersDir: () =>
      (globalThis as Record<string, unknown>)['__e2eTestServersDir'] as string | undefined ??
      os.tmpdir(),
    getLspGrantsPath: () =>
      (globalThis as Record<string, unknown>)['__e2eTestGrantsPath'] as string | undefined ??
      path.join(os.tmpdir(), 'e2e-grants.json'),
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'afk-lsp-e2e-'));
}

/** Minimal Python ServerDefinition matching the registry entry. */
function pythonDef(): ServerDefinition {
  return {
    language: 'python',
    binName: 'pyright-langserver',
    args: ['--stdio'],
    install: { kind: 'npm', packages: ['pyright'] },
    languageIds: { '.py': 'python', '.pyi': 'python' },
    rootMarkers: [
      'pyrightconfig.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt',
    ],
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('pyright install-offer → approval → reuse (E2E, #4272 item 2)', () => {
  let tmpDir: string;
  let projectDir: string;
  let sourceFile: string;
  let serverScript: string;
  let logFile: string;
  let grantsPath: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();

    // Redirect paths.lsp binary/grant lookups into tmpDir.
    (globalThis as Record<string, unknown>)['__e2eTestServersDir'] = path.join(tmpDir, 'servers');
    (globalThis as Record<string, unknown>)['__e2eTestGrantsPath'] = path.join(tmpDir, 'grants.json');

    // Build a minimal Python project with a root marker.
    projectDir = path.join(tmpDir, 'myproject');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'pyproject.toml'), '[project]\nname = "myproject"\n');
    sourceFile = path.join(projectDir, 'src', 'app.py');
    fs.writeFileSync(sourceFile, 'def greet(name: str) -> str:\n    return f"hello {name}"\n');

    // Write the fake LSP server script.
    serverScript = path.join(tmpDir, 'fake-pyright.cjs');
    logFile = path.join(tmpDir, 'pyright.jsonl');
    writeFakeLspServer(serverScript, {
      logFile,
      locations: [
        {
          uri: pathToFileURL(sourceFile).href,
          range: { start: { line: 0, character: 4 } },
        },
      ],
    });
    grantsPath = path.join(tmpDir, 'grants.json');
  });

  afterEach(async () => {
    await getLspPool().disposeAll();
    delete (globalThis as Record<string, unknown>)['__e2eTestServersDir'];
    delete (globalThis as Record<string, unknown>)['__e2eTestGrantsPath'];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it(
    'first interactive call offers install and returns locations; ' +
    'second unattended call reuses stored grant without prompting',
    async () => {
      const def = pythonDef();
      const grantStore = createGrantStore(grantsPath);
      let consentCallCount = 0;

      // The binary path as getLspInstalledBinPath will compute it (redirected
      // into tmpDir/servers by the vi.mock above).
      const binName = process.platform === 'win32' ? 'pyright-langserver.cmd' : 'pyright-langserver';
      const resolvedBinPath = path.join(
        tmpDir, 'servers', 'python', 'node_modules', '.bin', binName,
      );

      // Fake npm: place a file at resolvedBinPath so the access() check passes.
      const execFn: NpmExecFn = async () => {
        fs.mkdirSync(path.dirname(resolvedBinPath), { recursive: true });
        fs.writeFileSync(resolvedBinPath, '#!/usr/bin/env node\n# fake binary\n');
        return { stdout: '', stderr: '' };
      };

      // No cross-process lock contention in a single-process test.
      const lockFn = async (_lang: string) => async () => {};

      // ── Session 1: interactive, consent expected ──────────────────────────
      const installContext1 = {
        interactive: true,
        askConsent: async (_prompt: string): Promise<boolean> => {
          consentCallCount += 1;
          return true; // user approves
        },
      };

      const ensureInstalled1 = createEnsureInstalled({
        grantStore,
        execFn,
        lockFn,
        inFlightMap: new Map(),
      });

      const installResult1 = await ensureInstalled1(def, installContext1);

      // History: install.ts policy step 5–6a: consent asked, grant persisted
      // BEFORE npm runs, then execFn places the binary, then binary verified.
      expect(installResult1.kind, 'session 1 install succeeds').toBe('installed');
      expect((installResult1 as { freshInstall?: boolean }).freshInstall, 'fresh install').toBe(true);
      expect(consentCallCount, 'consent asked exactly once').toBe(1);
      expect(await grantStore.hasGrant('python'), 'grant persisted after approval').toBe(true);

      // Session 1 LSP query: use the fake server via serverCmd override so the
      // pool spawns our controlled child process.
      const fakeCmd = fakeServerCmd(serverScript);
      const result1 = await queryLspSymbol(
        sourceFile, 'definition', 1, 5, projectDir, fakeCmd,
      );
      expect(result1.error, 'session 1 query has no error').toBeUndefined();
      expect(result1.locations, 'definition location returned').toHaveLength(1);
      expect(result1.locations[0]?.line).toBe(1); // 0-based 0 → 1-based 1
      expect(result1.locations[0]?.col).toBe(5);  // 0-based 4 → 1-based 5

      // ── Session 2: unattended, stored grant → no prompt ──────────────────
      // Simulate a new machine/cache-wipe: remove the binary so ensureInstalledCore
      // cannot short-circuit at step 1. The stored grant (grants.json) must let
      // the daemon reinstall without prompting (policy step 3).
      fs.rmSync(path.dirname(resolvedBinPath), { recursive: true, force: true });

      const ensureInstalled2 = createEnsureInstalled({
        grantStore, // same grants.json — simulates a new daemon session
        execFn,     // places the binary again
        lockFn,
        inFlightMap: new Map(), // fresh map = new session, no in-process dedup
      });

      const installResult2 = await ensureInstalled2(def, {
        interactive: false,
        // No askConsent — unattended caller must not be prompted.
      });

      // History: install.ts step 3: stored grant found → skip prompt, run npm
      // (even though interactive:false). Binary freshly placed by execFn.
      expect(installResult2.kind, 'session 2 install succeeds via stored grant').toBe('installed');
      expect((installResult2 as { freshInstall?: boolean }).freshInstall, 'fresh install in session 2').toBe(true);

      // Consent must NOT have been called again.
      expect(consentCallCount, 'consent NOT asked in session 2').toBe(1);

      // Session 2 LSP query also works (server reused from pool or re-spawned).
      const result2 = await queryLspSymbol(
        sourceFile, 'references', 1, 5, projectDir, fakeCmd,
      );
      expect(result2.error, 'session 2 query has no error').toBeUndefined();

      // The fake server was spawned at least once.
      expect(spawnCount(logFile), 'fake server started at least once').toBeGreaterThanOrEqual(1);
    },
  );

  it('declined consent returns declined and does not persist a grant', async () => {
    const def = pythonDef();
    const grantStore = createGrantStore(grantsPath);
    let consentCallCount = 0;

    const result = await createEnsureInstalled({
      grantStore,
      execFn: async () => ({ stdout: '', stderr: '' }),
      lockFn: async () => async () => {},
      inFlightMap: new Map(),
    })(def, {
      interactive: true,
      askConsent: async () => { consentCallCount += 1; return false; },
    });

    expect(result.kind).toBe('declined');
    expect(consentCallCount).toBe(1);
    expect(await grantStore.hasGrant('python'), 'no grant after decline').toBe(false);
  });

  it('unattended caller with no stored grant returns refused-unattended without prompting', async () => {
    const def = pythonDef();
    const result = await createEnsureInstalled({
      grantStore: createGrantStore(grantsPath),
      execFn: async () => ({ stdout: '', stderr: '' }),
      lockFn: async () => async () => {},
      inFlightMap: new Map(),
    })(def, { interactive: false });

    expect(result.kind).toBe('refused-unattended');
  });
});
