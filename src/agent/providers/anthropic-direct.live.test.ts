/**
 * Live API smoke test for the `anthropic-direct` provider.
 *
 * Skipped unless `RUN_LIVE_API=1` is set. Verifies a real assistant response
 * using `ANTHROPIC_API_KEY` (preferred) or `CLAUDE_CODE_OAUTH_TOKEN` (fallback).
 */

import { describe, it, expect } from 'vitest';
import { env } from '../../config/env.js';
import { AnthropicDirectProvider } from './anthropic-direct/index.js';
import type { ProviderEvent } from '../provider.js';

const SHOULD_RUN = process.env['RUN_LIVE_API'] === '1';

// Capture at module scope, before Vitest's global beforeEach
// (clean-config-env.ts) clears both credentials from the environment.
const API_KEY = env.ANTHROPIC_API_KEY;
const OAUTH_TOKEN = env.CLAUDE_CODE_OAUTH_TOKEN;
const CREDENTIAL = API_KEY || OAUTH_TOKEN;

describe.skipIf(!SHOULD_RUN)('AnthropicDirectProvider — live API', () => {
  it('round-trips a real call using ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN', async () => {
    if (!CREDENTIAL) throw new Error('Set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN');
    const provider = new AnthropicDirectProvider();
    async function* once(): AsyncIterable<{ content: string }> {
      yield { content: 'Reply with exactly the word PONG and nothing else.' };
    }
    const query = provider.query({
      prompt: once(),
      config: {
        apiKey: CREDENTIAL,
        model: 'claude-sonnet-5',
        maxOutputTokens: 20,
      },
    });
    const events: ProviderEvent[] = [];
    for await (const ev of query) {
      events.push(ev);
      if (ev.type === 'turn.completed') break;
    }
    query.close();
    const assistant = events.find((e) => e.type === 'assistant.message');
    expect(assistant).toBeDefined();
    if (assistant?.type === 'assistant.message') {
      expect(assistant.text.length).toBeGreaterThan(0);
    }
  }, 30000);
});
