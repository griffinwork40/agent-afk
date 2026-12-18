import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProviderSchemas as anthropic } from '../providers/anthropic-direct/provider-schemas.js';
import { buildProviderSchemas as openai } from '../providers/openai-compatible/provider-schemas.js';
import { cliAdapterSchemas, cliAdapterToolNames } from './cli-adapter-surface.js';
import { GMAIL_MANIFEST } from './cli-adapter/manifests/gmail.js';
import { buildCliToolSchemas } from './cli-adapter/schema-builder.js';
import { createBuiltinHandlers } from './handlers/index.js';
import { topLevelSurfaceAllowedTools } from './top-level-allowlist.js';

const gmail = (name: string) => name.startsWith('gmail_');
const schemas = buildCliToolSchemas(GMAIL_MANIFEST);

describe('CLI adapter registration', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [undefined, undefined], ['', '1'], ['test-gog', undefined], ['test-gog', '1'],
  ])('keeps both providers, handlers and allowlists in sync for bin=%s, send=%s', (bin, send) => {
    vi.stubEnv('AFK_GOG_BIN', bin);
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', send);
    vi.stubEnv('AFK_GMAIL_NO_SEND', undefined);
    const expected = bin ? schemas.filter(s => send || s.concurrencySafe) : [];
    const names = expected.map(s => s.name);
    expect(cliAdapterSchemas()).toEqual(expected);
    expect(anthropic({}).filter(s => gmail(s.name))).toEqual(expected);
    expect(openai({}).filter(s => gmail(s.name))).toEqual(expected);
    expect(cliAdapterToolNames()).toEqual(names);
    expect(topLevelSurfaceAllowedTools().filter(gmail)).toEqual(names);
    expect([...createBuiltinHandlers().keys()].filter(gmail)).toEqual(names);
  });
});
