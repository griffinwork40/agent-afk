/**
 * Regression tests: a request that stamps `ttl: '1h'` must also negotiate the
 * `extended-cache-ttl-2025-04-11` beta — in API-KEY mode, not just OAuth.
 *
 * Before the fix `buildRequestHeaders` returned `{}` for every non-oauth mode
 * while `cache-policy.ts` unconditionally stamped `TTL_DEFAULT = '1h'`, so
 * API-key sessions asked for a 1-hour cache the server silently downgraded to
 * the 5-minute default. The header and the stamped TTL are now derived from one
 * predicate (`isExtendedCacheTtlActive`) so they cannot diverge.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources';
import type { ProviderEvent } from '../../provider.js';
import {
  AnthropicDirectProvider,
  __setAnthropicClientFactory,
} from './index.js';
import {
  buildRequestHeaders,
  EXTENDED_CACHE_TTL_BETA,
  OAUTH_BETA_HEADER,
  CLI_USER_AGENT,
} from './auth.js';
import { isExtendedCacheTtlActive, getCacheTtl } from './cache-policy.js';

// --- unit: the header builder ---

describe('buildRequestHeaders — extended-cache-ttl beta in api-key mode', () => {
  it('sends the beta in api-key mode when a 1h breakpoint is stamped', () => {
    const headers = buildRequestHeaders('api-key', 'sid', 'rid', false, true);
    expect(headers['anthropic-beta']).toBe(EXTENDED_CACHE_TTL_BETA);
  });

  it('sends ONLY the beta in api-key mode — no cli-mimicry headers', () => {
    const headers = buildRequestHeaders('api-key', 'sid', 'rid', false, true);
    expect(headers['x-app']).toBeUndefined();
    expect(headers['User-Agent']).toBeUndefined();
    expect(headers['X-Claude-Code-Session-Id']).toBeUndefined();
    expect(Object.keys(headers)).toEqual(['anthropic-beta']);
  });

  it('omits all headers in api-key mode when no 1h breakpoint is stamped', () => {
    expect(buildRequestHeaders('api-key', 'sid', 'rid', false, false)).toEqual({});
    expect(buildRequestHeaders('api-key', 'sid', 'rid')).toEqual({});
  });

  it('OAuth headers are unchanged and still carry the beta', () => {
    const headers = buildRequestHeaders('oauth', 'sid', 'rid', false, true);
    expect(headers['anthropic-beta']).toBe(OAUTH_BETA_HEADER);
    expect(headers['anthropic-beta']).toContain(EXTENDED_CACHE_TTL_BETA);
    expect(headers['User-Agent']).toBe(CLI_USER_AGENT);
  });
});

// --- unit: the coupling predicate ---

describe('isExtendedCacheTtlActive', () => {
  const origTtl = process.env['AFK_PROMPT_CACHE_TTL'];
  const origOff = process.env['AFK_DISABLE_PROMPT_CACHE'];
  afterEach(() => {
    if (origTtl === undefined) delete process.env['AFK_PROMPT_CACHE_TTL'];
    else process.env['AFK_PROMPT_CACHE_TTL'] = origTtl;
    if (origOff === undefined) delete process.env['AFK_DISABLE_PROMPT_CACHE'];
    else process.env['AFK_DISABLE_PROMPT_CACHE'] = origOff;
  });

  it('is true by default (TTL_DEFAULT is 1h and cache is on)', () => {
    delete process.env['AFK_PROMPT_CACHE_TTL'];
    delete process.env['AFK_DISABLE_PROMPT_CACHE'];
    expect(getCacheTtl()).toBe('1h');
    expect(isExtendedCacheTtlActive()).toBe(true);
  });

  it('is false when the TTL is explicitly 5m (no beta needed)', () => {
    process.env['AFK_PROMPT_CACHE_TTL'] = '5m';
    expect(isExtendedCacheTtlActive()).toBe(false);
  });

  it('is false when caching is disabled (nothing is stamped)', () => {
    delete process.env['AFK_PROMPT_CACHE_TTL'];
    process.env['AFK_DISABLE_PROMPT_CACHE'] = '1';
    expect(isExtendedCacheTtlActive()).toBe(false);
  });

  it('is false in local-shim mode, keeping shim requests header-free', () => {
    delete process.env['AFK_PROMPT_CACHE_TTL'];
    delete process.env['AFK_DISABLE_PROMPT_CACHE'];
    expect(isExtendedCacheTtlActive({ baseUrl: 'http://127.0.0.1:11434' })).toBe(false);
  });
});

// --- wire-level: an api-key session actually puts the beta on the request ---

const messagesCreateMock = vi.fn();

class MockAnthropic {
  public messages: { create: typeof messagesCreateMock };
  constructor(_opts: unknown) {
    this.messages = { create: messagesCreateMock };
  }
}

async function* fromArray<T>(arr: T[]): AsyncIterable<T> {
  for (const x of arr) yield x;
}

async function collect(query: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of query) out.push(ev);
  return out;
}

async function* singleInput(content: string): AsyncIterable<{ content: string }> {
  yield { content };
}

function makeTextStream(text: string): RawMessageStreamEvent[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_ttl_test',
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'claude-sonnet-4-5',
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 3,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          server_tool_use: null,
          service_tier: null,
        },
      },
    } as unknown as RawMessageStreamEvent,
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '', citations: [] },
    } as unknown as RawMessageStreamEvent,
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    } as unknown as RawMessageStreamEvent,
    { type: 'content_block_stop', index: 0 } as unknown as RawMessageStreamEvent,
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 2 },
    } as unknown as RawMessageStreamEvent,
    { type: 'message_stop' } as unknown as RawMessageStreamEvent,
  ];
}

describe('api-key session — 1h TTL request carries the activating beta', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    __setAnthropicClientFactory(
      (opts) => new MockAnthropic(opts) as unknown as Anthropic,
    );
  });

  afterEach(() => {
    __setAnthropicClientFactory(null);
  });

  it('stamps ttl:1h AND sends extended-cache-ttl with a plain sk-ant-api key', async () => {
    const captured: {
      headers: Record<string, string> | undefined;
      params: Record<string, unknown>;
    }[] = [];
    messagesCreateMock.mockImplementation(
      (
        params: Record<string, unknown>,
        opts: { headers?: Record<string, string> } | undefined,
      ) => {
        captured.push({ headers: opts?.headers, params });
        return fromArray(makeTextStream('hi'));
      },
    );

    const provider = new AnthropicDirectProvider();
    await collect(
      provider.query({
        prompt: singleInput('hello'),
        config: {
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant-api03-FAKE-not-an-oauth-token',
        } as never,
      }),
    );

    expect(captured.length).toBeGreaterThan(0);
    const first = captured[0]!;

    // The request really does ask for a 1-hour cache...
    const system = first.params['system'] as
      | { cache_control?: { ttl?: string } }[]
      | undefined;
    const stampedTtls = (system ?? [])
      .map((b) => b.cache_control?.ttl)
      .filter((t): t is string => typeof t === 'string');
    expect(stampedTtls).toContain('1h');

    // ...so the beta that activates it must be on the wire. This is the
    // assertion that failed before the fix (headers were `{}`).
    expect(first.headers?.['anthropic-beta']).toBeDefined();
    expect(first.headers?.['anthropic-beta']).toContain(EXTENDED_CACHE_TTL_BETA);

    // api-key mode still sends no OAuth identity headers.
    expect(first.headers?.['x-app']).toBeUndefined();
    expect(first.headers?.['User-Agent']).toBeUndefined();
  });
});

// --- (a)+(b)+(c) wire-level: forked child uses 5m messages / 1h system ---
// Covers the three verification points from issue #5415:
//   (a) a provider request with subagentId (forked child) stamps 5m on
//       messages and 1h on system without any env override.
//   (b) cost accounting prices writes by the TTL actually used — the API
//       returns the split directly; pricing.ts has golden-rate tests for it.
//   (c) AFK_PROMPT_CACHE_TTL=1h forces 1h on the messages block even for a
//       forked child, proving operator override wins.

describe('forked child — 5m messages breakpoint, 1h system breakpoint', () => {
  beforeEach(() => {
    messagesCreateMock.mockReset();
    __setAnthropicClientFactory(
      (opts) => new MockAnthropic(opts) as unknown as Anthropic,
    );
  });

  afterEach(() => {
    __setAnthropicClientFactory(null);
    vi.unstubAllEnvs();
  });

  it('(a) stamps 5m on messages and 1h on system when subagentId is set', async () => {
    const captured: { params: Record<string, unknown> }[] = [];
    messagesCreateMock.mockImplementation((params: Record<string, unknown>) => {
      captured.push({ params });
      return fromArray(makeTextStream('hi'));
    });

    const provider = new AnthropicDirectProvider();
    await collect(
      provider.query({
        prompt: singleInput('hello'),
        config: {
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant-api03-FAKE',
          subagentId: 'sub-123',
        } as never,
      }),
    );

    expect(captured.length).toBeGreaterThan(0);
    const first = captured[0]!;

    // System breakpoint must still use 1h (shared framework prefix).
    const system = first.params['system'] as
      | { cache_control?: { ttl?: string } }[]
      | undefined;
    const sysTtls = (system ?? [])
      .map((b) => b.cache_control?.ttl)
      .filter((t): t is string => typeof t === 'string');
    expect(sysTtls).toContain('1h');
    expect(sysTtls).not.toContain('5m');

    // Messages breakpoint must use 5m for the forked child.
    const messages = first.params['messages'] as
      | { content?: { cache_control?: { ttl?: string } }[] | string }[]
      | undefined;
    const msgTtls: string[] = [];
    for (const msg of messages ?? []) {
      if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (blk.cache_control?.ttl) msgTtls.push(blk.cache_control.ttl);
        }
      }
    }
    expect(msgTtls).toContain('5m');
    expect(msgTtls).not.toContain('1h');
  });

  it('(c) AFK_PROMPT_CACHE_TTL=1h forces 1h on messages even for a forked child', async () => {
    vi.stubEnv('AFK_PROMPT_CACHE_TTL', '1h');

    const captured: { params: Record<string, unknown> }[] = [];
    messagesCreateMock.mockImplementation((params: Record<string, unknown>) => {
      captured.push({ params });
      return fromArray(makeTextStream('hi'));
    });

    const provider = new AnthropicDirectProvider();
    await collect(
      provider.query({
        prompt: singleInput('hello'),
        config: {
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant-api03-FAKE',
          subagentId: 'sub-456',
        } as never,
      }),
    );

    expect(captured.length).toBeGreaterThan(0);
    const messages = captured[0]!.params['messages'] as
      | { content?: { cache_control?: { ttl?: string } }[] | string }[]
      | undefined;
    const msgTtls: string[] = [];
    for (const msg of messages ?? []) {
      if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (blk.cache_control?.ttl) msgTtls.push(blk.cache_control.ttl);
        }
      }
    }
    // Operator override: messages also at 1h even though subagentId is set.
    expect(msgTtls).toContain('1h');
  });
});

// --- (b) wire-level: a long inter-round gap upgrades the messages TTL to 1h ---
// PR #6018 review: drive the gap path end to end — provider.query → runTurn →
// openRound → messages.create — and assert round 2's messages breakpoint asks
// for ttl:'1h' AND the request negotiates the extended-cache-ttl beta. The gap
// is measured from when round 1's request was SENT, so a slow stream + tool
// round that outlives the 5m window (simulated by advancing Date.now while
// round 1 is in flight) must trigger the upgrade.

function makeToolUseStream(toolId: string, toolName: string): RawMessageStreamEvent[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_tool', type: 'message', role: 'assistant', content: [],
        model: 'claude-sonnet-4-5', stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
      },
    } as unknown as RawMessageStreamEvent,
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolId, name: toolName, input: {} } } as unknown as RawMessageStreamEvent,
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } } as unknown as RawMessageStreamEvent,
    { type: 'content_block_stop', index: 0 } as unknown as RawMessageStreamEvent,
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } } as unknown as RawMessageStreamEvent,
    { type: 'message_stop' } as unknown as RawMessageStreamEvent,
  ];
}

function messagesTtlsOf(params: Record<string, unknown>): string[] {
  const messages = params['messages'] as
    | { content?: { cache_control?: { ttl?: string } }[] | string }[]
    | undefined;
  const ttls: string[] = [];
  for (const msg of messages ?? []) {
    if (!Array.isArray(msg.content)) continue;
    for (const blk of msg.content) if (blk.cache_control?.ttl) ttls.push(blk.cache_control.ttl);
  }
  return ttls;
}

describe('forked child — long inter-round gap upgrades messages breakpoint to 1h on the wire', () => {
  let clockOffsetMs = 0;

  beforeEach(() => {
    messagesCreateMock.mockReset();
    clockOffsetMs = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);
    __setAnthropicClientFactory(
      (opts) => new MockAnthropic(opts) as unknown as Anthropic,
    );
  });

  afterEach(() => {
    __setAnthropicClientFactory(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function runTwoRounds(gapMs: number): Promise<
    { headers: Record<string, string> | undefined; params: Record<string, unknown> }[]
  > {
    const captured: { headers: Record<string, string> | undefined; params: Record<string, unknown> }[] = [];
    messagesCreateMock.mockImplementation(
      (params: Record<string, unknown>, opts: { headers?: Record<string, string> } | undefined) => {
        captured.push({ headers: opts?.headers, params: structuredClone(params) });
        if (captured.length === 1) {
          // Round 1 is in flight: everything from here until round 2 is built
          // (stream + tool execution) counts toward the gap.
          clockOffsetMs += gapMs;
          // 'definitely_not_a_real_tool' is intentionally not a registered tool:
          // the mock never dispatches it — it is only used to produce a
          // `tool_use` stream event so the loop executes a second round.
          return fromArray(makeToolUseStream('tu_gap', 'definitely_not_a_real_tool'));
        }
        return fromArray(makeTextStream('done'));
      },
    );
    const provider = new AnthropicDirectProvider();
    await collect(
      provider.query({
        prompt: singleInput('hello'),
        config: { model: 'claude-sonnet-4-5', apiKey: 'sk-ant-api03-FAKE', subagentId: 'sub-gap' } as never,
      }),
    );
    return captured;
  }

  it('round 2 after a 6-minute gap stamps ttl:1h on messages and sends the beta', async () => {
    const captured = await runTwoRounds(6 * 60 * 1000);
    expect(captured).toHaveLength(2);
    // Round 1 is the normal cheap child tier.
    expect(messagesTtlsOf(captured[0]!.params)).toEqual(['5m']);
    // Round 2: the 5m entry has expired, so the gap path upgrades to 1h...
    expect(messagesTtlsOf(captured[1]!.params)).toEqual(['1h']);
    // ...and the request carrying that 1h breakpoint negotiates the beta.
    expect(captured[1]!.headers?.['anthropic-beta']).toContain(EXTENDED_CACHE_TTL_BETA);
  });

  it('round 2 after a short gap stays at ttl:5m', async () => {
    const captured = await runTwoRounds(1_000);
    expect(captured).toHaveLength(2);
    expect(messagesTtlsOf(captured[1]!.params)).toEqual(['5m']);
  });

  it('AFK_PROMPT_CACHE_TTL=5m suppresses the upgrade even after a long gap', async () => {
    vi.stubEnv('AFK_PROMPT_CACHE_TTL', '5m');
    const captured = await runTwoRounds(6 * 60 * 1000);
    expect(captured).toHaveLength(2);
    expect(messagesTtlsOf(captured[1]!.params)).toEqual(['5m']);
  });
});
