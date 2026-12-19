import { chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { contacts } from '../../../../tests/cli-import/corpus.js';
import { createFixture } from '../../../../tests/cli-import/fixture.js';
import { discoverCli } from './discovery/index.js';
import { approveCliImport, importDefinition, loadCliImports, withCliImportDispatch } from './trust/index.js';

it('grants only reviewed commands after discovery and denies dispatch when the binary changes', async () => {
  const cli = createFixture(contacts);
  try {
    const root = dirname(cli.script);
    vi.stubEnv('AFK_HOME', join(root, 'home'));
    vi.stubEnv('AFK_STATE_DIR', join(root, 'state'));
    chmodSync(cli.script, 0o700); // Trust checks executable permission even for interpreted fixtures.
    const namespace = 'contacts';
    const report = await discoverCli({
      namespace, selectedPath: cli.script, interpreter: process.execPath,
      consent: { approveProbePlan: () => true },
    });
    expect(report.status).toBe('proposed');
    expect(report.dryRun).toBe(true);
    expect(cli.calls()).toEqual([['--version'], ['--help'], ['search', '--help'], ['lookup', '--help']]);
    expect(loadCliImports()).toEqual({ active: [], disabled: [], diagnostics: [] });
    const { manifest, identity } = report;
    if (!manifest || !identity) throw new Error('Missing discovery proposal or identity');
    expect(manifest.entries.map(entry => entry.name)).toEqual(['search', 'lookup']);

    const { revision, definitionDigest } = importDefinition(manifest, null);
    const review = { namespace, revision, definitionDigest, scope: 'user' as const };
    const launch = vi.fn();
    expect(() => withCliImportDispatch({ ...review, command: 'search' }, launch)).toThrow(/disabled/);
    expect(launch).not.toHaveBeenCalled();
    approveCliImport({ ...review, identity, commands: ['search'] });

    const { active } = loadCliImports();
    expect(active).toHaveLength(1);
    const { grant } = active[0]!;
    expect(grant.commands).toEqual(['search']);
    const dispatch = (command: string) => withCliImportDispatch({ ...grant, command }, launch);
    dispatch('search');
    expect(launch).toHaveBeenCalledWith({ canonicalPath: identity.canonicalPath, entry: manifest.entries[0] });
    expect(() => dispatch('lookup')).toThrow(/dispatch denied/);
    expect(launch).toHaveBeenCalledTimes(1);

    cli.changeBinary();
    expect(() => dispatch('search')).toThrow(/executable-drift/);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(loadCliImports().active).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    cli.dispose();
  }
});
