/**
 * The CLI-adapter surface feeds both provider families and the top-level
 * allowlist from the same registry; Gmail stays opt-in via AFK_GOG_BIN.
 *
 * @module agent/tools/cli-adapter-surface.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cliAdapterSchemas, cliAdapterToolNames, isGmailEnabled } from './cli-adapter-surface.js';
import { buildCliToolSchemas } from './cli-adapter/schema-builder.js';
import { GMAIL_MANIFEST } from './cli-adapter/manifests/gmail.js';
import { topLevelSurfaceAllowedTools } from './top-level-allowlist.js';
import { buildProviderSchemas as anthropicSchemas } from '../providers/anthropic-direct/provider-schemas.js';
import { buildProviderSchemas as openaiSchemas } from '../providers/openai-compatible/provider-schemas.js';
import type { AnthropicDirectProviderOptions } from '../providers/anthropic-direct/provider-options.js';
import type { OpenAICompatibleProviderOptions } from '../providers/openai-compatible/index.options.js';

const GMAIL_TOOLS = ['gmail_search', 'gmail_read', 'gmail_send', 'gmail_reply', 'gmail_forward'];

const providerFamilies = [
  ['anthropic-direct', () => anthropicSchemas({} as AnthropicDirectProviderOptions)],
  ['openai-compatible', () => openaiSchemas({} as OpenAICompatibleProviderOptions)],
] as const;

describe('cli-adapter surface', () => {
  beforeEach(() => {
    vi.stubEnv('AFK_GOG_BIN', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('advertises nothing without AFK_GOG_BIN', () => {
    expect(isGmailEnabled()).toBe(false);
    expect(cliAdapterSchemas()).toEqual([]);
    expect(cliAdapterToolNames()).toEqual([]);
    for (const name of GMAIL_TOOLS) expect(topLevelSurfaceAllowedTools()).not.toContain(name);
  });

  it('advertises the unchanged gmail schemas and names with AFK_GOG_BIN', () => {
    vi.stubEnv('AFK_GOG_BIN', '/fake/bin/gog');
    expect(isGmailEnabled()).toBe(true);
    expect(cliAdapterSchemas()).toEqual(buildCliToolSchemas(GMAIL_MANIFEST));
    expect(cliAdapterToolNames()).toEqual(GMAIL_TOOLS);
    for (const name of GMAIL_TOOLS) expect(topLevelSurfaceAllowedTools()).toContain(name);
  });

  it.each(providerFamilies)('%s provider includes gmail tools only when opted in', (_family, build) => {
    const gmailIn = (): string[] => build().map((s) => s.name).filter((n) => n.startsWith('gmail_'));
    expect(gmailIn()).toEqual([]);
    vi.stubEnv('AFK_GOG_BIN', '/fake/bin/gog');
    expect(gmailIn()).toEqual(GMAIL_TOOLS);
    for (const schema of buildCliToolSchemas(GMAIL_MANIFEST)) {
      expect(build().find((s) => s.name === schema.name)).toEqual(schema);
    }
  });
});
