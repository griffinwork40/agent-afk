/**
 * A session whose history is one long tool-using turn must stay usable once
 * that turn fills the window. Drives both real provider queries over a fake
 * model API, because the bug sat between three parts: the cut point, the
 * recorded usage, and the overflow guard that reads it.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHookRegistry } from '../../hooks.js';
import type { ProviderEvent, ProviderQuery } from '../../provider.js';
import { QueryInputStream } from '../../session/input-iterable.js';
import type { AgentConfig } from '../../types/config-types.js';
import { AnthropicDirectProvider } from '../anthropic-direct/index.js';
import { __setOpenAIClientFactory, OpenAICompatibleQuery } from '../openai-compatible/query.js';
import { COMPACT_IN_TURN_NOTE, COMPACT_SYSTEM_PROMPT, COMPACT_WITHDRAWN_NOTE } from './compaction.js';

type Step = { tool?: string; tokens: number };
interface Api { steps: Step[]; turns: string[]; summaries: string[]; summaryFails: boolean }
type Setup = (api: Api, input: QueryInputStream, config: Partial<AgentConfig>) => ProviderQuery;

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'afk-single-turn-'));
  writeFileSync(join(dir, 'big.txt'), ('x'.repeat(99) + '\n').repeat(120));
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** Record the request, then say what the fake model does with it. */
function answer(api: Api, isSummary: boolean, messages: unknown): Step {
  (isSummary ? api.summaries : api.turns).push(JSON.stringify(messages));
  if (isSummary && api.summaryFails) throw new Error('cannot summarize');
  return isSummary ? { tokens: 10 } : api.steps.shift() ?? { tokens: 10 };
}

const anthropic: Setup = (api, input, config) => {
  const create = async (body: { system?: unknown; messages: unknown }) => {
    const isSummary = body.system === COMPACT_SYSTEM_PROMPT;
    const step = answer(api, isSummary, body.messages);
    const args = JSON.stringify({ file_path: join(dir, 'big.txt') });
    return (async function* () {
      yield { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: step.tokens, output_tokens: 1 } } };
      if (step.tool) {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: step.tool, name: 'read_file', input: {} } };
        yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args } };
      } else {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } };
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: isSummary ? 'SUMMARY' : 'done' } };
      }
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'message_delta', delta: { stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } };
      yield { type: 'message_stop' };
    })();
  };
  const provider = new AnthropicDirectProvider({ clientFactory: (() => ({ messages: { create } })) as never });
  return provider.query({
    prompt: input.createIterable(),
    config: { ...config, model: 'claude-haiku-4-5-20251001', apiKey: 'sk-ant-api03-test' } as AgentConfig,
  });
};

const openai: Setup = (api, input, config) => {
  const create = async (body: { messages: unknown[]; stream?: boolean }) => {
    const isSummary = JSON.stringify(body.messages[0]).includes(JSON.stringify(COMPACT_SYSTEM_PROMPT).slice(1, -1));
    const step = answer(api, isSummary, body.messages);
    const usage = { prompt_tokens: step.tokens, completion_tokens: 1, total_tokens: step.tokens + 1 };
    const text = isSummary ? 'SUMMARY' : 'done';
    async function* stream() {
      yield { choices: [{ delta: step.tool
        ? { tool_calls: [{ index: 0, id: step.tool, type: 'function', function: { name: 'read_file', arguments: '{}' } }] }
        : { content: text } }] };
      yield { choices: [{ delta: {}, finish_reason: step.tool ? 'tool_calls' : 'stop' }], usage };
    }
    return body.stream ? stream() : { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage };
  };
  __setOpenAIClientFactory(() => ({ chat: { completions: { create } } }) as unknown as OpenAI);
  return new OpenAICompatibleQuery({
    auth: { apiKey: 'test', source: 'config' }, model: 'gpt-4o-mini', synthesizedSessionId: 's',
    promptStream: input.createIterable(),
    config: { ...config, model: 'gpt-4o-mini' } as AgentConfig,
    toolDispatcher: { execute: async () => ({ content: 'x'.repeat(12_000) }) } as never,
  });
};

// `full` is past the overflow guard's limit (window less max output) but only
// just, so clearing six 12 KB tool results is enough to get back under it. For
// Haiku it also sits below the 0.7 default shrink threshold.
describe.each([
  ['anthropic-direct', anthropic, 138_000],
  ['openai-compatible', openai, 66_000],
] as const)('%s: one long turn fills the window', (_name, setup, full) => {
  beforeEach(() => {
    for (const name of ['AFK_COMPACT_MODEL', 'AFK_COMPACT_KEEP_LAST_TURNS', 'AFK_COMPACT_SHRINK_FRACTION',
      'AFK_MICROCOMPACT_TOOL_RESULT_BYTES', 'AFK_MICROCOMPACT_KEEP_LAST']) vi.stubEnv(name, undefined);
    vi.stubEnv('AFK_VITALS', '0');
  });
  afterEach(() => { __setOpenAIClientFactory(null); vi.unstubAllEnvs(); });

  async function longTurn(autoCompact: AgentConfig['autoCompact'], summaryFails = false) {
    const steps: Step[] = Array.from({ length: 10 }, (_, i) => ({ tool: `t${i}`, tokens: 20_000 + i * 1_000 }));
    const api: Api = { steps: [...steps, { tokens: full }], turns: [], summaries: [], summaryFails };
    const input = new QueryInputStream(() => undefined);
    const query = setup(api, input, {
      autoCompact, hookRegistry: createHookRegistry(), cwd: dir, permissionMode: 'bypassPermissions',
    } as Partial<AgentConfig>);
    const events = query[Symbol.asyncIterator]();
    const send = async (text: string, onEvent?: (event: ProviderEvent) => Promise<void>): Promise<ProviderEvent> => {
      input.pushUserMessage(text);
      for (;;) {
        const next = await events.next();
        if (next.done) throw new Error('query ended');
        await onEvent?.(next.value);
        if (next.value.type === 'turn.completed' || next.value.type === 'error') return next.value;
      }
    };
    expect((await send('ORIGINAL OBJECTIVE')).type).toBe('turn.completed');
    expect(api.turns).toHaveLength(11);
    return { api, query, send };
  }

  it('summarizes earlier rounds and sends the next message', async () => {
    const { api, send } = await longTurn({ threshold: 0.45 });
    expect((await send('NEXT')).type).toBe('turn.completed');
    expect(api.summaries).toHaveLength(1);
    expect(api.turns).toHaveLength(12);
    expect(api.turns[11]).toMatch(/SUMMARY.*ORIGINAL OBJECTIVE.*NEXT/);
    expect(api.turns[11]!.length).toBeLessThan(api.turns[10]!.length / 2);
  });

  it('recovers through /compact when automatic compaction is off', async () => {
    const { api, query, send } = await longTurn(false);
    const refused = await send('NEXT');
    expect(refused).toMatchObject({ type: 'error', error: { message: expect.stringContaining('Context-window overflow') } });
    expect(await query.compact?.()).toMatchObject({ compacted: true });
    expect((await send('NEXT')).type).toBe('turn.completed');
    expect(api.turns).toHaveLength(12);
  });

  it('counts cleared tool results once when the automatic summary fails', async () => {
    const { query, send } = await longTurn({ threshold: 0.45 }, true);
    let seen: { bytes: number; tokens: number } | undefined;
    await send('NEXT', async (event) => {
      if (event.type !== 'notice' || event.compaction?.phase !== 'ended') return;
      const { bytesReclaimed = 0 } = event.compaction as { bytesReclaimed?: number };
      seen = { bytes: bytesReclaimed, tokens: (await query.getContextUsage()).totalTokens ?? 0 };
    });
    expect(seen?.bytes).toBeGreaterThan(50_000);
    expect(seen?.tokens).toBe(full + 1 - Math.floor(seen!.bytes / 4));
  });

  it('rewinding to the carried request withdraws it from the summary', async () => {
    const { api, query, send } = await longTurn(false);
    expect(await query.compact?.()).toMatchObject({ compacted: true });
    const target = (await query.listRewindTargets?.())?.find((t) => t.preview.includes('ORIGINAL OBJECTIVE'));
    expect(await query.rewindConversation?.(target!.turnIndex)).toMatchObject({ rewound: true });
    await send('DIFFERENT REQUEST');
    const sent = api.turns.at(-1)!;
    expect(sent).toContain('SUMMARY');
    expect(sent).toContain(COMPACT_WITHDRAWN_NOTE);
    expect(sent).not.toContain(COMPACT_IN_TURN_NOTE);
    expect(sent).not.toContain('ORIGINAL OBJECTIVE');
  });

  it('sends the next message when only clearing tool results worked', async () => {
    const { api, query, send } = await longTurn(false, true);
    expect((await send('NEXT')).type).toBe('error');
    expect(await query.compact?.()).toMatchObject({ compacted: false, reason: 'microcompacted' });
    expect((await query.getContextUsage()).totalTokens).toBeLessThan(full - 10_000);
    expect((await send('NEXT')).type).toBe('turn.completed');
    expect(api.turns).toHaveLength(12);
  });
});
