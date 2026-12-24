/**
 * Where side calls (ghost text, narration) really go. Every test runs the real
 * providers and SDKs and captures the HTTP request at `h1ModelFetch`, so
 * endpoint, key and model are asserted as sent. No network, no real credential:
 * the keychain is stubbed and the home directory is a temp dir.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Sent { url: string; key: string | null; model: string }
const h = vi.hoisted(() => ({ home: '', sent: [] as unknown[] }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => h.home,
}));
vi.mock('../../agent/auth/keychain.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/auth/keychain.js')>()),
  loadClaudeCodeOauthToken: () => undefined,
}));
vi.mock('../../agent/providers/shared/h1-fetch.js', () => ({
  h1ModelFetch: async (url: unknown, init: { headers?: HeadersInit; body?: unknown }) => {
    const headers = new Headers(init.headers);
    h.sent.push({
      url: String(url),
      key: headers.get('x-api-key') ?? headers.get('authorization')?.replace('Bearer ', '') ?? null,
      model: (JSON.parse(String(init.body)) as { model: string }).model,
    });
    return Response.json({
      choices: [{ message: { content: 'status' }, finish_reason: 'stop' }],
      content: [{ type: 'text', text: 'status' }],
      stop_reason: 'end_turn',
    });
  },
}));

import {
  computeSlotBindings, resetSlotBindings, setSlotBindings, CLAUDE_HAIKU_ID,
} from '../../agent/session/model-slots.js';
import { _resetEndpointSemaphores, getEndpointSemaphore } from '../../config/endpoint-semaphore.js';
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

let completer: SmallModelCompleter;

beforeEach(() => {
  h.home = mkdtempSync(join(tmpdir(), 'afk-side-call-'));
  h.sent = [];
  resetSlotBindings();
  vi.stubEnv('OPENAI_API_KEY', CLOUD_OPENAI_KEY);
  vi.stubEnv('ANTHROPIC_API_KEY', CLOUD_ANTHROPIC_KEY);
  completer = createSmallModelCompleter();
});
afterEach(() => {
  completer.closeAll();
  resetSlotBindings();
  _resetEndpointSemaphores();
  rmSync(h.home, { recursive: true, force: true });
});

/** One side call for `session`, returning the request it put on the wire. */
async function send(session: SideCallSession): Promise<Sent> {
  h.sent = [];
  const model = pickModel(session);
  const complete = completer.resolveComplete(model, session);
  await complete?.({
    system: 's', user: 'u', model, maxTokens: 8, signal: new AbortController().signal,
    ...(session.baseUrl ? { baseUrl: session.baseUrl } : {}),
  }).catch(() => { /* a stub reply the wire rejects; the request is what matters */ });
  expect(h.sent).toHaveLength(1);
  return h.sent[0] as Sent;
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

  it("waits for the slot's concurrency cap", async () => {
    stubLocalSlot();
    vi.stubEnv('AFK_MODEL_LOCAL_MAX_CONCURRENCY', '1');
    const sem = getEndpointSemaphore(LOCAL_SLOT_URL, 1);
    await sem?.acquire();
    const ctl = new AbortController();
    const call = completer.resolveComplete('local', { model: 'local' })?.({
      system: 's', user: 'u', model: 'local', maxTokens: 8, signal: ctl.signal,
    });
    ctl.abort();
    await expect(call).rejects.toThrow(/aborted/);
    expect(h.sent).toEqual([]);
    sem?.release();
    expect(await send({ model: 'local' })).toEqual(LOCAL_REQUEST);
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
      .toEqual({ url: 'https://chatgpt.com/backend-api/codex/responses', key: 'fake-chatgpt-login', model: 'gpt-5.2' });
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

function writeChatGptLogin(): void {
  mkdirSync(join(h.home, '.codex'), { recursive: true });
  writeFileSync(
    join(h.home, '.codex', 'auth.json'),
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fake-chatgpt-login' } }),
  );
}
