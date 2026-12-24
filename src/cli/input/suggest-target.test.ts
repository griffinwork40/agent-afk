/**
 * Where side calls (ghost text, narration) really go. Every test runs the real
 * SDKs and captures the HTTP request, so endpoint, key and model are asserted
 * as sent. No network: both `h1ModelFetch` and the global fetch are replaced.
 * No real credential: the keychain is stubbed and the home is a temp dir.
 * After every test, each fake credential must have reached only its own hosts.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Sent { url: string; key: string | null; model: string }
const h = vi.hoisted(() => {
  const state = {
    home: '',
    sent: [] as unknown[],
    /** Every request of the test, for the credential check in afterEach. */
    all: [] as unknown[],
    reply: 'status',
    keychain: undefined as string | undefined,
    keychainReads: 0,
    fetch: async (url: unknown, init?: { headers?: HeadersInit; body?: unknown }): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const request = {
        url: String(url),
        key: headers.get('x-api-key') ?? headers.get('authorization')?.replace('Bearer ', '') ?? null,
        model: (JSON.parse(String(init?.body)) as { model: string }).model,
      };
      state.sent.push(request);
      state.all.push(request);
      return Response.json({
        choices: [{ message: { content: state.reply }, finish_reason: 'stop' }],
        content: state.reply ? [{ type: 'text', text: state.reply }] : [],
        stop_reason: 'end_turn',
      });
    },
  };
  return state;
});

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => h.home,
}));
vi.mock('../../agent/auth/keychain.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/auth/keychain.js')>()),
  loadClaudeCodeOauthToken: () => { h.keychainReads++; return h.keychain; },
}));
vi.mock('../../agent/providers/shared/h1-fetch.js', () => ({ h1ModelFetch: h.fetch }));

import {
  computeSlotBindings, resetSlotBindings, setSlotBindings, CLAUDE_HAIKU_ID,
} from '../../agent/session/model-slots.js';
import { _resetEndpointSemaphores, getEndpointSemaphore } from '../../config/endpoint-semaphore.js';
import { applySlotCredentials, type SlotCredentialTarget } from '../../agent/session/slot-credentials.js';
import { providerForModel } from '../../agent/providers/index.js';
import { createLiveNarrator } from '../narration/live-narrator.js';
import { NARRATE_MIN_TURN_MS } from '../narration/narration-policy.js';
import { createSmallModelCompleter, type SmallModelCompleter } from './suggest-completer.js';
import { createSuggestEngine, pickModel } from './suggest.js';
import type { SideCallSession } from './suggest-target.js';
import type { SuggestContext } from './suggest-types.js';

const LOCAL_SLOT_URL = 'http://localhost:11434/v1';
const SHIM_URL = 'http://127.0.0.1:8080';
const CLOUD_OPENAI_KEY = 'sk-fake-cloud';
const CLOUD_ANTHROPIC_KEY = 'sk-ant-fake-cloud';
const LOGIN = 'fake-chatgpt-login';
const PROXY_URL = 'https://proxy.test/v1';
const CLOUD_HOSTS = ['api.openai.com', 'chatgpt.com', 'api.anthropic.com', 'api.x.ai', 'cli-chat-proxy.grok.com'];

/** Hosts each ambient credential may reach. The proxy is AFK_OPENAI_BASE_URL. */
const ALLOWED_HOSTS: Record<string, readonly string[]> = {
  [CLOUD_OPENAI_KEY]: ['api.openai.com', 'proxy.test', '127.0.0.1:9'],
  [CLOUD_ANTHROPIC_KEY]: ['api.anthropic.com'],
  [LOGIN]: ['chatgpt.com'],
  'xai-fake-cloud': ['api.x.ai'],
  'fake-keychain-login': ['api.anthropic.com'],
};
const hostOf = (sent: Sent): string => new URL(sent.url).host;

function expectCredentialsAtHome(requests: readonly Sent[]): void {
  for (const r of requests) {
    const allowed = ALLOWED_HOSTS[r.key ?? ''];
    if (allowed) expect(allowed, `${r.key} was sent to ${r.url}`).toContain(hostOf(r));
    if (r.key === 'local') expect(CLOUD_HOSTS).not.toContain(hostOf(r));
  }
}

let completer: SmallModelCompleter;

beforeEach(() => {
  h.home = mkdtempSync(join(tmpdir(), 'afk-side-call-'));
  h.sent = [];
  h.all = [];
  h.reply = 'status';
  h.keychain = undefined;
  h.keychainReads = 0;
  vi.stubGlobal('fetch', h.fetch);
  resetSlotBindings();
  vi.stubEnv('OPENAI_API_KEY', CLOUD_OPENAI_KEY);
  vi.stubEnv('ANTHROPIC_API_KEY', CLOUD_ANTHROPIC_KEY);
  completer = createSmallModelCompleter();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetSlotBindings();
  _resetEndpointSemaphores();
  rmSync(h.home, { recursive: true, force: true });
  expectCredentialsAtHome(h.all as Sent[]);
});

/** One side call for `session`: the request it put on the wire, or null when none was made. */
async function trySend(session: SideCallSession): Promise<Sent | null> {
  h.sent = [];
  const model = pickModel(session);
  try {
    await completer.resolveComplete(model, session)?.({
      system: 's', user: 'u', model, maxTokens: 8, signal: new AbortController().signal,
      ...(session.baseUrl ? { baseUrl: session.baseUrl } : {}),
    });
  } catch { /* refused, or a stub reply the wire rejects; the request is what matters */ }
  expect(h.sent.length).toBeLessThan(2);
  return (h.sent[0] as Sent | undefined) ?? null;
}

async function send(session: SideCallSession): Promise<Sent> {
  const sent = await trySend(session);
  if (sent === null) throw new Error('no request was sent');
  return sent;
}

/** Reproduction A: a local slot configured through env, with a cloud key around. */
function stubLocalSlot(key: string | undefined = 'slot-key'): void {
  vi.stubEnv('AFK_MODEL_LOCAL', 'llama3.2:3b');
  vi.stubEnv('AFK_MODEL_LOCAL_BASE_URL', LOCAL_SLOT_URL);
  vi.stubEnv('AFK_MODEL_LOCAL_API_KEY', key);
}
const LOCAL_REQUEST = { url: `${LOCAL_SLOT_URL}/chat/completions`, key: 'slot-key', model: 'llama3.2:3b' };

describe('a slot with its own endpoint (A)', () => {
  it('uses the slot id, endpoint and key', async () => {
    stubLocalSlot();
    expect(await send({ model: 'local' })).toEqual(LOCAL_REQUEST);
    expect(await send({ model: 'llama3.2:3b' })).toEqual(LOCAL_REQUEST);
  });

  it('beats AFK_OPENAI_BASE_URL', async () => {
    stubLocalSlot();
    expect(await send({ model: 'local', baseUrl: 'https://proxy.example/v1' })).toEqual(LOCAL_REQUEST);
  });

  it('sends a placeholder, never OPENAI_API_KEY, when the slot has no key', async () => {
    stubLocalSlot('');
    expect(await send({ model: 'local' })).toEqual({ ...LOCAL_REQUEST, key: 'local' });
  });

  it('never sends the ChatGPT login to the slot endpoint', async () => {
    writeChatGptLogin();
    vi.stubEnv('OPENAI_API_KEY', '');
    setSlotBindings(computeSlotBindings({
      local: { id: 'llama3.2:3b', provider: 'chatgpt-oauth', baseUrl: LOCAL_SLOT_URL },
    }));
    expect(await send({ model: 'local' })).toEqual({ ...LOCAL_REQUEST, key: 'local' });
  });

  it('never sends XAI_API_KEY to an xai slot endpoint', async () => {
    vi.stubEnv('XAI_API_KEY', 'xai-fake-cloud');
    setSlotBindings(computeSlotBindings({ large: { id: 'grok-4.5', provider: 'xai', baseUrl: LOCAL_SLOT_URL } }));
    expect(await send({ model: 'large' })).toEqual({ ...LOCAL_REQUEST, key: 'local', model: 'grok-4.5' });
  });

  it('keeps two slots of one provider family apart', async () => {
    setSlotBindings(computeSlotBindings({
      local: { id: 'qwen-a', baseUrl: 'http://a.test/v1', apiKey: 'key-a' },
      small: { id: 'qwen-b', baseUrl: 'http://b.test/v1', apiKey: 'key-b' },
      large: { id: 'gpt-4o', provider: 'openai' },
    }));
    const a = { url: 'http://a.test/v1/chat/completions', key: 'key-a', model: 'qwen-a' };
    expect(await send({ model: 'local' })).toEqual(a);
    expect(await send({ model: 'small' })).toEqual({ url: 'http://b.test/v1/chat/completions', key: 'key-b', model: 'qwen-b' });
    expect(await send({ model: 'large' }))
      .toEqual({ url: 'https://api.openai.com/v1/chat/completions', key: CLOUD_OPENAI_KEY, model: 'gpt-4o' });
    expect(await send({ model: 'local' })).toEqual(a);
  });

  it('skips instead of queueing when the endpoint is at its cap', async () => {
    stubLocalSlot();
    vi.stubEnv('AFK_MODEL_LOCAL_MAX_CONCURRENCY', '1');
    const sem = getEndpointSemaphore(LOCAL_SLOT_URL, 1)!;
    await sem.acquire(); // the main turn's request
    expect(await trySend({ model: 'local' })).toBeNull();
    sem.release();
    // Nothing was left waiting: the slot is free for the next round.
    expect(sem.activeCount).toBe(0);
    expect(await send({ model: 'local' })).toEqual(LOCAL_REQUEST);
    expect(sem.activeCount).toBe(0);
  });

  it('refuses an unconfigured slot instead of using a cloud default', () => {
    expect(() => completer.resolveComplete('local', { model: 'local' })).toThrow(/not configured/);
    expect(h.sent).toEqual([]);
  });

  it('holds for ghost text and for narration', async () => {
    stubLocalSlot();
    const engine = createSuggestEngine({ debounceMs: 0 });
    const ctx: SuggestContext = {
      model: 'local', cwd: 'project', getHistory: () => [], getDropdownTopCandidate: () => null,
      getTranscriptTail: () => '', getRecentCommands: () => [], llmEnabled: () => true,
    };
    await engine.getGhost('git sta', ctx);
    engine.dispose();
    expect(h.sent).toEqual([LOCAL_REQUEST]);

    h.sent = [];
    let t = 0;
    await new Promise<void>((resolve, reject) => {
      const narrator = createLiveNarrator({
        enabled: () => true, getModel: () => ({ model: 'local' }), now: () => t,
        onNarration: () => resolve(), onError: reject,
      });
      narrator.beginTurn('x');
      t = NARRATE_MIN_TURN_MS;
      narrator.observe({ type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'a', content: '' } } as never);
    });
    expect(h.sent).toEqual([LOCAL_REQUEST]);
  });
});

describe('a slot without its own endpoint', () => {
  it('sends the resolved id, not the alias', async () => {
    vi.stubEnv('AFK_MODEL_LARGE', 'gpt-4o');
    expect(await send({ model: 'large' }))
      .toEqual({ url: 'https://api.openai.com/v1/chat/completions', key: CLOUD_OPENAI_KEY, model: 'gpt-4o' });
  });

  it('a chatgpt-oauth slot uses the ChatGPT login on the ChatGPT backend', async () => {
    writeChatGptLogin();
    setSlotBindings(computeSlotBindings({ large: { id: 'gpt-5.2', provider: 'chatgpt-oauth' } }));
    expect(await send({ model: 'large' }))
      .toEqual({ url: 'https://chatgpt.com/backend-api/codex/responses', key: LOGIN, model: 'gpt-5.2' });
  });
});

describe('an Anthropic route on a custom endpoint (B)', () => {
  const SHIM_REQUEST = { url: `${SHIM_URL}/v1/messages`, key: 'local', model: 'local-qwen' };
  beforeEach(() => { vi.stubEnv('AFK_LOCAL_BASE_URL', SHIM_URL); });

  it('stays on the session endpoint with the session model and a placeholder key', async () => {
    expect(await send({ model: 'local-qwen' })).toEqual(SHIM_REQUEST);
  });

  it('does so whatever the model id, with AFK_LOCAL_API_KEY when set', async () => {
    vi.stubEnv('AFK_LOCAL_API_KEY', 'shim-key');
    expect(await send({ model: 'claude-sonnet-4-6' }))
      .toEqual({ ...SHIM_REQUEST, key: 'shim-key', model: 'claude-sonnet-4-6' });
  });

  it('ignores AFK_COMPACT_MODEL', async () => {
    vi.stubEnv('AFK_COMPACT_MODEL', 'haiku');
    expect(await send({ model: 'local-qwen' })).toEqual(SHIM_REQUEST);
  });

  it('covers an anthropic slot with a baseUrl', async () => {
    vi.stubEnv('AFK_LOCAL_BASE_URL', '');
    setSlotBindings(computeSlotBindings({ medium: { id: 'my-model', provider: 'anthropic', baseUrl: SHIM_URL } }));
    expect(await send({ model: 'medium' })).toEqual({ ...SHIM_REQUEST, model: 'my-model' });
  });

  it('an explicit AFK_SUGGEST_MODEL still reaches Anthropic, or stays local for a local id', async () => {
    vi.stubEnv('AFK_SUGGEST_MODEL', 'haiku');
    expect(await send({ model: 'local-qwen' }))
      .toEqual({ url: 'https://api.anthropic.com/v1/messages', key: CLOUD_ANTHROPIC_KEY, model: CLAUDE_HAIKU_ID });
    vi.stubEnv('AFK_SUGGEST_MODEL', 'local-tiny');
    expect(await send({ model: 'local-qwen' })).toEqual({ ...SHIM_REQUEST, model: 'local-tiny' });
  });

  it('does not touch sessions routed to another provider', async () => {
    expect((await send({ model: 'gpt-4o' })).url).toBe('https://api.openai.com/v1/chat/completions');
    expect(await send({ model: 'my-model', provider: 'openai' }))
      .toEqual({ url: 'https://api.openai.com/v1/chat/completions', key: CLOUD_OPENAI_KEY, model: 'my-model' });
  });
});

describe('an ordinary Claude session', () => {
  it('still uses haiku on the default endpoint', async () => {
    expect(await send({ model: 'sonnet' }))
      .toEqual({ url: 'https://api.anthropic.com/v1/messages', key: CLOUD_ANTHROPIC_KEY, model: CLAUDE_HAIKU_ID });
  });
});

const ANTHROPIC = 'https://api.anthropic.com/v1/messages';
const OPENAI = 'https://api.openai.com/v1/chat/completions';
const CHATGPT = 'https://chatgpt.com/backend-api/codex/responses';
const HAIKU_REQUEST = { url: ANTHROPIC, key: CLOUD_ANTHROPIC_KEY, model: CLAUDE_HAIKU_ID };

describe('one completer across /model switches', () => {
  it.each([['sonnet', 'haiku'], ['haiku', 'sonnet']])('never reuses a credential on another route: %s then %s', async (...order) => {
    vi.stubEnv('AFK_SUGGEST_MODEL', 'haiku');
    for (const model of order) expect(await send({ model, provider: 'openai' })).toEqual(HAIKU_REQUEST);
  });

  it('holds when the route itself changes, in either order', async () => {
    const openai = { url: OPENAI, key: CLOUD_OPENAI_KEY, model: 'gpt-4o' };
    for (const flip of [false, true]) {
      completer = createSmallModelCompleter();
      const steps = [
        async () => expect(await send({ model: 'sonnet' })).toEqual(HAIKU_REQUEST),
        async () => expect(await send({ model: 'gpt-4o' })).toEqual(openai),
        async () => expect(await send({ model: 'haiku', provider: 'openai' }))
          .toEqual({ ...openai, model: CLAUDE_HAIKU_ID }),
      ];
      for (const step of flip ? steps.reverse() : steps) await step();
    }
  });
});

describe('the keychain', () => {
  it('is read once per completer, and only for api.anthropic.com', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    h.keychain = 'fake-keychain-login';
    expect((await send({ model: 'gpt-4o' })).key).toBe(CLOUD_OPENAI_KEY);
    expect(h.keychainReads).toBe(0);
    for (const model of ['sonnet', 'opus']) expect((await send({ model })).key).toBe('fake-keychain-login');
    expect(h.keychainReads).toBe(1);
  });
});

describe('a side call with an empty reply', () => {
  it('writes nothing to the console', async () => {
    h.reply = '';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await send({ model: 'sonnet' })).toEqual(HAIKU_REQUEST);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

type Slot = NonNullable<NonNullable<Parameters<typeof computeSlotBindings>[0]>['large']>;
interface Row {
  name: string;
  slot?: Slot;
  /** Session model; the slot is `large`. */
  model?: string;
  flag?: string;
  env?: Record<string, string>;
  /** [url, key, model], or null for no call. */
  want: [string, string, string] | null;
}
const SLOT_KEY = 'slot-key';
const SLOT_URL = 'http://slot.test/v1';
const LOCAL9 = 'http://127.0.0.1:9/v1';
const pin = (provider: string): Record<string, string> => ({ AFK_PROVIDER: provider });
const shim = { AFK_LOCAL_BASE_URL: SHIM_URL };
const proxy = { AFK_OPENAI_BASE_URL: PROXY_URL };
const suggest = (model: string): Record<string, string> => ({ AFK_SUGGEST_MODEL: model });
const gpt: Slot = { id: 'gpt-4o', provider: 'openai' };
const login: Slot = { id: 'gpt-5.2', provider: 'chatgpt-oauth' };
const claudeX: Slot = { id: 'claude-x', provider: 'anthropic' };

const ROWS: Row[] = [
  // Slot provider and key, no pin.
  { name: 'openai slot', slot: gpt, want: [OPENAI, CLOUD_OPENAI_KEY, 'gpt-4o'] },
  { name: 'openai slot, key', slot: { ...gpt, apiKey: SLOT_KEY }, want: [OPENAI, SLOT_KEY, 'gpt-4o'] },
  { name: 'openai slot, proxy', slot: gpt, env: proxy, want: [`${PROXY_URL}/chat/completions`, CLOUD_OPENAI_KEY, 'gpt-4o'] },
  { name: 'openai slot, own URL beats proxy', slot: { ...gpt, baseUrl: SLOT_URL }, env: proxy, want: [`${SLOT_URL}/chat/completions`, 'local', 'gpt-4o'] },
  { name: 'openai slot ignores AFK_LOCAL_BASE_URL', slot: gpt, env: shim, want: [OPENAI, CLOUD_OPENAI_KEY, 'gpt-4o'] },
  { name: 'anthropic slot with only a key uses haiku', slot: { ...claudeX, apiKey: SLOT_KEY }, want: [ANTHROPIC, CLOUD_ANTHROPIC_KEY, CLAUDE_HAIKU_ID] },
  { name: 'anthropic slot with a key on the shim', slot: { ...claudeX, apiKey: SLOT_KEY }, env: shim, want: [`${SHIM_URL}/v1/messages`, SLOT_KEY, 'claude-x'] },
  { name: 'xai slot ignores the proxy', slot: { id: 'grok-4.5', provider: 'xai' }, env: proxy, want: ['https://api.x.ai/v1/chat/completions', 'xai-fake-cloud', 'grok-4.5'] },
  // A ChatGPT login goes only to the ChatGPT backend.
  { name: 'login slot', slot: login, want: [CHATGPT, LOGIN, 'gpt-5.2'] },
  { name: 'login slot, proxy: no call', slot: login, env: proxy, want: null },
  { name: 'login slot as AFK_COMPACT_MODEL, proxy', slot: login, model: 'sonnet', env: { ...proxy, AFK_COMPACT_MODEL: 'large' }, want: [CHATGPT, LOGIN, 'gpt-5.2'] },
  { name: 'login slot as AFK_SUGGEST_MODEL, proxy', slot: login, model: 'sonnet', env: { ...proxy, ...suggest('large') }, want: [CHATGPT, LOGIN, 'gpt-5.2'] },
  { name: 'AFK_COMPACT_MODEL names a provider', model: 'sonnet', env: { AFK_COMPACT_MODEL: 'gpt-4o-mini' }, want: [OPENAI, CLOUD_OPENAI_KEY, 'gpt-4o-mini'] },
  { name: 'AFK_COMPACT_MODEL does not leave a pinned provider', model: 'sonnet', env: { ...pin('anthropic'), AFK_COMPACT_MODEL: 'gpt-4o-mini' }, want: [ANTHROPIC, CLOUD_ANTHROPIC_KEY, 'gpt-4o-mini'] },
  { name: 'login as last resort', model: 'gpt-4o', env: { OPENAI_API_KEY: '' }, want: [CHATGPT, LOGIN, 'gpt-4o'] },
  { name: 'login as last resort, proxy: no call', model: 'gpt-4o', env: { OPENAI_API_KEY: '', ...proxy }, want: null },
  // The pin beats the slot's provider, and the slot's key and URL go with it.
  { name: 'pin anthropic over openai slot (3a)', slot: gpt, env: { ...pin('anthropic'), ...shim }, want: [`${SHIM_URL}/v1/messages`, 'local', 'gpt-4o'] },
  { name: 'pin anthropic over keyed openai slot (3b)', slot: { ...gpt, apiKey: SLOT_KEY }, env: { ...pin('anthropic'), ...shim }, want: [`${SHIM_URL}/v1/messages`, 'local', 'gpt-4o'] },
  { name: 'flag anthropic over keyed openai slot', slot: { ...gpt, apiKey: SLOT_KEY }, flag: 'anthropic', env: shim, want: [`${SHIM_URL}/v1/messages`, 'local', 'gpt-4o'] },
  { name: 'pin anthropic over openai slot with URL', slot: { ...gpt, baseUrl: SLOT_URL, apiKey: SLOT_KEY }, env: { ...pin('anthropic'), ...shim }, want: [`${SHIM_URL}/v1/messages`, 'local', 'gpt-4o'] },
  { name: 'pin openai over keyed anthropic slot (3c)', slot: { ...claudeX, apiKey: SLOT_KEY }, env: { ...pin('openai'), AFK_OPENAI_BASE_URL: LOCAL9 }, want: [`${LOCAL9}/chat/completions`, CLOUD_OPENAI_KEY, 'claude-x'] },
  { name: 'flag openai over anthropic slot with URL', slot: { ...claudeX, baseUrl: SLOT_URL }, flag: 'openai', want: [OPENAI, CLOUD_OPENAI_KEY, 'claude-x'] },
  { name: 'flag beats AFK_PROVIDER', slot: gpt, flag: 'openai', env: { ...pin('anthropic'), ...shim }, want: [OPENAI, CLOUD_OPENAI_KEY, 'gpt-4o'] },
  { name: 'AFK_PROVIDER decides a slot with a URL and no provider', slot: { id: 'gpt-4o', baseUrl: SLOT_URL }, env: pin('anthropic'), want: [`${SLOT_URL}/v1/messages`, 'local', 'gpt-4o'] },
  // AFK_SUGGEST_MODEL.
  { name: 'suggest haiku from a pinned openai session', model: 'gpt-4o', env: { ...pin('openai'), ...proxy, ...suggest('haiku') }, want: [ANTHROPIC, CLOUD_ANTHROPIC_KEY, CLAUDE_HAIKU_ID] },
  { name: 'suggest names the pinned session model', slot: gpt, env: { ...pin('anthropic'), ...shim, ...suggest('large') }, want: [`${SHIM_URL}/v1/messages`, 'local', 'gpt-4o'] },
  { name: 'suggest a slot with its own URL', slot: { id: 'qwen-a', baseUrl: SLOT_URL }, model: 'sonnet', env: suggest('large'), want: [`${SLOT_URL}/chat/completions`, 'local', 'qwen-a'] },
  { name: 'suggest an unknown id stays on the session endpoint', slot: { id: 'qwen-a', baseUrl: SLOT_URL, apiKey: SLOT_KEY }, env: suggest('tiny'), want: [`${SLOT_URL}/chat/completions`, SLOT_KEY, 'tiny'] },
  { name: 'suggest local-* without AFK_LOCAL_BASE_URL: no call', model: 'sonnet', env: suggest('local-tiny'), want: null },
  { name: 'deprecated openai-codex flag: no call', model: 'gpt-4o', flag: 'openai-codex', want: null },
];

/** Install one configuration and return the session it describes. */
function configure(row: Omit<Row, 'name' | 'want'>): SideCallSession {
  vi.unstubAllEnvs();
  const vars = {
    OPENAI_API_KEY: CLOUD_OPENAI_KEY, ANTHROPIC_API_KEY: CLOUD_ANTHROPIC_KEY, XAI_API_KEY: 'xai-fake-cloud', ...row.env,
  };
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  setSlotBindings(computeSlotBindings(row.slot ? { large: row.slot } : {}));
  const baseUrl = row.env?.['AFK_OPENAI_BASE_URL'];
  return {
    model: row.model ?? 'large',
    ...(row.flag ? { provider: row.flag } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

describe('routing table', () => {
  beforeEach(() => { writeChatGptLogin(); });

  it.each(ROWS)('$name', async (row) => {
    const sent = await trySend(configure(row));
    expect(sent && [sent.url, sent.key, sent.model]).toEqual(row.want);
  });

  /** Where the main session sends this model, from the main session's own code. */
  function mainSessionHost(session: SideCallSession): string {
    const cfg: SlotCredentialTarget = { model: session.model };
    if (process.env['AFK_LOCAL_BASE_URL']) cfg.baseUrl = process.env['AFK_LOCAL_BASE_URL'];
    applySlotCredentials(cfg);
    const route = providerForModel(session.model, { explicit: session.provider, openaiBaseUrl: session.baseUrl });
    const url = route === 'anthropic' ? cfg.baseUrl ?? ANTHROPIC
      : route === 'xai' ? cfg.xaiBaseUrl ?? 'https://api.x.ai/v1'
        : cfg.openaiBaseUrl ?? session.baseUrl ?? (cfg.forceChatgptOAuth ? CHATGPT : OPENAI);
    return new URL(url).host;
  }

  it('every combination stays on the main session host with a credential that belongs there', async () => {
    const providers: Array<Pick<Slot, 'id' | 'provider'>> = [
      { id: 'gpt-4o' }, { id: 'plain-model' }, { id: 'gpt-4o', provider: 'openai' }, login, claudeX,
      { id: 'grok-4.5', provider: 'xai' },
    ];
    let calls = 0;
    for (const base of providers) for (const baseUrl of [undefined, SLOT_URL]) for (const apiKey of [undefined, SLOT_KEY])
      for (const pinned of [{}, { env: 'anthropic' }, { env: 'openai' }, { flag: 'anthropic' }, { flag: 'openai' }] as Array<{ env?: string; flag?: string }>)
        for (const local of [{}, shim]) for (const openaiUrl of [{}, proxy]) for (const model of ['', 'haiku']) {
          const slot: Slot = { ...base, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
          const vars: Record<string, string> = { ...(pinned.env ? pin(pinned.env) : {}), ...local, ...openaiUrl, ...(model ? suggest(model) : {}) };
          const session = configure({ slot, env: vars, ...(pinned.flag ? { flag: pinned.flag } : {}) });
          const label = JSON.stringify({ slot, vars, flag: pinned.flag });
          const sent = await trySend(session);
          if (sent === null) {
            // Only a ChatGPT login facing a custom endpoint is refused.
            expect([slot.provider, vars['AFK_OPENAI_BASE_URL']], label).toEqual(['chatgpt-oauth', PROXY_URL]);
            continue;
          }
          calls++;
          if (model) { expect(sent, label).toEqual(HAIKU_REQUEST); continue; }
          const host = hostOf(sent);
          expect(host, label).toBe(mainSessionHost(session));
          // Own endpoint: slot key or placeholder. Elsewhere the slot key only
          // goes to the family the slot belongs to.
          if (host === 'slot.test') expect(sent.key, label).toBe(apiKey ?? 'local');
          else if (sent.key === SLOT_KEY) {
            expect(baseUrl, label).toBeUndefined();
            const wire = sent.url.endsWith('/v1/messages') ? 'anthropic' : host === 'api.x.ai' ? 'xai' : 'openai';
            if (slot.id !== 'plain-model') expect(wire, label).toBe(slot.provider ?? 'openai');
          }
        }
    expect(calls).toBeGreaterThan(900);
    expectCredentialsAtHome(h.all as Sent[]);
  });
});

function writeChatGptLogin(): void {
  mkdirSync(join(h.home, '.codex'), { recursive: true });
  writeFileSync(
    join(h.home, '.codex', 'auth.json'),
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: LOGIN } }),
  );
}
