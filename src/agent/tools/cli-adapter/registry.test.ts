import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileAsync } from '../../../utils/exec-file.js';
import { gogDriver } from './drivers/gog.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';
import { createCliAdapterRegistry } from './registry.js';
import type { CliDriver, CliToolManifest } from './types.js';

vi.mock('node:fs/promises', () => ({ access: vi.fn() }));
vi.mock('../../../utils/exec-file.js', () => ({ execFileAsync: vi.fn() }));

const manifest: CliToolManifest = {
  entries: [{
    name: 'fake_notify', description: 'Test driver only', risk: 'send',
    cmd: ['notify'], forcedFlags: ['--offline'],
    args: { account: { type: 'string', required: true, flag: '--user' } },
  }],
};
const driver: CliDriver = {
  isEnabled: () => true,
  resolveBinary: () => 'fake-cli',
  buildArgs(entry, input) {
    const user = input['account'];
    if (user !== 'local') return { error: 'Only local notifications are allowed.' };
    return { argv: [...entry.cmd, ...entry.forcedFlags, entry.args['account']!.flag!, user] };
  },
  parseOutput: stdout => `notification: ${stdout.trim()}`,
};
const signal = new AbortController().signal;
const fake = { manifest, driver };
const gmail = { manifest: GMAIL_MANIFEST, driver: gogDriver };

describe('registry isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'only@example.test');
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'only@example.test');
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'OK\n', stderr: '' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, 'test-gog'])('isolates binary, policy, flags and parser with AFK_GOG_BIN=%s', async bin => {
    const registry = createCliAdapterRegistry([gmail, fake]);
    vi.stubEnv('AFK_GOG_BIN', bin);
    const names = [...(bin ? GMAIL_MANIFEST.entries.map(e => e.name) : []), 'fake_notify'];
    expect(registry.schemas().map(s => s.name)).toEqual(names);
    expect(registry.toolNames()).toEqual(names);
    expect([...registry.handlers().keys()]).toEqual(names);
    const notify = registry.handlers().get('fake_notify')!;
    const result = await notify({ account: 'local' }, signal);
    expect(result).toMatchObject({ content: 'notification: OK', exitCode: 0, truncated: false });
    expect(execFileAsync).toHaveBeenCalledExactlyOnceWith('fake-cli', ['notify', '--offline', '--user', 'local'],
      expect.objectContaining({ signal, shell: false }));
  });

  it('does not inherit a Gmail default or bypass driver policy', async () => {
    vi.stubEnv('AFK_GOG_BIN', 'test-gog');
    const handlers = createCliAdapterRegistry([gmail, fake]).handlers();
    const notify = handlers.get('fake_notify')!;
    expect(await notify({}, signal)).toMatchObject({ isError: true, content: expect.stringContaining("'account'") });
    expect(await notify({ account: 'only@example.test' }, signal)).toMatchObject({ isError: true, content: 'Only local notifications are allowed.' });
    expect(await handlers.get('gmail_search')!({ account: 'local', query: 'q' }, signal)).toMatchObject({ isError: true });
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it('fails closed if a driver cannot prepare a command', async () => {
    const broken = { ...driver, buildArgs() { throw new Error('sensitive details'); } };
    const registry = createCliAdapterRegistry([{ driver: broken, manifest }]);
    const result = await registry.handlers().get('fake_notify')!({ account: 'local' }, signal);
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain('sensitive');
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it('rejects duplicate tool names rather than shadowing another handler', () => {
    expect(() => createCliAdapterRegistry([fake, fake])).toThrow(/fake_notify/);
  });
});
