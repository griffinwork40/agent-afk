/**
 * Tests for ProviderRouter — per-turn, per-model provider routing.
 *
 * Uses fake providers so routing/swap/delegation/shadow-history/credential
 * behavior is exercised without any real SDK.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProviderRouter, type ProviderRouterDeps } from './provider-router.js';
import { QueryInputStream } from '../../session/input-iterable.js';
import { resetSlotBindings, setSlotBindings } from '../../session/model-slots.js';
import { resolveModelId } from '../../session/model-resolution.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { JournalMessage } from '../../journal/index.js';
import type {
  ModelProvider,
  ProviderQuery,
  ProviderEvent,
  ProviderQueryArgs,
  ProviderUserTurn,
  ProviderContextUsage,
  ProviderAccountInfo,
} from '../../provider.js';

// ---- fakes ----------------------------------------------------------------

interface QueryRecord {
  config: AgentConfig;
  setModelCalls: string[];
  closed: boolean;
}

class FakeQuery implements ProviderQuery {
  readonly rec: QueryRecord;
  private readonly promptIter: AsyncIterator<ProviderUserTurn>;
  private readonly sessionId: string;
  private readonly supportsCompact: boolean;

  constructor(args: ProviderQueryArgs, sessionId: string, supportsCompact: boolean) {
    this.rec = { config: args.config, setModelCalls: [], closed: false };
    this.promptIter = args.prompt[Symbol.asyncIterator]();
    this.sessionId = sessionId;
    this.supportsCompact = supportsCompact;
    if (!supportsCompact) {
      // Mirror a provider that does not implement optional compaction.
      (this as { compact?: unknown }).compact = undefined;
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<ProviderEvent, void, unknown> {
    yield { type: 'session.init', info: { sessionId: this.sessionId, model: String(this.rec.config.model) } };
    while (true) {
      const r = await this.promptIter.next();
      if (r.done) return;
      const userText = typeof r.value.content === 'string' ? r.value.content : '[blocks]';
      yield { type: 'delta.text', text: `echo:${userText}` };
      yield { type: 'assistant.message', text: `reply-from-${this.sessionId}:${userText}` };
      yield { type: 'turn.completed', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    }
  }

  async interrupt(): Promise<void> {}
  async setModel(model?: string): Promise<void> {
    if (model) this.rec.setModelCalls.push(model);
  }
  async setPermissionMode(): Promise<void> {}
  advertisedToolNames() { return [`tool-${this.sessionId}`]; }
  async supportedCommands() {
    return [{ name: `cmd-${this.sessionId}` }];
  }
  async supportedModels() {
    return [{ value: `model-${this.sessionId}` }];
  }
  async supportedAgents() {
    return [];
  }
  async getContextUsage(): Promise<ProviderContextUsage> {
    return { isAutoCompactEnabled: true, marker: this.sessionId };
  }
  async mcpServerStatus() {
    return [{ name: `mcp-${this.sessionId}`, status: 'connected' }];
  }
  async accountInfo(): Promise<ProviderAccountInfo> {
    return { subscriptionType: this.sessionId };
  }
  async rewindFiles() {
    return { canRewind: false };
  }
  listRewindTargets() {
    return [{ turnIndex: 0, preview: `turn-${this.sessionId}` }];
  }
  async rewindConversation(turnIndex: number) {
    return {
      rewound: true,
      reloadText: `reload-${turnIndex}`,
      messagesBefore: 4,
      messagesAfter: turnIndex,
    };
  }
  compact?(): Promise<import('../../provider.js').ProviderCompactResult>;
  /** Set by a test to model a provider that keeps a message journal. */
  liveSnapshot: JournalMessage[] | undefined;
  journalSnapshot(): JournalMessage[] | undefined {
    return this.liveSnapshot;
  }
  /** Tracks the most-recently installed steering callback for assertions. */
  installedBeforeNextRound: (() => string | undefined) | undefined;
  setBeforeNextRound(cb: (() => string | undefined) | undefined): void {
    this.installedBeforeNextRound = cb;
  }
  /** Tracks the most-recently installed stop-hook seam callback for assertions. */
  installedBeforeTurnEnd: ((continuation: number, assistantText?: string) => Promise<{ continueWith?: string } | undefined>) | undefined;
  setBeforeTurnEnd(cb: ((continuation: number, assistantText?: string) => Promise<{ continueWith?: string } | undefined>) | undefined): void {
    this.installedBeforeTurnEnd = cb;
  }
  close(): void {
    this.rec.closed = true;
  }
}

class FakeProvider implements ModelProvider {
  readonly name: string;
  readonly queries: FakeQuery[] = [];
  private seq = 0;
  private readonly supportsCompact: boolean;

  constructor(name: string, supportsCompact = true) {
    this.name = name;
    this.supportsCompact = supportsCompact;
  }

  query(args: ProviderQueryArgs): ProviderQuery {
    const q = new FakeQuery(args, `${this.name}#${this.seq++}`, this.supportsCompact);
    this.queries.push(q);
    return q;
  }
}

// model → family: gpt* → openai-compatible, else anthropic
function fakeFamily(model: string | undefined): string {
  return typeof model === 'string' && model.startsWith('gpt') ? 'openai-compatible' : 'anthropic';
}

function makeRouter(
  config: Partial<AgentConfig>,
): {
  router: ProviderRouter;
  outer: QueryInputStream;
  anthropic: FakeProvider;
  openai: FakeProvider;
  resolveApiKeyCalls: Array<string | undefined>;
} {
  const anthropic = new FakeProvider('anthropic');
  const openai = new FakeProvider('openai-compatible', /* supportsCompact */ false);
  const resolveApiKeyCalls: Array<string | undefined> = [];
  const deps: ProviderRouterDeps = {
    resolveProvider: (m) => (fakeFamily(m) === 'openai-compatible' ? openai : anthropic),
    providerNameForModel: (m) => fakeFamily(m),
    resolveApiKey: (m) => {
      resolveApiKeyCalls.push(m);
      return fakeFamily(m) === 'openai-compatible' ? 'key-openai' : 'key-anthropic-resolved';
    },
  };
  const outer = new QueryInputStream(() => 'sess');
  const fullConfig = { model: 'sonnet', ...config } as AgentConfig;
  const router = new ProviderRouter({ prompt: outer.createIterable(), config: fullConfig }, deps);
  return { router, outer, anthropic, openai, resolveApiKeyCalls };
}

/** Drive the router: pull session.init once, then one turn, collecting events. */
async function pullInit(iter: AsyncIterator<ProviderEvent>): Promise<ProviderEvent> {
  const r = await iter.next();
  if (r.done) throw new Error('router ended before init');
  return r.value;
}

async function driveTurn(
  iter: AsyncIterator<ProviderEvent>,
  outer: QueryInputStream,
  msg: string,
): Promise<ProviderEvent[]> {
  outer.pushUserMessage(msg);
  const events: ProviderEvent[] = [];
  while (true) {
    const r = await iter.next();
    if (r.done) break;
    events.push(r.value);
    if (r.value.type === 'turn.completed' || r.value.type === 'error') break;
  }
  return events;
}

/**
 * Slot-aware router for routing-SIGNATURE tests (same-family endpoint changes).
 * Family is decided by the BOUND id's prefix (resolveModelId → fakeFamily) so
 * slot aliases route correctly; per-slot `provider: 'openai'` makes the real
 * applySlotCredentials (called inside the router) set `openaiBaseUrl`
 * deterministically without reading env. Install bindings via setSlotBindings()
 * BEFORE constructing.
 */
function makeSlotRouter(model: string): {
  router: ProviderRouter;
  outer: QueryInputStream;
  openai: FakeProvider;
  anthropic: FakeProvider;
} {
  const anthropic = new FakeProvider('anthropic');
  const openai = new FakeProvider('openai-compatible', /* supportsCompact */ false);
  const deps: ProviderRouterDeps = {
    resolveProvider: (m) =>
      fakeFamily(resolveModelId(m) ?? m) === 'openai-compatible' ? openai : anthropic,
    providerNameForModel: (m) => fakeFamily(resolveModelId(m) ?? m),
    resolveApiKey: () => undefined,
  };
  const outer = new QueryInputStream(() => 'sess');
  const router = new ProviderRouter(
    { prompt: outer.createIterable(), config: { model } as AgentConfig },
    deps,
  );
  return { router, outer, openai, anthropic };
}

describe('ProviderRouter — setBeforeTurnEnd forwarding', () => {
  it('setBeforeTurnEnd reaches the inner query', async () => {
    const { router, anthropic } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    const cb = async (_continuation: number) => ({ continueWith: 'continue!' });
    router.setBeforeTurnEnd(cb);

    // The active inner's setBeforeTurnEnd should have been called.
    const inner = anthropic.queries[0]!;
    expect(inner.installedBeforeTurnEnd).toBe(cb);
    await router.close();
  });

  it('after a model switch/rebuild, the new inner query receives the stored setBeforeTurnEnd callback', async () => {
    const { router, outer, anthropic, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    const cb = async (_continuation: number) => ({ continueWith: 'after-swap' });
    router.setBeforeTurnEnd(cb);

    // Swap to an OpenAI inner.
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'after-swap');

    // The newly-built OpenAI inner should have the callback installed.
    const newInner = openai.queries[0]!;
    expect(newInner.installedBeforeTurnEnd).toBe(cb);
    // Anthropic inner was torn down.
    expect(anthropic.queries[0]!.rec.closed).toBe(true);
    await router.close();
  });
});

describe('ProviderRouter — setBeforeNextRound forwarding', () => {
  it('forwards the callback to the active inner immediately', async () => {
    const { router, outer, anthropic } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    const cb = (): string => 'steer text';
    router.setBeforeNextRound(cb);

    // The active inner's setBeforeNextRound should have been called.
    const inner = anthropic.queries[0]!;
    expect(inner.installedBeforeNextRound).toBe(cb);
    await router.close();
  });

  it('forwards the stored callback onto a newly-built inner after a model swap', async () => {
    const { router, outer, anthropic, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    const cb = (): string => 'steer after swap';
    router.setBeforeNextRound(cb);

    // Swap to an OpenAI inner.
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'after-swap');

    // The newly-built OpenAI inner should have the callback installed.
    const newInner = openai.queries[0]!;
    expect(newInner.installedBeforeNextRound).toBe(cb);
    // Anthropic inner was torn down.
    expect(anthropic.queries[0]!.rec.closed).toBe(true);
    await router.close();
  });

  it('clears the stored callback when called with undefined', async () => {
    const { router, outer, anthropic } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    const cb = (): string => 'steer';
    router.setBeforeNextRound(cb);
    router.setBeforeNextRound(undefined);

    expect(anthropic.queries[0]!.installedBeforeNextRound).toBeUndefined();
    await router.close();
  });
});

describe('ProviderRouter', () => {
  beforeEach(() => resetSlotBindings());
  afterEach(() => resetSlotBindings());

  it('surfaces the first inner session.init and routes a turn to the startup family', async () => {
    const { router, outer, anthropic, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();

    const init = await pullInit(iter);
    expect(init.type).toBe('session.init');

    const events = await driveTurn(iter, outer, 'hello');
    expect(events.map((e) => e.type)).toEqual(['delta.text', 'assistant.message', 'turn.completed']);
    // Routed to the anthropic fake (startup family); openai never constructed.
    expect(anthropic.queries).toHaveLength(1);
    expect(openai.queries).toHaveLength(0);
    await router.close();
  });

  it('swaps providers at the turn boundary on a cross-family /model switch', async () => {
    const { router, outer, anthropic, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'first'); // anthropic
    await router.setModel('gpt-5.5'); // cross-family — recorded, swap deferred
    const events = await driveTurn(iter, outer, 'second'); // should swap to openai

    // The swapped inner's session.init is SWALLOWED — the session never sees a re-init.
    expect(events.map((e) => e.type)).toEqual(['delta.text', 'assistant.message', 'turn.completed']);
    expect(openai.queries).toHaveLength(1);
    // The openai turn was actually served by the openai fake.
    const asst = events.find((e) => e.type === 'assistant.message');
    expect(asst && asst.type === 'assistant.message' && asst.text).toContain('openai-compatible#0');
    // Old anthropic inner was torn down.
    expect(anthropic.queries[0]!.rec.closed).toBe(true);
    await router.close();
  });

  it('seeds the swapped inner with the text shadow history (cross-provider carry)', async () => {
    const { router, outer, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'remember this');
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'and now switch');

    const seeded = openai.queries[0]!.rec.config.resumeHistory ?? [];
    // The pre-switch turn is carried as a text {user, assistant} pair.
    expect(seeded.length).toBeGreaterThanOrEqual(1);
    expect(seeded[0]!.user).toBe('remember this');
    expect(seeded[0]!.assistant).toContain('reply-from-anthropic#0');
    await router.close();
  });

  it('seeds a swapped inner from the live journal snapshot, not the process-start resume snapshot', async () => {
    const text = (t: string): JournalMessage => ({ role: 'user', content: [{ type: 'text', text: t }] });
    const stale = [text('as of resume')];
    const live = [text('as of resume'), { role: 'assistant', content: [{ type: 'text', text: 'later turn' }] } as JournalMessage];
    const { router, outer, anthropic, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic', resumeMessages: stale });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    // Initial construction still resumes from the process-start snapshot.
    expect(anthropic.queries[0]!.rec.config.resumeMessages).toBe(stale);

    await driveTurn(iter, outer, 'first');
    anthropic.queries[0]!.liveSnapshot = live;
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'second');

    expect(openai.queries[0]!.rec.config.resumeMessages).toEqual(live);
    await router.close();
  });

  it('drops the stale resume snapshot on a swap when the outgoing inner keeps no journal', async () => {
    const stale: JournalMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'as of resume' }] }];
    const { router, outer, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic', resumeMessages: stale });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    await driveTurn(iter, outer, 'first');
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'second');

    const cfg = openai.queries[0]!.rec.config;
    expect(cfg.resumeMessages).toBeUndefined();
    // The text shadow history still carries the conversation.
    expect(cfg.resumeHistory?.[0]?.user).toBe('first');
    await router.close();
  });

  it('injects a one-turn model-switch notice into the first turn a swapped inner serves', async () => {
    const { router, outer } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'first'); // anthropic
    await router.setModel('gpt-5.5'); // cross-family
    const events = await driveTurn(iter, outer, 'second'); // swaps to openai

    // The FakeQuery echoes the pushed user content, so the notice + real text
    // both surface in the swapped inner's first-turn output.
    const delta = events.find((e) => e.type === 'delta.text');
    const text = delta && delta.type === 'delta.text' ? delta.text : '';
    expect(text).toContain('Your model was switched');
    expect(text).toContain('sonnet → gpt-5.5');
    expect(text).toContain('anthropic → openai-compatible');
    // The user's real message still rides the same turn, after the notice.
    expect(text).toContain('second');
    await router.close();
  });

  it('does NOT inject a switch notice on a same-family forward (no rebuild)', async () => {
    const { router, outer } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'first');
    await router.setModel('opus'); // same family (anthropic) → forwarded, not rebuilt
    const events = await driveTurn(iter, outer, 'second');

    const delta = events.find((e) => e.type === 'delta.text');
    const text = delta && delta.type === 'delta.text' ? delta.text : '';
    expect(text).not.toContain('Your model was switched');
    expect(text).toContain('second'); // plain user turn forwarded unchanged
    await router.close();
  });

  it('keeps the switch notice out of the carried shadow history (records user text only)', async () => {
    const { router, outer, anthropic } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'alpha'); // anthropic#0
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'beta'); // swap → openai#0 (notice injected on this turn)
    await router.setModel('sonnet');
    await driveTurn(iter, outer, 'gamma'); // swap → anthropic#1 (seeded from shadow history)

    // The rebuilt anthropic inner is seeded with prior turns as TEXT. The 'beta'
    // turn must be recorded as the user's real text, never the injected notice.
    const seeded = anthropic.queries[1]!.rec.config.resumeHistory ?? [];
    expect(seeded.find((t) => t.user === 'beta'), 'beta recorded as clean user text').toBeDefined();
    expect(seeded.some((t) => t.user.includes('Your model was switched'))).toBe(false);
    await router.close();
  });

  it('resolves credentials per-family on swap and never leaks the anthropic key to openai', async () => {
    const { router, outer, anthropic, openai } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    // Startup (anthropic) family keeps the explicit/startup-resolved key.
    expect(anthropic.queries[0]!.rec.config.apiKey).toBe('key-anthropic');

    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'go');
    // The openai inner gets the OPENAI key, not the anthropic one.
    expect(openai.queries[0]!.rec.config.apiKey).toBe('key-openai');
    expect(openai.queries[0]!.rec.config.apiKey).not.toBe('key-anthropic');
    await router.close();
  });

  it('forwards a same-family /model switch to the live inner without swapping', async () => {
    const { router, outer, anthropic } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await router.setModel('opus'); // same family (anthropic)
    await driveTurn(iter, outer, 'hi');
    // No new inner constructed; the existing one received setModel('opus').
    expect(anthropic.queries).toHaveLength(1);
    expect(anthropic.queries[0]!.rec.setModelCalls).toContain('opus');
    await router.close();
  });

  it('delegates getContextUsage / accountInfo / supportedCommands to the active inner', async () => {
    const { router, outer } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    const usage = await router.getContextUsage();
    expect(usage['marker']).toBe('anthropic#0');
    expect(router.advertisedToolNames()).toEqual(['tool-anthropic#0']);

    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'switch');
    const usage2 = await router.getContextUsage();
    expect(usage2['marker']).toBe('openai-compatible#0'); // now reflects the active (openai) inner
    expect(router.advertisedToolNames()).toEqual(['tool-openai-compatible#0']);
    const acct = await router.accountInfo();
    expect(acct.subscriptionType).toBe('openai-compatible#0');
    await router.close();
  });

  it('returns a not-supported compact result when the active inner lacks compaction', async () => {
    const { router, outer } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'switch'); // openai fake does not implement compact

    const result = await router.compact();
    expect(result.compacted).toBe(false);
    expect(result.reason).toMatch(/does not support/i);
    await router.close();
  });

  it('delegates listRewindTargets / rewindConversation to the active inner', async () => {
    const { router, outer } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    void outer;

    const targets = router.listRewindTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0]!.preview).toContain('anthropic#0');

    const result = await router.rewindConversation(2);
    expect(result.rewound).toBe(true);
    expect(result.reloadText).toBe('reload-2');
    expect(result.messagesAfter).toBe(2);
    await router.close();
  });

  it('returns empty targets / not-supported rewind before any provider is active', async () => {
    const { router } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    // No iteration yet → no active inner.
    expect(router.listRewindTargets()).toEqual([]);
    const result = await router.rewindConversation(0);
    expect(result.rewound).toBe(false);
    expect(result.reason).toBe('not-supported');
  });

  it('drops the credential entirely when the family has no resolvable key', async () => {
    const anthropic = new FakeProvider('anthropic');
    const openai = new FakeProvider('openai-compatible', false);
    const deps: ProviderRouterDeps = {
      resolveProvider: (m) => (fakeFamily(m) === 'openai-compatible' ? openai : anthropic),
      providerNameForModel: (m) => fakeFamily(m),
      resolveApiKey: () => undefined, // no env key for the target family
    };
    const outer = new QueryInputStream(() => 'sess');
    const router = new ProviderRouter(
      { prompt: outer.createIterable(), config: { model: 'sonnet', apiKey: 'key-anthropic' } as AgentConfig },
      deps,
    );
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    await router.setModel('gpt-5.5');
    await driveTurn(iter, outer, 'go');
    // apiKey must be absent (fall through to the provider's own env source), NOT the anthropic key.
    expect(openai.queries[0]!.rec.config.apiKey).toBeUndefined();
    await router.close();
  });

  it.each([
    { slot: 'its own key', binding: { apiKey: 'slot-key' }, lookups: 0 },
    { slot: 'its own endpoint', binding: { baseUrl: 'http://localhost:8081' }, lookups: 0 },
    { slot: 'neither', binding: {}, lookups: 1 },
  ])('looks up the global credential $lookups times for a slot with $slot', async ({ binding, lookups }) => {
    // The lookup can open a macOS keychain prompt.
    setSlotBindings({
      local: { id: '' }, small: { id: '' }, medium: { id: '' }, subagent: { id: '' },
      large: { id: 'claude-opus-4-8', ...binding },
    });
    const { router, outer, resolveApiKeyCalls } = makeRouter({ model: 'large' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    await driveTurn(iter, outer, 'hi');
    expect(resolveApiKeyCalls).toHaveLength(lookups);
    await router.close();
  });

  it('closes the active inner on router close()', async () => {
    const { router, outer, anthropic } = makeRouter({ model: 'sonnet', apiKey: 'key-anthropic' });
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    await driveTurn(iter, outer, 'hi');
    await router.close();
    expect(anthropic.queries[0]!.rec.closed).toBe(true);
  });

  it('rebuilds the inner on a same-family switch when the resolved endpoint differs', async () => {
    // Two OpenAI-family tiers on DIFFERENT endpoints: a cloud tier and a local
    // shim tier with its own baseUrl. Switching cloud → local must REBUILD the
    // inner so the new endpoint/credentials apply. The prior family-only check
    // reused the cloud inner and kept the request on the cloud backend (the
    // gpt-5.5 → local `/model` bug: ChatGPT/Codex 400 on the frozen backend).
    setSlotBindings({
      local: { id: '' },
      small: { id: 'gpt-cloud', provider: 'openai' },
      medium: { id: 'gpt-local', provider: 'openai', baseUrl: 'http://localhost:8081/v1' },
      large: { id: 'claude-opus-4-8' },
      subagent: { id: '' },
    });
    const { router, outer, openai } = makeSlotRouter('small');
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'on cloud');
    expect(openai.queries).toHaveLength(1);
    expect(openai.queries[0]!.rec.config.openaiBaseUrl).toBeUndefined();

    await router.setModel('medium'); // same family (openai), different endpoint
    const events = await driveTurn(iter, outer, 'on local');
    expect(events.map((e) => e.type)).toEqual(['delta.text', 'assistant.message', 'turn.completed']);

    // A SECOND inner was constructed, pointed at the local endpoint…
    expect(openai.queries).toHaveLength(2);
    expect(openai.queries[1]!.rec.config.openaiBaseUrl).toBe('http://localhost:8081/v1');
    // …and the old cloud inner was torn down.
    expect(openai.queries[0]!.rec.closed).toBe(true);
    await router.close();
  });

  it('does NOT rebuild a same-family switch when the endpoint is unchanged (forwards instead)', async () => {
    setSlotBindings({
      local: { id: '' },
      small: { id: 'gpt-4o-mini', provider: 'openai' },
      medium: { id: 'gpt-4o', provider: 'openai' },
      large: { id: 'claude-opus-4-8' },
      subagent: { id: '' },
    });
    const { router, outer, openai } = makeSlotRouter('small');
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'first');
    await router.setModel('medium'); // same family AND same (default) endpoint
    await driveTurn(iter, outer, 'second');

    // No rebuild: still ONE inner, and it received the forwarded switch.
    expect(openai.queries).toHaveLength(1);
    expect(openai.queries[0]!.rec.setModelCalls).toContain('medium');
    await router.close();
  });

  it('rebuilds a same-endpoint switch when a tier forces ChatGPT OAuth (signature folds it in)', async () => {
    // Two OpenAI-family tiers on the SAME default endpoint: a plain keyed tier
    // and a chatgpt-oauth tier. Without folding forceChatgptOAuth into the
    // routing signature these collide → the switch is forwarded onto the keyed
    // inner and the request hits the wrong (keyed vs subscription) backend.
    setSlotBindings({
      local: { id: '' },
      small: { id: 'gpt-4o', provider: 'openai' },
      medium: { id: 'gpt-5.6', provider: 'chatgpt-oauth' },
      large: { id: 'claude-opus-4-8' },
      subagent: { id: '' },
    });
    const { router, outer, openai } = makeSlotRouter('small');
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'keyed');
    expect(openai.queries).toHaveLength(1);
    expect(openai.queries[0]!.rec.config.forceChatgptOAuth).toBeFalsy();

    await router.setModel('medium'); // same family + endpoint, but chatgpt-oauth
    await driveTurn(iter, outer, 'subscription');

    // A SECOND inner was built (signature now includes the forced-OAuth intent)…
    expect(openai.queries).toHaveLength(2);
    expect(openai.queries[1]!.rec.config.forceChatgptOAuth).toBe(true);
    // …and the plain-keyed inner was torn down.
    expect(openai.queries[0]!.rec.closed).toBe(true);
    await router.close();
  });
});

describe('ProviderRouter — per-slot tool deny list (tools.disabledBySlot) on /model', () => {
  let tierPath: string;
  beforeEach(async () => {
    const { mkdtempSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, dirname } = await import('node:path');
    const { jsonConfigTierPaths } = await import('../../../cli/config/json-tier-paths.js');
    const root = mkdtempSync(join(tmpdir(), 'afk-router-slot-deny-'));
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('AFK_HOME', join(root, 'home'));
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
    tierPath = jsonConfigTierPaths()[1]!.path;
    mkdirSync(dirname(tierPath), { recursive: true });
    resetSlotBindings();
  });
  afterEach(() => { resetSlotBindings(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it('rebuilds a same-endpoint switch onto a slot whose deny list differs', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(tierPath, JSON.stringify({ tools: { disabledBySlot: { medium: ['browser'] } } }));
    setSlotBindings({
      local: { id: '' },
      small: { id: 'gpt-4o-mini', provider: 'openai' },
      medium: { id: 'gpt-4o', provider: 'openai' },
      large: { id: 'claude-opus-4-8' },
      subagent: { id: '' },
    });
    const { router, outer, openai } = makeSlotRouter('small');
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    await driveTurn(iter, outer, 'first');
    await router.setModel('medium'); // same family + endpoint, but its own tool list
    await driveTurn(iter, outer, 'second');
    // A fresh inner was built for `medium` (its query() resolves the new list);
    // the old inner, whose dispatcher froze small's list, was torn down.
    expect(openai.queries).toHaveLength(2);
    expect(openai.queries[0]!.rec.setModelCalls).not.toContain('medium');
    expect(String(openai.queries[1]!.rec.config.model)).toBe('medium');
    expect(openai.queries[0]!.rec.closed).toBe(true);
    await router.close();
  });

  it('still forwards (no rebuild) when neither slot has a list', async () => {
    setSlotBindings({
      local: { id: '' },
      small: { id: 'gpt-4o-mini', provider: 'openai' },
      medium: { id: 'gpt-4o', provider: 'openai' },
      large: { id: 'claude-opus-4-8' },
      subagent: { id: '' },
    });
    const { router, outer, openai } = makeSlotRouter('small');
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);
    await driveTurn(iter, outer, 'first');
    await router.setModel('medium');
    await driveTurn(iter, outer, 'second');
    expect(openai.queries).toHaveLength(1);
    expect(openai.queries[0]!.rec.setModelCalls).toContain('medium');
    await router.close();
  });
});

describe('ProviderRouter — #6100 global key must not reach a session-level custom baseUrl', () => {
  // Case 1 from #6100: a session started on an OpenAI model with AFK_LOCAL_BASE_URL
  // set carries that baseUrl through withoutStartupSlot. After a cross-provider
  // /model switch to Anthropic, resolveInner drops the startup key (family changed),
  // then resolves the global ANTHROPIC_API_KEY — so the real key ends up paired with
  // the local endpoint. token-resolution.ts documents that local mode must NOT fall
  // back to ANTHROPIC_API_KEY; resolveInner must enforce the same rule.

  const GLOBAL_ANTHROPIC_KEY = 'sk-ant-api03-FAKE-GLOBAL-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const LOCAL_URL = 'http://127.0.0.1:19999';

  function makeLocalSessionRouter(startModel: string, sessionBaseUrl: string): {
    router: ProviderRouter;
    outer: QueryInputStream;
    anthropic: FakeProvider;
    openai: FakeProvider;
  } {
    const anthropic = new FakeProvider('anthropic');
    const openai = new FakeProvider('openai-compatible', false);
    const deps: ProviderRouterDeps = {
      resolveProvider: (m) => (fakeFamily(m) === 'openai-compatible' ? openai : anthropic),
      providerNameForModel: (m) => fakeFamily(m),
      // Simulates what resolveCredentialForModel returns: global key for Anthropic.
      resolveApiKey: (m) => (fakeFamily(m) === 'anthropic' ? GLOBAL_ANTHROPIC_KEY : undefined),
    };
    const outer = new QueryInputStream(() => 'sess');
    const config: AgentConfig = { model: startModel, baseUrl: sessionBaseUrl } as AgentConfig;
    const router = new ProviderRouter({ prompt: outer.createIterable(), config }, deps);
    return { router, outer, anthropic, openai };
  }

  it('does not send the global Anthropic key when switching from OpenAI to Anthropic with a session baseUrl set', async () => {
    // Start on an OpenAI model; the session was launched with a custom baseUrl
    // (simulating AFK_LOCAL_BASE_URL). After /model sonnet, resolveInner must
    // NOT place the global ANTHROPIC_API_KEY into innerConfig when baseUrl is set.
    const { router, outer, anthropic } = makeLocalSessionRouter('gpt-local', LOCAL_URL);
    const iter = router[Symbol.asyncIterator]();
    await pullInit(iter);

    await driveTurn(iter, outer, 'first on openai');
    await router.setModel('sonnet'); // cross-family switch to Anthropic
    await driveTurn(iter, outer, 'now on anthropic');

    // The Anthropic inner must NOT have the global key when baseUrl is set.
    // It should have undefined (let token-resolution.ts use AFK_LOCAL_API_KEY / 'local').
    const anthConfig = anthropic.queries[0]!.rec.config;
    expect(anthConfig.baseUrl).toBe(LOCAL_URL);
    expect(anthConfig.apiKey).toBeUndefined();
    await router.close();
  }, 10_000);

  it('still resolves the global Anthropic key when there is no session baseUrl (api.anthropic.com path)', async () => {
    // Guard: a plain Anthropic session (no custom endpoint) must still receive
    // the global key so api.anthropic.com sessions keep working.
    const { router, outer, anthropic } = makeLocalSessionRouter('sonnet', /* no baseUrl */ '');
    // Build a fresh router without baseUrl at all to simulate the normal path.
    const anthropic2 = new FakeProvider('anthropic');
    const deps: ProviderRouterDeps = {
      resolveProvider: () => anthropic2,
      providerNameForModel: () => 'anthropic',
      resolveApiKey: () => GLOBAL_ANTHROPIC_KEY,
    };
    void router; void outer; void anthropic; // suppress unused warnings
    const outer2 = new QueryInputStream(() => 'sess');
    const router2 = new ProviderRouter(
      { prompt: outer2.createIterable(), config: { model: 'sonnet' } as AgentConfig },
      deps,
    );
    const iter2 = router2[Symbol.asyncIterator]();
    await pullInit(iter2);
    await driveTurn(iter2, outer2, 'hi');

    expect(anthropic2.queries[0]!.rec.config.apiKey).toBe(GLOBAL_ANTHROPIC_KEY);
    await router2.close();
  }, 10_000);
});
