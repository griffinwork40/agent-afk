/**
 * Integration tests: ACP surface `models.fallback` wiring (#4911 item 1).
 *
 * Contract:
 * - When `models.fallback` is configured and the primary hits its usage limit,
 *   the ACP session switches to the fallback model (wire proves two requests),
 *   emits exactly one model-fallback notice as an `agent_message_chunk` update,
 *   and completes the turn successfully.
 * - Without a configured fallback the primary failure surfaces directly — no
 *   switch, no notice.
 * - The notice is emitted only once: a second turn on the already-switched
 *   session does NOT emit a second notice.
 *
 * Only SDK wire boundaries are faked. The real `buildAcpSession`,
 * `runPromptTurn`, `AgentSession`, `ProviderRouter` and `acp.translate.ts`
 * all run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { OutputEvent } from '../../agent/types/session-types.js';

const fallbackModel = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../../cli/config/json-tier.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadJsonConfig: () => ({
    config: fallbackModel.value !== undefined ? { fallbackModel: fallbackModel.value } : {},
    modelsPartial: {},
    sourcePath: undefined,
  }),
}));
vi.mock('../../utils/debug.js', () => ({ debugLog: vi.fn() }));
// Hooks and plugin loading are not under test here.
vi.mock('../../agent/default-hook-registry.js', () => ({
  createDefaultHookRegistry: () => ({ registry: undefined }),
}));
vi.mock('../../agent/tools/skill-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensurePluginEntrypointsLoaded: vi.fn(async () => undefined),
}));
vi.mock('../../agent/trace/factory.js', () => ({ createDefaultTraceWriter: () => undefined }));
vi.mock('./acp.session.mcp.js', () => ({ connectAcpMcp: async () => undefined }));

import { resetSlotBindings } from '../../agent/session/model-slots.js';
import { useTmpAfkHome } from '../../agent/journal/__test-utils__/helpers.js';
import {
  installWire, uninstallWire, usageLimit429, modelNotFound404, anthropicText,
  type WireLog,
} from '../../agent/session/__test-utils__/model-fallback-wire.js';
import { buildAcpSession, closeAcpSession } from './acp.session.js';
import { runPromptTurn, type PromptTurnDeps } from './acp.prompt-turn.js';
import type { LiveSession } from './acp.prompt-turn.js';
import { createTranslatorState } from './acp.translate.js';

useTmpAfkHome();

const PRIMARY = 'claude-sonnet-4-6';
const FALLBACK = 'claude-haiku-5-5';
const CWD = process.cwd();

/** Minimal `PromptTurnDeps` with an in-memory peer that records updates. */
function makeDeps(): { deps: PromptTurnDeps; updates: Array<{ sessionUpdate: string }> } {
  const updates: Array<{ sessionUpdate: string }> = [];
  const deps: PromptTurnDeps = {
    peer: {
      notify: vi.fn(async (_method, params) => {
        const p = params as { update?: { sessionUpdate?: string } };
        if (p?.update?.sessionUpdate) updates.push(p.update as { sessionUpdate: string });
      }),
      request: vi.fn(),
    } as unknown as PromptTurnDeps['peer'],
    log: () => {},
  };
  return { deps, updates };
}

beforeEach(() => {
  resetSlotBindings();
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
  fallbackModel.value = FALLBACK;
});
afterEach(() => {
  uninstallWire();
  resetSlotBindings();
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// B1: usage-limit → switch, exactly-once notice as agent_message_chunk
// ---------------------------------------------------------------------------
describe('B1: ACP usage-limit switch with configured fallback', () => {
  it('switches to fallback, emits one agent_message_chunk notice, completes turn', async () => {
    let wire: WireLog;
    wire = installWire((model) =>
      model === PRIMARY
        ? usageLimit429()
        : { events: anthropicText(model, 'fallback answer') },
    );

    const handle = await buildAcpSession({ model: PRIMARY, maxTurns: 10, cwd: CWD });
    const { deps, updates } = makeDeps();
    const live: LiveSession = {
      id: 'test-b1',
      cwd: CWD,
      handle,
      translator: createTranslatorState(),
      closing: false,
    };
    try {
      const stopReason = await runPromptTurn(live, 'hello acp fallback', deps);
      expect(stopReason).toBe('end_turn');

      // Wire: primary rejected, fallback served.
      expect(wire.bodies.map((b) => b.model)).toEqual([PRIMARY, FALLBACK]);

      // Exactly one agent_message_chunk carrying the notice text (which
      // names the fallback model).  The answer text also arrives as
      // agent_message_chunk but does not reference the FALLBACK model id.
      type Chunk = { sessionUpdate: string; content?: { type?: string; text?: string } };
      const allChunks = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk') as Chunk[];
      const noticeChunks = allChunks.filter((c) => c.content?.text?.includes(FALLBACK));
      expect(noticeChunks).toHaveLength(1);
    } finally {
      await closeAcpSession(handle);
    }
  });
});

// ---------------------------------------------------------------------------
// B2: no configured fallback → primary failure surfaces, no switch, no notice
// ---------------------------------------------------------------------------
describe('B2: no fallback configured — failure surfaces directly', () => {
  it('no notice emitted, primary stop reason is not end_turn', async () => {
    fallbackModel.value = undefined;
    // Use modelNotFound404: terminates immediately as a stream error, no retry pause.
    installWire((model) => modelNotFound404(model));

    const handle = await buildAcpSession({ model: PRIMARY, maxTurns: 10, cwd: CWD });
    const { deps, updates } = makeDeps();
    const live: LiveSession = {
      id: 'test-b2',
      cwd: CWD,
      handle,
      translator: createTranslatorState(),
      closing: false,
    };
    try {
      // With no fallback the session pauses or errors — stop reason is not end_turn.
      const stopReason = await runPromptTurn(live, 'hello no-fallback', deps).catch(() => 'error' as const);
      expect(['cancelled', 'max_turn_requests', 'error']).toContain(stopReason);
      const noticeChunks = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk');
      expect(noticeChunks).toHaveLength(0);
    } finally {
      await closeAcpSession(handle);
    }
  });
});

// ---------------------------------------------------------------------------
// B3: second turn after switch does NOT emit a second notice
// ---------------------------------------------------------------------------
describe('B3: notice emitted only once across turns', () => {
  it('first turn emits one notice; second turn emits none', async () => {
    let callCount = 0;
    installWire((model) => {
      callCount++;
      // First call (primary on turn 1) rejects; all subsequent succeed.
      if (callCount === 1 && model === PRIMARY) return usageLimit429();
      return { events: anthropicText(model, `answer ${callCount}`) };
    });

    const handle = await buildAcpSession({ model: PRIMARY, maxTurns: 10, cwd: CWD });
    const { deps, updates } = makeDeps();
    const live: LiveSession = {
      id: 'test-b3',
      cwd: CWD,
      handle,
      translator: createTranslatorState(),
      closing: false,
    };
    try {
      type Chunk = { sessionUpdate: string; content?: { text?: string } };
      const isFallbackNotice = (u: { sessionUpdate: string }) =>
        u.sessionUpdate === 'agent_message_chunk' &&
        ((u as Chunk).content?.text?.includes(FALLBACK) ?? false);

      // Turn 1: switch happens, one notice chunk referencing FALLBACK.
      const r1 = await runPromptTurn(live, 'turn one', deps);
      expect(r1).toBe('end_turn');
      const noticesAfterTurn1 = updates.filter(isFallbackNotice).length;
      expect(noticesAfterTurn1).toBe(1);

      // Turn 2: already on fallback, no new notice chunk referencing FALLBACK.
      const beforeTurn2 = updates.length;
      const r2 = await runPromptTurn(live, 'turn two', deps);
      expect(r2).toBe('end_turn');
      const newNotices = updates.slice(beforeTurn2).filter(isFallbackNotice).length;
      expect(newNotices).toBe(0);
    } finally {
      await closeAcpSession(handle);
    }
  });
});

// ---------------------------------------------------------------------------
// B4: translateOutputEvent renders notice event as agent_message_chunk
// ---------------------------------------------------------------------------
describe('B4: translateOutputEvent — model-fallback notice → agent_message_chunk', () => {
  it('emits agent_message_chunk with the notice text', async () => {
    const { translateOutputEvent } = await import('./acp.translate.js');
    const { createTranslatorState: mkSt } = await import('./acp.translate.js');
    const st = mkSt();
    const ev: OutputEvent = {
      type: 'notice',
      kind: 'model-fallback',
      text: 'sonnet hit its usage limit. Continuing on haiku.',
      fallback: { from: 'claude-sonnet-4-6', to: 'claude-haiku-5-5', reason: 'usage-limit' },
    };
    const updates = translateOutputEvent(ev, st, { cwd: '/tmp' });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'sonnet hit its usage limit. Continuing on haiku.' },
    });
  });

  it('does NOT emit for non-model-fallback notices', async () => {
    const { translateOutputEvent } = await import('./acp.translate.js');
    const { createTranslatorState: mkSt } = await import('./acp.translate.js');
    const st = mkSt();
    const ev: OutputEvent = {
      type: 'notice',
      kind: 'truncation',
      text: 'Context truncated.',
    };
    const updates = translateOutputEvent(ev, st, { cwd: '/tmp' });
    expect(updates).toHaveLength(0);
  });
});
