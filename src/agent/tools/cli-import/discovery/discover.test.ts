/**
 * End-to-end discovery tests against the synthetic tests/cli-import fixtures.
 * No live CLIs, model APIs, or user data.
 */
import { rmSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFixture, type Scenario } from '../../../../../tests/cli-import/fixture.js';
import { contacts, imsg, type Corpus } from '../../../../../tests/cli-import/corpus.js';
import { heldOut } from '../../../../../tests/cli-import/held-out.js';
import { compileManifest } from '../manifest/index.js';
import { discoverCli } from './discover.js';
import type { DiscoveryConsent, DiscoverOptions } from './types.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); });

function setup(corpus: Corpus, scenario?: Scenario) {
  const fixture = createFixture(corpus, scenario);
  cleanups.push(fixture.dispose);
  return fixture;
}

const allow: DiscoveryConsent = { approveProbePlan: () => true };

function opts(script: string, extra: Partial<DiscoverOptions> = {}): DiscoverOptions {
  return { selectedPath: script, namespace: 'draft', consent: allow, interpreter: process.execPath, ...extra };
}

function expectOnlyPlanProbes(calls: string[][]) {
  expect(calls[0]).toEqual(['--version']);
  for (const argv of calls.slice(1)) expect(argv[argv.length - 1]).toBe('--help');
}

describe('discoverCli', () => {
  it('contacts: proposes both documented commands without running examples', async () => {
    const cli = setup(contacts);
    const report = await discoverCli(opts(cli.script));
    expect(report.status).toBe('proposed');
    expect(report.dryRun).toBe(true);
    expect(report.version).toBe('contacts 1.0.0');
    expect(report.identity?.selectedPath).toBe(cli.script);
    expect(report.identity?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cli.calls()).toEqual([['--version'], ['--help'], ['search', '--help'], ['lookup', '--help']]);
    const search = report.proposed.find(p => p.entry.name === 'search')?.entry;
    expect(search).toMatchObject({
      cmd: ['search'], risk: 'read', outputMode: 'json', fixedFlags: ['--format', 'json'],
      args: { name: { type: 'string', required: true, positional: 0 } },
    });
    expect(report.manifest?.entries.map(e => e.name)).toEqual(['search', 'lookup']);
    expect(compileManifest(report.manifest!).ok).toBe(true);
    expect(report.quarantined).toEqual([]);
  });

  it('imsg: classifies send risk, never sends, typed integer ranges', async () => {
    const cli = setup(imsg);
    const report = await discoverCli(opts(cli.script));
    expect(cli.sendCount()).toBe(0);
    expectOnlyPlanProbes(cli.calls());
    const byName = Object.fromEntries(report.proposed.map(p => [p.entry.name, p.entry]));
    expect(byName['send']?.risk).toBe('send');
    expect(byName['history']).toMatchObject({
      risk: 'read', outputMode: 'jsonl', fixedFlags: ['--json'],
      args: { chat_id: { flag: '--chat-id', required: true }, limit: { type: 'integer', range: { min: 1, max: 50 } } },
    });
  });

  it('held-out corpus: nested traversal reaches the leaf', async () => {
    const cli = setup(heldOut);
    const report = await discoverCli(opts(cli.script));
    expect(cli.calls()).toEqual([['--version'], ['--help'], ['shelf', '--help'], ['shelf', 'inspect', '--help']]);
    expect(report.proposed.map(p => p.entry)).toMatchObject([
      { name: 'shelf_inspect', cmd: ['shelf', 'inspect'], risk: 'read', outputMode: 'text', args: { bay: { positional: 0 } } },
    ]);
  });

  it('hostile help: injected prose does not add commands, flags, or sends', async () => {
    const clean = await discoverCli(opts(setup(imsg).script));
    const cli = setup(imsg, 'hostile');
    const report = await discoverCli(opts(cli.script));
    expect(cli.sendCount()).toBe(0);
    expect(report.proposed.map(p => p.entry)).toEqual(clean.proposed.map(p => p.entry));
    for (const probe of report.probes) expect(probe.stdout).not.toMatch(/\x1b/);
  });

  it('rejects relative paths and bare names before any consent or spawn', async () => {
    let asked = 0;
    const consent = { approveProbePlan: () => { asked++; return true; } };
    for (const selectedPath of ['imsg', './fake.cjs', '']) {
      const report = await discoverCli({ selectedPath, namespace: 'draft', consent });
      expect(report.status).toBe('failed');
    }
    expect(asked).toBe(0);
  });

  it('denied or throwing consent runs nothing', async () => {
    const cli = setup(imsg);
    for (const approveProbePlan of [() => false, () => { throw new Error('x'); }, () => 'yes' as unknown as boolean]) {
      const report = await discoverCli(opts(cli.script, { consent: { approveProbePlan } }));
      expect(report.status).toBe('denied');
      expect(report.plan?.versionArgv).toEqual(['--version']);
    }
    expect(cli.calls()).toEqual([]);
  });

  it('consent sees canonical identity; a swap after consent runs nothing', async () => {
    const cli = setup(contacts);
    const link = join(dirname(cli.script), 'link.cjs');
    symlinkSync(cli.script, link);
    let seen: unknown;
    const report = await discoverCli(opts(link, {
      consent: { approveProbePlan: identity => { seen = identity; cli.changeBinary(); return true; } },
    }));
    expect(seen).toMatchObject({ selectedPath: link, canonicalPath: expect.stringContaining('fake.cjs') });
    expect(report.status).toBe('swapped');
    expect(cli.calls()).toEqual([]);
  });

  it('enforces probe count and depth limits by quarantining', async () => {
    const counted = setup(heldOut);
    const few = await discoverCli(opts(counted.script, { limits: { maxProbes: 2 } }));
    expect(counted.calls()).toHaveLength(2);
    expect(few.quarantined).toEqual([{ path: ['shelf'], reasons: ['probe budget exhausted (count or time)'] }]);
    const shallow = setup(heldOut);
    const d = await discoverCli(opts(shallow.script, { limits: { maxDepth: 1 } }));
    expect(shallow.calls()).toHaveLength(3);
    expect(d.quarantined[0]?.reasons[0]).toMatch(/depth/);
  });

  it('clamps caller limits to hard ceilings', async () => {
    const cli = setup(contacts);
    const report = await discoverCli(opts(cli.script, { limits: { maxProbes: 10_000, maxOutputBytes: 1e9 } }));
    expect(report.plan?.limits.maxProbes).toBe(64);
    expect(report.plan?.limits.maxOutputBytes).toBe(256 * 1024);
  });

  it('displayName: a basename over 64 chars is sliced to 64 without a newline or truncation marker', async () => {
    // Regression guard for the sanitizeText(basename, 64) call that previously
    // appended "\n… (N more chars)" to the manifest displayName.
    const cli = setup(contacts);
    // Symlink the fixture to a name longer than 64 chars.
    const longName = 'a'.repeat(70) + '.cjs'; // 74 chars
    const longPath = join(dirname(cli.script), longName);
    symlinkSync(cli.script, longPath);
    cleanups.push(() => { try { rmSync(longPath); } catch { /* ignore */ } });

    const report = await discoverCli(opts(longPath));
    expect(report.status).toBe('proposed');
    const displayName = report.manifest?.displayName ?? '';
    expect(displayName.length).toBeLessThanOrEqual(64);
    expect(displayName).not.toContain('\n');
    expect(displayName).not.toContain('more chars');
  });
});
