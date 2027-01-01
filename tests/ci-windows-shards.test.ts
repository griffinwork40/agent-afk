import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveShell } from '../src/utils/resolve-shell.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const workflow = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');

// Like check-audits-drift.test.ts, inspect job blocks without a YAML dependency.
function job(id: string): string {
  // The alternation `^  [a-zA-Z0-9_-]+:` matches the next job header; `$(?![\s\S])` is
  // the end-of-input guard for the last job in the file (multiline $ matches line-end,
  // but lazy [\s\S]*? exhausts to EOF when no next-job header exists — the lookahead
  // firing order makes the guard redundant in practice, but it documents intent).
  const block = workflow.match(new RegExp(`^  ${id}:\\n([\\s\\S]*?)(?=^  [a-zA-Z0-9_-]+:|$(?![\\s\\S]))`, 'm'))?.[1];
  expect(block, `Missing CI job ${id}`).toBeDefined();
  return block!;
}

function bashCommand(): string {
  const shell = resolveShell();
  if (shell.shell === true) return 'bash';
  if (typeof shell.shell === 'string' && /(?:^|[/\\])bash(?:\.exe)?$/i.test(shell.shell)) return shell.shell;
  // Windows runners ship Git Bash even when the default shell is PowerShell.
  let gitExec: string;
  try {
    gitExec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('CI gate tests require Bash (Git Bash on Windows) — git not found');
  }
  for (const relative of ['../../bin/bash.exe', '../../../bin/bash.exe']) {
    const candidate = resolve(gitExec, relative);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('CI gate tests require Bash (Git Bash on Windows)');
}

describe('Windows CI sharding contract', () => {
  it('runs exactly two full-suite Windows shards without weakening failures', () => {
    const shards = job('test-windows-shards');
    expect(shards).toContain('name: Test (windows-2022, shard ${{ matrix.shard }}/2)');
    expect(shards).toContain('runs-on: windows-2022');
    expect(shards).toContain('timeout-minutes: 30');
    expect(shards).toContain('fail-fast: false');
    expect(shards).toMatch(/^        shard: \[1, 2\]$/m);
    expect(shards).toMatch(/^        run: pnpm test --shard=\$\{\{ matrix.shard \}\}\/2$/m);
    expect(shards).toContain('node-version: 22');
    expect(shards).toContain('run: pnpm install --frozen-lockfile');
    expect(shards).toMatch(/^    if: github\.event_name != 'push'$/m);
    expect(shards).not.toMatch(/^\s+(?:continue-on-error|needs):/m);
    const actions = [...shards.matchAll(/uses: (\S+)/g)].map((match) => match[1]);
    const coverageActions = [...job('test').matchAll(/uses: (\S+)/g)].map((match) => match[1]);
    expect(actions).toHaveLength(3);
    expect(actions).toEqual(coverageActions.slice(0, 3));
    for (const action of actions) expect(action).toMatch(/@[a-f0-9]{40}$/);
  });

  it('preserves the stable Windows check and runs its gate even after skipped/failed shards', () => {
    const gate = job('test-windows');
    expect(gate).toContain('name: Test (windows-2022)');
    expect(workflow.match(/^    name: Test \(windows-2022\)$/gm)).toHaveLength(1);
    expect(gate).toContain('needs: test-windows-shards');
    expect(gate).toContain('if: ${{ always() }}');
    expect(gate).toContain('SHARD_RESULT: ${{ needs.test-windows-shards.result }}');
    expect(gate).toContain('shell: bash');
    expect(gate).not.toContain('continue-on-error:');
  });

  it.each(['success', 'failure', 'cancelled', 'skipped', '', 'unexpected'])(
    'executes the actual aggregate script fail-closed for result %j', (result) => {
      // Note: when result is 'cancelled' the gate STEP is skipped entirely via
      // its step-level `if:` condition — both superseded-run cancellations and
      // shard timeouts (which also report 'cancelled') take this path, so the
      // script never executes and the wrapper job passes. This test exercises
      // the script's own exit-code logic for completeness only; the
      // skip-on-cancelled behaviour is covered by the separate test below.
      const script = job('test-windows').match(/        run: \|\n((?:          .*\n|\n)+)/)?.[1];
      expect(script).toBeDefined();
      const execution = spawnSync(bashCommand(), ['-c', `SHARD_RESULT='${result}'\n${script}`], { encoding: 'utf8' });
      expect(execution.error).toBeUndefined();
      expect(execution.status).toBe(result === 'success' ? 0 : 1);
    },
  );

  it('skips the Windows gate step, not the wrapper job, on skipped or cancelled shards (#4962)', () => {
    const gate = job('test-windows');
    // The job keeps always(); a superseded run leaves shards `cancelled`, so only
    // the failing step is skipped, keyed on the shard result rather than on the
    // step-level cancelled(), which reflects this job and not the run.
    expect(gate).toMatch(/^    if: \$\{\{ always\(\) \}\}$/m);
    // Match the gate step by its `if:` condition rather than by step name so
    // that renaming the step in the YAML does not break this test.
    const step = gate.match(/      - name: [^\n]+\n([\s\S]*?)        run: \|/)?.[1];
    expect(step).toBeDefined();
    const conditions = [...step!.matchAll(/^        if: (.*)$/gm)].map((match) => match[1]);
    expect(conditions).toEqual(["${{ !cancelled() && needs.test-windows-shards.result != 'cancelled' && needs.test-windows-shards.result != 'skipped' }}"]);
  });

  it('keeps the ubuntu coverage gate, command, artifact name and floors', () => {
    const coverage = job('test');
    expect(coverage).toContain('name: Test (ubuntu-latest)');
    expect(coverage).toContain('runs-on: ubuntu-latest');
    expect(coverage).not.toMatch(/^\s+matrix:/m);
    expect(coverage).toMatch(/^        run: pnpm test:coverage$/m);
    expect(coverage).toContain('name: coverage-report-ubuntu');
    expect(coverage).toContain('retention-days: 14');
    expect(coverage).toContain('node-version: 22');
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8');
    for (const floor of ['statements: 84', 'branches: 78', 'functions: 84', 'lines: 86']) expect(config).toContain(floor);
    expect(config).toContain("pool: 'forks'");
    expect(config).not.toContain('isolate: false');
  });

  it('runs exactly two macOS assertion shards behind the stable Test (macos-latest) check', () => {
    const shards = job('test-macos-shards');
    expect(shards).toContain('name: Test (macos-latest, shard ${{ matrix.shard }}/2)');
    expect(shards).toContain('runs-on: macos-latest');
    expect(shards).toContain('fail-fast: false');
    expect(shards).toMatch(/^        shard: \[1, 2\]$/m);
    expect(shards).toMatch(/^        run: pnpm test --shard=\$\{\{ matrix.shard \}\}\/2$/m);
    expect(shards).toMatch(/^    if: github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'$/m);
    expect(shards).not.toMatch(/^\s+(?:continue-on-error|needs):/m);
    const gate = job('test-macos');
    expect(gate).toContain('name: Test (macos-latest)');
    expect(workflow.match(/^    name: Test \(macos-latest\)$/gm)).toHaveLength(1);
    expect(gate).toContain('needs: test-macos-shards');
    expect(gate).toMatch(/^    if: \$\{\{ always\(\) \}\}$/m);
    expect(gate).toContain('SHARD_RESULT: ${{ needs.test-macos-shards.result }}');
    expect(gate).not.toContain('continue-on-error:');
  });

  it('declares both nightly and manual triggers for the full matrix', () => {
    const triggers = workflow.match(/^on:\n([\s\S]*?)(?=^\S)/m)?.[1];
    expect(triggers).toBeDefined();
    expect(triggers).toMatch(/^  schedule:\n    - cron: '(?:[1-9]|[1-5]\d) \d+ \* \* \*'$/m);
    expect(triggers).toMatch(/^  workflow_dispatch:$/m);
  });

  it('retains independent compatibility, PTY, smoke, build, docs and dashboard checks', () => {
    for (const version of [24, 26]) {
      const compatibility = job(`test-node${version}`);
      expect(compatibility).toContain(`name: Test (ubuntu-latest, Node ${version})`);
      expect(compatibility).toContain(`node-version: ${version}`);
      expect(compatibility).toMatch(/^        run: pnpm test$/m);
    }
    const checks = {
      'smoke-windows': 'Smoke test (Windows CLI)',
      'test-pty': 'Test (real PTY scrollback)',
      'lint-build': 'Lint & Build',
      docs: 'Docs Site (typecheck + build)',
      'test-dashboard': 'Test (dashboard)',
      'publish-bundle': 'Publish Bundle Smoke',
    };
    for (const [id, name] of Object.entries(checks)) {
      expect(job(id)).toContain(`name: ${name}`);
      expect(job(id)).not.toMatch(/^    (?:needs|continue-on-error):/m);
    }
    expect(job('smoke-windows')).toContain('runs-on: windows-2022');
    expect(job('test-pty')).toContain('run: pnpm test:pty');
  });

  it('requires offline Windows chat without repository secrets even on forks', () => {
    const smoke = job('smoke-windows');
    // secrets[.[] catches both dot-access (secrets.FOO) and bracket syntax (secrets['X'])
    expect(smoke).not.toMatch(/secrets[.[]/m);
    expect(smoke).not.toMatch(/^\s*continue-on-error:/m);
    expect(smoke).not.toMatch(/^    if:/m);
    expect(smoke).toContain('ANTHROPIC_BASE_URL: http://127.0.0.1:41893');
    expect(smoke).toContain('node --import ./tests/fixtures/windows-chat.mjs dist/cli.mjs chat');
    expect(smoke).toContain('ConvertFrom-Json -InputObject $json');
  });

  it('guard regexes catch step-level continue-on-error and bracket secret syntax', () => {
    // Prove each pattern is caught so a weakened smoke-windows job cannot slip through.
    expect('    continue-on-error: true').toMatch(/^\s*continue-on-error:/m);
    expect('        continue-on-error: true').toMatch(/^\s*continue-on-error:/m);
    expect("        if: secrets['MY_TOKEN'] != ''").toMatch(/secrets[.[]/m);
    expect('        if: secrets.MY_TOKEN').toMatch(/secrets[.[]/m);
    // Sanity: plain text without the patterns does not match.
    expect('        run: pnpm test').not.toMatch(/^\s*continue-on-error:/m);
    expect('        run: pnpm test').not.toMatch(/secrets[.[]/m);
  });
});
