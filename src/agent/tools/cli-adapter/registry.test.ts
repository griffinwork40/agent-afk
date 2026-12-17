import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access } from 'node:fs/promises';
import { execFileAsync } from '../../../utils/exec-file.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';
import { createCliAdapterRegistry } from './registry.js';
import type { CliAdapter, CliDriver } from './types.js';

vi.mock('node:fs/promises', () => ({ access: vi.fn() }));
vi.mock('../../../utils/exec-file.js', () => ({ execFileAsync: vi.fn() }));

// A minimal driver used only to control isEnabled/isVisible routing.
function makeDriver(enabled = true): CliDriver {
  return {
    isEnabled: () => enabled,
    resolveBinary: () => 'fake-cli',
    buildArgs: () => ({ argv: [] }),
    parseOutput: (s) => s,
  };
}

const signal = new AbortController().signal;
const gmail: CliAdapter = { manifest: GMAIL_MANIFEST, driver: makeDriver() };

describe('registry routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'only@example.test');
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'only@example.test');
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    vi.stubEnv('AFK_GOG_BIN', 'test-gog');
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: '[]', stderr: '' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('exposes all tools when driver is enabled', () => {
    const registry = createCliAdapterRegistry([gmail]);
    expect(registry.toolNames()).toEqual(GMAIL_MANIFEST.entries.map(e => e.name));
  });

  it('hides all tools when driver is disabled', () => {
    const registry = createCliAdapterRegistry([{ manifest: GMAIL_MANIFEST, driver: makeDriver(false) }]);
    expect(registry.toolNames()).toEqual([]);
    expect(registry.schemas()).toEqual([]);
    expect([...registry.handlers().keys()]).toEqual([]);
  });

  it('filters tools via isVisible', () => {
    const driver: CliDriver = {
      ...makeDriver(),
      isVisible: (entry) => entry.name === 'gmail_search',
    };
    const registry = createCliAdapterRegistry([{ manifest: GMAIL_MANIFEST, driver }]);
    expect(registry.toolNames()).toEqual(['gmail_search']);
  });

  it('rejects duplicate tool names rather than shadowing another handler', () => {
    expect(() => createCliAdapterRegistry([gmail, gmail])).toThrow(/gmail_search/);
  });

  it('blocks send-risk tools when AFK_GMAIL_NO_SEND is set', async () => {
    const registry = createCliAdapterRegistry([gmail]);
    const send = registry.handlers().get('gmail_send')!;
    expect(await send({ to: 'x@x.com', subject: 's', body: 'b' }, signal))
      .toMatchObject({ isError: true, content: expect.stringContaining('AFK_GMAIL_NO_SEND') });
    expect(execFileAsync).not.toHaveBeenCalled();
  });
});
