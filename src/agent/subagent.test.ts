/**
 * Tests for SubagentManager — dispatch, permission bubbling, abort graph,
 * Zod output schemas, transitive cancel.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import type { Message } from './types.js';
import type { OutputEvent } from './types/session-types.js';

type CapturedConfig = Record<string, unknown> | null;

/**
 * Optional custom stream generator for the mock session. When set, it fully
 * replaces the default `sendMessage`-then-emit stream, so tests can drive
 * multi-event streams with controlled gaps (for the idle-watchdog integration
 * tests). Receives the session abort signal so it can wind down promptly when
 * the watchdog (or wall-clock) aborts.
 */
type StreamFactory = (signal: AbortSignal) => AsyncGenerator<OutputEvent>;

interface SessionState {
  config: Record<string, unknown>;
  replyContent: string | ((prompt: string) => string);
  replyDelayMs: number;
  /** When set, overrides the default stream (idle-watchdog tests). */
  streamEvents?: StreamFactory;
}

const shared = vi.hoisted(() => ({
  lastConfig: null as CapturedConfig,
  sessions: [] as Array<{
    state: SessionState;
    sendMessage: ReturnType<typeof vi.fn>;
  }>,
  /** When true, the next AgentSession constructor invocation throws synchronously. */
  throwOnNextConstruction: false,
}));

vi.mock('./session.js', () => {
  class MockAgentSession {
    public readonly sessionId?: string;
    private readonly state: SessionState;
    public sendMessage: ReturnType<typeof vi.fn>;
    public sendMessageStream: ReturnType<typeof vi.fn>;
    public interrupt = vi.fn(async () => undefined);
    public close = vi.fn(async () => undefined);
    constructor(config: Record<string, unknown>) {
      if (shared.throwOnNextConstruction) {
        shared.throwOnNextConstruction = false;
        throw new Error('simulated AgentSession constructor failure (invalid model)');
      }
      shared.lastConfig = config;
      this.sessionId = (config.sessionId as string | undefined) ?? 'child-session-id';
      this.state = { config, replyContent: '', replyDelayMs: 0 };
      this.sendMessage = vi.fn(async (content: string): Promise<Message> => {
        const reply =
          typeof this.state.replyContent === 'function'
            ? this.state.replyContent(content)
            : this.state.replyContent || `ok:${content}`;
        if (this.state.replyDelayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, this.state.replyDelayMs);
            this.abortSignal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(this.abortSignal.reason ?? new Error('aborted'));
              },
              { once: true },
            );
          });
        }
        return { role: 'assistant', content: reply, timestamp: new Date() };
      });
      // Streaming version: when a custom `streamEvents` factory is set it fully
      // drives the stream (idle-watchdog tests); otherwise fall back to the
      // default call-sendMessage-then-emit behavior.
      this.sendMessageStream = vi.fn(async function* (this: MockAgentSession, content: string) {
        if (this.state.streamEvents) {
          yield* this.state.streamEvents(this.abortSignal);
          return;
        }
        const result = await this.sendMessage(content);
        yield { type: 'message', message: result };
        yield { type: 'done' };
      }.bind(this));
      shared.sessions.push({ state: this.state, sendMessage: this.sendMessage });
    }
    get abortSignal(): AbortSignal {
      return (this.state.config.abortSignal as AbortSignal) ?? new AbortController().signal;
    }
  }
  return { AgentSession: MockAgentSession };
});

import {
  SubagentManager,
  SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS,
  SUBAGENT_DEFAULT_TIMEOUT_MS,
  SUBAGENT_BACKGROUND_TIMEOUT_MS,
  SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS,
  resolveSubagentTimeoutMs,
  resolveSubagentIdleTimeoutMs,
} from './subagent.js';
import { resolveSoftDeadlineMs } from './providers/shared/soft-deadline.js';
import { ENV_REGISTRY } from '../config/env.js';
import { IdleWatchdogError } from '../utils/errors.js';
import { WorkspaceStore } from './workspace/workspace-store.js';
import { readOpenRootFor } from './subagent-read-scope.js';

/**
 * Abort-aware sleep for the mock stream helpers. Rejects with the signal reason
 * the instant the child controller is aborted (by the idle watchdog or the
 * wall-clock), so a silent stream winds down promptly instead of hanging.
 */
function sleepOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error('aborted'));
      },
      { once: true },
    );
  });
}

/**
 * Build a `StreamFactory` from a sequence of `{ afterMs, event }` steps: each
 * step waits `afterMs` (abort-aware) before yielding its event. Lets a test
 * drive a stream with controlled inter-event gaps so the idle watchdog either
 * resets (short gaps) or fires (a long trailing gap with no step). If the signal
 * aborts mid-gap the generator throws (mirroring a real aborted provider stream).
 */
function streamWithGaps(
  steps: Array<{ afterMs: number; event: OutputEvent }>,
): (signal: AbortSignal) => AsyncGenerator<OutputEvent> {
  return async function* (signal: AbortSignal): AsyncGenerator<OutputEvent> {
    for (const step of steps) {
      await sleepOrAbort(step.afterMs, signal);
      yield step.event;
    }
  };
}

function contentChunk(text: string): OutputEvent {
  return { type: 'chunk', chunk: { type: 'content', content: text } };
}

function assistantMessage(content: string): OutputEvent {
  return { type: 'message', message: { role: 'assistant', content, timestamp: new Date() } };
}

function lastSessionState(): SessionState {
  return shared.sessions[shared.sessions.length - 1].state;
}

function lastSessionAbortSignal(): AbortSignal {
  const state = lastSessionState();
  return (state.config.abortSignal as AbortSignal) ?? new AbortController().signal;
}

describe('SubagentManager', () => {
  it('forks from parent sessionId by setting resume+forkSession', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    const handle = await mgr.forkSubagent({
      parent: { sessionId: 'parent-session-123' },
      config: { model: 'sonnet' },
      idPrefix: 'child',
    });

    expect(handle.id.startsWith('child-')).toBe(true);
    expect(shared.lastConfig).toEqual(expect.objectContaining({ resume: 'parent-session-123', forkSession: true }));

    const msg = await handle.run('hello');
    expect(msg.content).toBe('ok:hello');
    expect(handle.status).toBe('succeeded');
  });

  it('creates a fresh session when parent has no sessionId', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: undefined },
      config: { model: 'sonnet' },
    });

    expect(shared.lastConfig).toEqual(expect.objectContaining({ resume: undefined, forkSession: undefined }));
  });

  it('injects permissionBubbler when manager has canUseTool and child has none', async () => {
    shared.lastConfig = null;
    const canUseTool = vi.fn();
    const mgr = new SubagentManager({ canUseTool });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });

    expect(shared.lastConfig).toEqual(
      expect.objectContaining({
        permissionBubbler: expect.objectContaining({ canUseTool }),
      }),
    );
  });

  it('does not override an explicit canUseTool on the child', async () => {
    shared.lastConfig = null;
    const parentHook = vi.fn();
    const childHook = vi.fn();
    const mgr = new SubagentManager({ canUseTool: parentHook });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', canUseTool: childHook },
    });

    // Child has its own canUseTool — permissionBubbler must NOT be set
    expect((shared.lastConfig as unknown as Record<string, unknown>)['permissionBubbler']).toBeUndefined();
    expect(shared.lastConfig).toEqual(expect.objectContaining({ canUseTool: childHook }));
  });

  // Local-mode propagation: when a session is hitting a local Anthropic-
  // compatible server, child sessions must inherit the same `baseUrl` or
  // they will silently fall back to api.anthropic.com.
  it('inherits baseUrl from manager when child config omits it', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager({ baseUrl: 'http://127.0.0.1:8080' });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'local-qwen-3-6' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ baseUrl: 'http://127.0.0.1:8080' }),
    );
  });

  // Anti-hang: every fork gets a positive tool-use-iteration ceiling so a
  // runaway child cannot spin unbounded on anthropic-direct (whose provider
  // default is 0 = no cap) while the parent is suspended awaiting its result.
  it('applies the default tool-use-iteration cap when child config omits it', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    // Pin parity with openai-compatible's built-in 50-round cap.
    expect(SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS).toBe(50);
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({
        maxToolUseIterations: SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS,
      }),
    );
  });

  it('preserves an explicit maxToolUseIterations override on the child config', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', maxToolUseIterations: 7 },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ maxToolUseIterations: 7 }),
    );
  });

  it('preserves an explicit maxToolUseIterations of 0 (opt back into unbounded)', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', maxToolUseIterations: 0 },
    });
    expect((shared.lastConfig as unknown as Record<string, unknown>)['maxToolUseIterations']).toBe(0);
  });

  // --- SOFT WALL-CLOCK DEADLINE ARMING (issue #938) ---
  // The fork site derives the child's soft deadline from the SAME wall-clock
  // budget the hard `withTimeout` abort uses, so a slow-but-working child winds
  // down gracefully before the hard kill. Behaviour of the hard abort itself is
  // unchanged (pinned by the timeout tests further below).
  it('arms softDeadlineMs from the default wall-clock budget', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    // 45-min default → 5-min reserve (clamped at the ceiling) → 40-min deadline.
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({
        softDeadlineMs: resolveSoftDeadlineMs(SUBAGENT_DEFAULT_TIMEOUT_MS),
      }),
    );
    expect(
      (shared.lastConfig as unknown as Record<string, unknown>)['softDeadlineMs'],
    ).toBe(40 * 60_000);
  });

  it('derives softDeadlineMs from an explicit timeoutMs', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', timeoutMs: 8 * 60_000 },
    });
    // 8 min × 0.15 = 72s reserve (inside both clamps) → 6m48s deadline.
    expect(
      (shared.lastConfig as unknown as Record<string, unknown>)['softDeadlineMs'],
    ).toBe(8 * 60_000 - 72_000);
  });

  it('leaves softDeadlineMs off (0) for short and unbounded budgets', async () => {
    // Short budgets have no split leaving both working time and a usable
    // synthesis reserve, so they keep the prior hard-abort behaviour exactly —
    // this is what keeps the existing 1s/60s timeout tests byte-identical.
    for (const timeoutMs of [1_000, 60_000, 120_000, 0]) {
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet', timeoutMs },
      });
      expect(
        (shared.lastConfig as unknown as Record<string, unknown>)['softDeadlineMs'],
      ).toBe(0);
    }
  });

  it('preserves an explicit softDeadlineMs over the derived value', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', softDeadlineMs: 1_234 },
    });
    expect(
      (shared.lastConfig as unknown as Record<string, unknown>)['softDeadlineMs'],
    ).toBe(1_234);
  });

  it('preserves an explicit softDeadlineMs of 0 (opt out of the wind-down)', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      // A 45-min budget would otherwise derive 40 min — the explicit 0 wins.
      config: { model: 'sonnet', softDeadlineMs: 0 },
    });
    expect(
      (shared.lastConfig as unknown as Record<string, unknown>)['softDeadlineMs'],
    ).toBe(0);
  });

  // Regression (cap-burn): a child used to learn its tool-round budget ONLY from
  // WIND_DOWN_NOTE, on the final round, after the budget was already spent — so
  // it could not pace itself and averaged 1.6-3.0 calls per round against a
  // meter that charges per ROUND. Disclosure happens at forkSubagent because
  // that is the sole path to a child AgentSession; asserting on the config the
  // child session is actually constructed with is what pins the chokepoint
  // rather than any one dispatch path.
  it('discloses the resolved tool-round budget in the child systemPrompt', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', systemPrompt: 'You are the research agent.' },
    });
    const sp = (shared.lastConfig as unknown as Record<string, unknown>)['systemPrompt'];
    expect(typeof sp).toBe('string');
    // The DEFAULT cap is disclosed even though no caller passed one.
    expect(sp as string).toContain(`${SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS} tool-use rounds`);
    // The caller's own prompt survives, and keeps top salience.
    expect(sp as string).toMatch(/^You are the research agent\./);
  });

  it('discloses an explicitly overridden budget rather than the default', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', maxToolUseIterations: 7 },
    });
    const sp = (shared.lastConfig as unknown as Record<string, unknown>)['systemPrompt'];
    expect(sp as string).toContain('7 tool-use rounds');
    expect(sp as string).not.toContain(
      `${SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS} tool-use rounds`,
    );
  });

  it('discloses no budget to an explicitly unbounded child', async () => {
    shared.lastConfig = null;
    // Supply an in-memory WorkspaceStore so the cold-start hint is injected.
    // Without a store the workspace feature is considered disabled (the
    // AFK_WORKSPACE_DISABLED toggle removes the store from the manager), and
    // injectWorkspacePreamble is never called — so workspace_publish would not
    // appear in the system prompt.
    const mgr = new SubagentManager({ workspaceStore: new WorkspaceStore() });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', systemPrompt: 'untouched', maxToolUseIterations: 0 },
    });
    const sp = (shared.lastConfig as unknown as Record<string, unknown>)['systemPrompt'] as string;
    // Budget preamble invariant: system prompt starts with the original value.
    expect(sp).toMatch(/^untouched/);
    // Cold-start hint is appended: workspace_publish tool must be mentioned.
    expect(sp).toContain('workspace_publish');
    // No budget disclosure was injected (maxToolUseIterations: 0).
    expect(sp).not.toContain('tool-use rounds');
  });

  // Anti-hang (sibling of the iteration cap): a fork that hits an OAuth
  // usage-limit 429 must FAIL FAST with the classified error, not silently
  // auto-pause and poll for reset (up to 2h in retry-layer.ts) while its
  // parent looks frozen. A fork has no human to wait for — the parent decides
  // what happens next.
  it('defaults autoResumeOnUsageLimit to false on the child config', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect((shared.lastConfig as unknown as Record<string, unknown>)['autoResumeOnUsageLimit']).toBe(false);
  });

  it('preserves an explicit autoResumeOnUsageLimit: true (unattended flows opt back in)', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', autoResumeOnUsageLimit: true },
    });
    expect((shared.lastConfig as unknown as Record<string, unknown>)['autoResumeOnUsageLimit']).toBe(true);
  });

  // Isolation: AFK_MAX_TOOL_USE_ITERATIONS is a TOP-LEVEL-only escape hatch. The
  // fork path (subagent.ts) never reads it — it defaults to
  // SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS (50). Setting the env var must NOT
  // change a fork's default, or the top-level opt-in would silently leak into
  // every subagent and shrink their anti-hang ceiling.
  it('ignores AFK_MAX_TOOL_USE_ITERATIONS on the fork path (subagent default unchanged)', async () => {
    const original = process.env['AFK_MAX_TOOL_USE_ITERATIONS'];
    process.env['AFK_MAX_TOOL_USE_ITERATIONS'] = '3';
    try {
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' }, // omit → should get the SUBAGENT default, not env's 3
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({
          maxToolUseIterations: SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS,
        }),
      );
      // Explicit proof it did NOT pick up the env value.
      expect((shared.lastConfig as unknown as Record<string, unknown>)['maxToolUseIterations']).not.toBe(3);
    } finally {
      if (original !== undefined) process.env['AFK_MAX_TOOL_USE_ITERATIONS'] = original;
      else delete process.env['AFK_MAX_TOOL_USE_ITERATIONS'];
    }
  });

  // Cross-provider credential anti-leak (composition boundary).
  //
  // The agent-tool executor deliberately clears `apiKey`/`baseUrl` for
  // OpenAI-routed children (subagent-executor.ts), but the manager's
  // fallback used to be provider-blind (`config.apiKey || parentApiKey`) and
  // reintroduced the parent's Anthropic credential — which the OpenAI auth
  // resolver then used as its Tier-1 config key (openai-compatible/auth.ts),
  // shipping `sk-ant-…` as a Bearer to an OpenAI-shaped endpoint. These
  // tests exercise the REAL manager (only AgentSession is mocked) so the
  // fallback itself — not a mocked boundary above it — is under test.
  describe('cross-provider credential anti-leak (forkSubagent fallback)', () => {
    it('never hands an Anthropic parent apiKey to an OpenAI-routed child', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({ apiKey: 'sk-ant-oat01-PARENT' });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'leak-check',
        agentType: 'leak-check',
      });
      const cfg = shared.lastConfig as Record<string, unknown>;
      expect(cfg['apiKey']).toBeUndefined();
      expect(cfg['apiKey']).not.toBe('sk-ant-oat01-PARENT');
    });

    it('never hands the parent Anthropic baseUrl to an OpenAI-routed child', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({
        apiKey: 'sk-ant-oat01-PARENT',
        baseUrl: 'http://127.0.0.1:8080',
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'leak-check',
        agentType: 'leak-check',
      });
      const cfg = shared.lastConfig as Record<string, unknown>;
      expect(cfg['baseUrl']).toBeUndefined();
    });

    it('preserves an explicit child apiKey for an OpenAI-routed child (caller wins)', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({ apiKey: 'sk-ant-oat01-PARENT' });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5', apiKey: 'sk-proj-EXPLICIT' },
        idPrefix: 'leak-check',
        agentType: 'leak-check',
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({ apiKey: 'sk-proj-EXPLICIT' }),
      );
    });

    it('lets an OpenAI-shaped parent key flow to an OpenAI-routed child when parentModel marks the parent OpenAI (same-provider inheritance)', async () => {
      // parentModel is what every production manager supplies (chat/bootstrap/
      // telegram/compose all pass it): it makes parentProvider exact so the
      // same-provider inheritance is allowed. Without it, inheritance fails
      // closed — see the #438 test below.
      shared.lastConfig = null;
      const mgr = new SubagentManager({ apiKey: 'sk-proj-PARENT', parentModel: 'gpt-5.5' });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'inherit-check',
        agentType: 'inherit-check',
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({ apiKey: 'sk-proj-PARENT' }),
      );
    });

    it('fails closed when an OpenAI-shaped parent key has no parentModel — no inherit in either direction (#438)', async () => {
      // Without parentModel the manager cannot prove the parent's provider, so a
      // non-sk-ant key is never inherited: this closes the reverse
      // (openai→anthropic) leak AND refuses the same-provider case until
      // parentModel is supplied. Both children below must be credential-less.
      shared.lastConfig = null;
      const mgrOpenAiChild = new SubagentManager({ apiKey: 'sk-proj-PARENT' });
      await mgrOpenAiChild.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'inherit-check',
        agentType: 'inherit-check',
      });
      expect((shared.lastConfig as Record<string, unknown>)['apiKey']).toBeUndefined();

      shared.lastConfig = null;
      const mgrAnthropicChild = new SubagentManager({ apiKey: 'sk-proj-PARENT' });
      await mgrAnthropicChild.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'inherit-check',
        agentType: 'inherit-check',
      });
      expect((shared.lastConfig as Record<string, unknown>)['apiKey']).toBeUndefined();
    });

    it('still inherits the Anthropic parent apiKey + baseUrl for an Anthropic-routed child', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({
        apiKey: 'sk-ant-oat01-PARENT',
        baseUrl: 'http://127.0.0.1:8080',
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'inherit-check',
        agentType: 'inherit-check',
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({
          apiKey: 'sk-ant-oat01-PARENT',
          baseUrl: 'http://127.0.0.1:8080',
        }),
      );
    });

    // Reverse direction: an OpenAI operator session (parentModel routes to
    // openai-compatible, so parentApiKey is an OpenAI key) must NOT hand that
    // key to an Anthropic-routed child. `parentModel` is the provider source of
    // truth; without it the key-shape guard could not catch this.
    it('never hands an OpenAI parent apiKey to an Anthropic-routed child (parentModel gate)', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({ apiKey: 'sk-proj-PARENT', parentModel: 'gpt-5.5' });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'reverse-leak-check',
        agentType: 'reverse-leak-check',
      });
      const cfg = shared.lastConfig as Record<string, unknown>;
      expect(cfg['apiKey']).toBeUndefined();
      expect(cfg['apiKey']).not.toBe('sk-proj-PARENT');
    });

    it('still lets an OpenAI parent apiKey flow to an OpenAI-routed child (same provider, parentModel set)', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({ apiKey: 'sk-proj-PARENT', parentModel: 'gpt-5.5' });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'inherit-check',
        agentType: 'inherit-check',
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({ apiKey: 'sk-proj-PARENT' }),
      );
    });
  });

  // #2844: parentCredential option — key + sourceModel paired atomically
  describe('parentCredential option (#2844)', () => {
    it('parentCredential: Anthropic key + Anthropic sourceModel flows to Anthropic child', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({
        parentCredential: { key: 'sk-ant-oat01-PAIRED', sourceModel: 'claude-sonnet-4-5' },
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'paired-check',
        agentType: 'paired-check',
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({ apiKey: 'sk-ant-oat01-PAIRED' }),
      );
    });

    it('parentCredential: Anthropic key + Anthropic sourceModel does NOT flow to OpenAI child', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({
        parentCredential: { key: 'sk-ant-oat01-PAIRED', sourceModel: 'claude-sonnet-4-5' },
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'paired-leak-check',
        agentType: 'paired-leak-check',
      });
      const cfg = shared.lastConfig as Record<string, unknown>;
      expect(cfg['apiKey']).toBeUndefined();
      expect(cfg['apiKey']).not.toBe('sk-ant-oat01-PAIRED');
    });

    it('parentCredential: OpenAI key + OpenAI sourceModel flows to OpenAI child', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({
        parentCredential: { key: 'sk-proj-PAIRED', sourceModel: 'gpt-5.5' },
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'paired-openai-check',
        agentType: 'paired-openai-check',
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({ apiKey: 'sk-proj-PAIRED' }),
      );
    });

    it('parentCredential: OpenAI key + OpenAI sourceModel does NOT flow to Anthropic child', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({
        parentCredential: { key: 'sk-proj-PAIRED', sourceModel: 'gpt-5.5' },
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'paired-reverse-check',
        agentType: 'paired-reverse-check',
      });
      const cfg = shared.lastConfig as Record<string, unknown>;
      expect(cfg['apiKey']).toBeUndefined();
    });

    it('parentCredential takes precedence over legacy apiKey + parentModel when both supplied', async () => {
      shared.lastConfig = null;
      // Intentionally mismatched legacy options — parentCredential wins
      const mgr = new SubagentManager({
        parentCredential: { key: 'sk-ant-oat01-CRED', sourceModel: 'claude-sonnet-4-5' },
        apiKey: 'sk-proj-LEGACY',
        parentModel: 'gpt-5.5',
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'precedence-check',
        agentType: 'precedence-check',
      });
      // parentCredential's Anthropic key reaches the Anthropic child
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({ apiKey: 'sk-ant-oat01-CRED' }),
      );
    });

    it('parentCredential getter form re-reads key at fork time', async () => {
      shared.lastConfig = null;
      let currentKey = 'sk-ant-oat01-INITIAL';
      const mgr = new SubagentManager({
        parentCredential: { key: () => currentKey, sourceModel: 'claude-sonnet-4-5' },
      });
      // Change the key before forking
      currentKey = 'sk-ant-oat01-REFRESHED';
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'getter-check',
        agentType: 'getter-check',
      });
      expect(shared.lastConfig).toEqual(
        expect.objectContaining({ apiKey: 'sk-ant-oat01-REFRESHED' }),
      );
    });

    it('parentCredential getter returning undefined yields apiKey: undefined on child config', async () => {
      // Regression guard: a getter form `key: () => undefined` must propagate
      // as apiKey: undefined to the child config — not fall through to an
      // unexpected env/keychain read. This verifies the undefined path in
      // the same code branch as the string-getter-form test above.
      shared.lastConfig = null;
      const mgr = new SubagentManager({
        parentCredential: { key: () => undefined, sourceModel: 'claude-sonnet-4-5' },
      });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'undefined-getter-check',
        agentType: 'undefined-getter-check',
      });
      const cfg = shared.lastConfig as Record<string, unknown>;
      // The getter returns undefined; no legacy apiKey is wired; the child must
      // receive apiKey: undefined (the provider reads env/keychain independently).
      expect(cfg['apiKey']).toBeUndefined();
    });
  });

  describe('cross-provider child model coercion (#652)', () => {
    // providerForModel reads AFK_PROVIDER transitively; scrub to a known
    // baseline per-test and restore the ambient value after.
    const savedProvider = process.env['AFK_PROVIDER'];
    beforeEach(() => {
      delete process.env['AFK_PROVIDER'];
    });
    afterEach(() => {
      if (savedProvider === undefined) delete process.env['AFK_PROVIDER'];
      else process.env['AFK_PROVIDER'] = savedProvider;
    });

    it('coerces a Claude-family child onto the parent gpt model under AFK_PROVIDER=openai-compatible', async () => {
      shared.lastConfig = null;
      process.env['AFK_PROVIDER'] = 'openai-compatible';
      const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      let warned = '';
      try {
        const mgr = new SubagentManager({ parentModel: 'gpt-5.5' });
        await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'sonnet' },
          idPrefix: 'coerce-check',
        });
        // Capture BEFORE mockRestore (restore resets mock.calls).
        warned = warn.mock.calls.map((c) => String(c[0])).join('');
      } finally {
        warn.mockRestore();
      }
      // The child that would have hard-errored on the ChatGPT backend now runs
      // the parent's gpt model instead.
      expect((shared.lastConfig as Record<string, unknown>)['model']).toBe('gpt-5.5');
      // The override is observable (not silent).
      expect(warned).toContain('sonnet');
      expect(warned).toContain('gpt-5.5');
    });

    it('does not coerce in a normal Anthropic session (no force)', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({ parentModel: 'gpt-5.5' });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'no-coerce-check',
      });
      expect((shared.lastConfig as Record<string, unknown>)['model']).toBe('sonnet');
    });

    it('leaves a gpt child unchanged under force', async () => {
      shared.lastConfig = null;
      process.env['AFK_PROVIDER'] = 'openai-compatible';
      const mgr = new SubagentManager({ parentModel: 'gpt-5.5' });
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'gpt-5.5' },
        idPrefix: 'gpt-child',
      });
      expect((shared.lastConfig as Record<string, unknown>)['model']).toBe('gpt-5.5');
    });

    // `afk chat --model <id>` path: the credential is paired with the configured
    // DEFAULT model (`getModel()` → bare `medium` tier, Claude when unbound), but
    // the session actually runs <id>. The substitute must be the session model,
    // not the credential's source model.
    it('substitutes the session model, not the credential source model', async () => {
      shared.lastConfig = null;
      process.env['AFK_PROVIDER'] = 'openai-compatible';
      const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        const mgr = new SubagentManager({
          parentCredential: { key: 'k', sourceModel: 'medium' },
          sessionModel: 'gpt-5.5',
        });
        await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'medium' }, idPrefix: 'session-sub', agentType: 'session-sub' });
      } finally {
        warn.mockRestore();
      }
      expect((shared.lastConfig as unknown as Record<string, unknown>)['model']).toBe('gpt-5.5');
    });

    it('still leaves a Claude child alone in a normal Anthropic session when sessionModel is set', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager({ parentCredential: { key: 'k', sourceModel: 'medium' }, sessionModel: 'gpt-5.5' });
      await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' }, idPrefix: 'session-no-force', agentType: 'session-no-force' });
      expect((shared.lastConfig as unknown as Record<string, unknown>)['model']).toBe('sonnet');
    });

    it('does not coerce when the manager has no parentModel (no substitute)', async () => {
      shared.lastConfig = null;
      process.env['AFK_PROVIDER'] = 'openai-compatible';
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'no-parent-model',
      });
      expect((shared.lastConfig as Record<string, unknown>)['model']).toBe('sonnet');
    });
  });

  it('lets explicit child baseUrl override the manager default', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager({ baseUrl: 'http://127.0.0.1:8080' });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'local-qwen-3-6', baseUrl: 'http://other:9000' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ baseUrl: 'http://other:9000' }),
    );
  });

  // Worktree-cwd propagation. When `afk i --worktree` creates a sibling
  // worktree, the interactive bootstrap constructs the root SubagentManager
  // with `cwd: <worktreePath>`. Forked subagents must inherit that cwd so
  // their tool handlers anchor `resolveBase` + `readRoots` to the worktree,
  // not the Node host's `process.cwd()` (which is the parent repo). Without
  // this inheritance, `read_file('src/foo.ts')` inside a subagent silently
  // reads the parent repo's file instead of the worktree's.
  it('inherits cwd from manager when child config omits it', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager({ cwd: '/tmp/wt/feat-x' });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ cwd: '/tmp/wt/feat-x' }),
    );
  });

  it('lets explicit child cwd override the manager default', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager({ cwd: '/tmp/wt/feat-x' });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', cwd: '/tmp/wt/feat-y' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ cwd: '/tmp/wt/feat-y' }),
    );
  });

  it('omits cwd on child when neither manager nor child config set it', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect((shared.lastConfig as unknown as Record<string, unknown>)['cwd']).toBeUndefined();
  });

  // setCwd re-anchors forks mid-session. A born-named `afk -w` worktree is
  // created on turn 1, AFTER the root manager was constructed in the launch
  // dir; without re-anchoring, forked subagents keep inheriting the launch dir.
  it('forkSubagent inherits the updated cwd after setCwd (mid-session re-anchor)', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager({ cwd: '/tmp/launch/dir' });
    mgr.setCwd('/tmp/launch/dir/.afk-worktrees/afk-xyz');
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ cwd: '/tmp/launch/dir/.afk-worktrees/afk-xyz' }),
    );
  });

  // -------------------------------------------------------------------------
  // traceWriter + surface inheritance (witness layer / origin attribution)
  // Mirrors the cwd inheritance tests above: manager-level values propagate
  // into child AgentConfig so farm/DAG workers report the correct trace origin
  // without per-call plumbing.
  // -------------------------------------------------------------------------

  it('inherits traceWriter from manager when child config omits it', async () => {
    shared.lastConfig = null;
    const fakeWriter = { write: vi.fn(), close: vi.fn(), getTracePath: vi.fn() };
    const mgr = new SubagentManager({ traceWriter: fakeWriter as unknown as import('./trace/index.js').TraceWriter });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ traceWriter: fakeWriter }),
    );
  });

  it('lets explicit child traceWriter override the manager default', async () => {
    shared.lastConfig = null;
    const managerWriter = { write: vi.fn(), close: vi.fn(), getTracePath: vi.fn() };
    const childWriter = { write: vi.fn(), close: vi.fn(), getTracePath: vi.fn() };
    const mgr = new SubagentManager({
      traceWriter: managerWriter as unknown as import('./trace/index.js').TraceWriter,
    });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: {
        model: 'sonnet',
        traceWriter: childWriter as unknown as import('./trace/index.js').TraceWriter,
      },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ traceWriter: childWriter }),
    );
  });

  it('omits traceWriter on child when neither manager nor child config set it', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect((shared.lastConfig as unknown as Record<string, unknown>)['traceWriter']).toBeUndefined();
  });

  it('inherits surface from manager when child config omits it', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager({ surface: 'cli' });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ surface: 'cli' }),
    );
  });

  it('lets explicit child surface override the manager default', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager({ surface: 'cli' });
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet', surface: 'daemon' },
    });
    expect(shared.lastConfig).toEqual(
      expect.objectContaining({ surface: 'daemon' }),
    );
  });

  it('omits surface on child when neither manager nor child config set it', async () => {
    shared.lastConfig = null;
    const mgr = new SubagentManager();
    await mgr.forkSubagent({
      parent: { sessionId: 'p' },
      config: { model: 'sonnet' },
    });
    expect((shared.lastConfig as unknown as Record<string, unknown>)['surface']).toBeUndefined();
  });

  it('list() and get() track active handles', async () => {
    const mgr = new SubagentManager();
    const h = await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
    expect(mgr.list()).toHaveLength(1);
    expect(mgr.get(h.id)).toBe(h);
  });

  it('kill() cancels and removes a handle', async () => {
    const mgr = new SubagentManager();
    const h = await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
    const removed = await mgr.kill(h.id);
    expect(removed).toBe(true);
    expect(mgr.list()).toHaveLength(0);
    expect(h.status).toBe('cancelled');
  });

  it('kill() returns false for unknown id', async () => {
    const mgr = new SubagentManager();
    const removed = await mgr.kill('does-not-exist');
    expect(removed).toBe(false);
  });

  it('run() throws when already cancelled', async () => {
    const mgr = new SubagentManager();
    const h = await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
    await h.cancel();
    await expect(h.run('anything')).rejects.toThrow(/cancelled/);
  });

  it('runInBackground delivers result via callback', async () => {
    const mgr = new SubagentManager();
    const h = await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });

    await new Promise<void>((resolve) => {
      h.runInBackground('ping', (result) => {
        expect(result.status).toBe('succeeded');
        expect(result.message?.content).toBe('ok:ping');
        resolve();
      });
    });
  });

  describe('Zod output schemas', () => {
    const fileSchema = z.object({ files_changed: z.array(z.string()) });

    it('returns typed output on schema match (fenced JSON)', async () => {
      const mgr = new SubagentManager();
      const h = await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        outputSchema: fileSchema,
      });
      lastSessionState().replyContent = 'some prose\n\n```json\n{"files_changed": ["a.ts", "b.ts"]}\n```\n';

      const result = await h.runToResult('do the thing');

      expect(result.status).toBe('succeeded');
      expect(result.output).toEqual({ files_changed: ['a.ts', 'b.ts'] });
      expect(result.schemaError).toBeUndefined();
    });

    it('surfaces schemaError when output fails validation', async () => {
      const mgr = new SubagentManager();
      const h = await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        outputSchema: fileSchema,
      });
      lastSessionState().replyContent = 'wrong shape: ```json\n{"files": 3}\n```';

      const result = await h.runToResult('do the thing');

      expect(result.status).toBe('failed');
      expect(result.output).toBeUndefined();
      expect(result.schemaError).toBeDefined();
      expect(result.error?.message).toMatch(/structured output did not match schema/);
    });

    it('skips parsing when no outputSchema is set', async () => {
      const mgr = new SubagentManager();
      const h = await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
      lastSessionState().replyContent = 'totally unstructured';

      const result = await h.runToResult('hi');

      expect(result.status).toBe('succeeded');
      expect(result.output).toBeUndefined();
      expect(result.schemaError).toBeUndefined();
      expect(result.message?.content).toBe('totally unstructured');
    });
  });

  describe('abort graph / transitive cancel', () => {
    it('forks with an abortSignal propagating from the manager root', async () => {
      const mgr = new SubagentManager();
      await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
      const signal = lastSessionAbortSignal();

      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);

      mgr.abortAll('shutdown');
      expect(signal.aborted).toBe(true);
    });

    it('parent abort cascades to a nested (grandchild) manager', async () => {
      const parentMgr = new SubagentManager();
      const child = await parentMgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
      const childSignal = lastSessionAbortSignal();

      // Nested manager wired to the child's signal — simulates grandchild forking
      const nestedMgr = new SubagentManager({ parentAbortSignal: childSignal });
      await nestedMgr.forkSubagent({ parent: { sessionId: child.id }, config: { model: 'sonnet' } });
      const grandchildSignal = lastSessionAbortSignal();

      expect(grandchildSignal.aborted).toBe(false);

      parentMgr.abortAll('parent-shutdown');

      expect(childSignal.aborted).toBe(true);
      expect(grandchildSignal.aborted).toBe(true);
    });

    it('onChildAborted fires when a subagent is externally cancelled', async () => {
      const mgr = new SubagentManager();
      const h = await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
      const listener = vi.fn();
      mgr.onChildAborted(listener);

      await h.cancel();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ childId: h.id, reason: 'cancelled' }),
      );
    });

    it('abortAll does not fire onChildAborted (children are cascades, not externals)', async () => {
      const mgr = new SubagentManager();
      await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
      await mgr.forkSubagent({ parent: { sessionId: 'p' }, config: { model: 'sonnet' } });
      const listener = vi.fn();
      mgr.onChildAborted(listener);

      mgr.abortAll();

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('timeouts', () => {
    it('cancels the controller when a subagent run times out', async () => {
      const mgr = new SubagentManager();
      const h = await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet', timeoutMs: 20 },
      });
      lastSessionState().replyDelayMs = 500;
      const signal = lastSessionAbortSignal();

      await expect(h.run('slow')).rejects.toThrow(/timed out/);
      expect(signal.aborted).toBe(true);
      // Own-budget timeout is a failure of THIS run, not an external teardown:
      // status must be 'failed' so runToResult → registry → notifier injection
      // delivers the timeout error the fork-budget contract promised (PR #596,
      // #465 follow-up). Cascaded (inherited) timeouts differ — see the
      // "cascaded TimeoutError abort" test in handle-streaming.test.ts.
      expect(h.status).toBe('failed');
    });

    // Anti-hang: forks default to a BOUNDED wall-clock budget. The session
    // default (DEFAULT_SESSION_TIMEOUT_MS = 0 = unbounded) is correct for
    // top-level sessions but let a stalled child — provider throttling, a
    // wedged stream, a slow-grinding tool loop — park its parent at
    // `await runToResult` indefinitely (observed in production: 4 parallel
    // children spun 29 minutes under a 429 cascade until manually cancelled).
    it('pins the fork budget defaults (45 min foreground / 60 min background)', () => {
      // Raised 20m → 45m (PR: env-configurable timeout): the 20-min wall
      // guillotined genuinely-working read-only research/review children
      // (e.g. /review's research-agent nesting git-investigator on a large
      // diff). 45m gives headroom over the longest healthy child observed
      // while still guaranteeing every fork terminates. Background is
      // unchanged. The foreground default is now also env-tunable via
      // AFK_SUBAGENT_TIMEOUT_MS (see resolveSubagentTimeoutMs tests below).
      expect(SUBAGENT_DEFAULT_TIMEOUT_MS).toBe(45 * 60_000);
      expect(SUBAGENT_BACKGROUND_TIMEOUT_MS).toBe(60 * 60_000);
    });

    it('applies SUBAGENT_DEFAULT_TIMEOUT_MS when child config omits timeoutMs', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          // no timeoutMs → wall-clock fork default applies. idleTimeoutMs: 0
          // disables the progress-aware idle watchdog for this test so it
          // isolates the WALL-CLOCK bound — otherwise the 8-min idle default
          // would fire first on this silent child (idle-watchdog behavior has
          // its own tests in the "idle watchdog" describe block below).
          config: { model: 'sonnet', idleTimeoutMs: 0 },
        });
        // Child never replies within the budget.
        lastSessionState().replyDelayMs = SUBAGENT_DEFAULT_TIMEOUT_MS + 60_000;
        const signal = lastSessionAbortSignal();

        const run = h.run('slow');
        // Reference the constant so this stays in lockstep with the default
        // (was hardcoded 1200000ms for the 20-min default; now 2700000ms).
        const rejection = expect(run).rejects.toThrow(
          new RegExp(`timed out after ${SUBAGENT_DEFAULT_TIMEOUT_MS}ms`),
        );
        await vi.advanceTimersByTimeAsync(SUBAGENT_DEFAULT_TIMEOUT_MS);
        await rejection;
        expect(signal.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves an explicit timeoutMs of 0 (opt back into unbounded)', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          // timeoutMs: 0 opts the WALL-CLOCK back into unbounded. idleTimeoutMs:
          // 0 likewise disables the idle watchdog so this "runs unbounded and
          // still completes" assertion isn't cut short by the 8-min idle default
          // firing on the silent child.
          config: { model: 'sonnet', timeoutMs: 0, idleTimeoutMs: 0 },
        });
        // Reply lands AFTER the would-be default budget — must still succeed.
        lastSessionState().replyDelayMs = SUBAGENT_DEFAULT_TIMEOUT_MS + 60_000;

        const run = h.run('slow');
        await vi.advanceTimersByTimeAsync(SUBAGENT_DEFAULT_TIMEOUT_MS + 61_000);
        const msg = await run;
        expect(msg.content).toBe('ok:slow');
      } finally {
        vi.useRealTimers();
      }
    });

    // resolveSubagentTimeoutMs is the DEFAULT resolver consulted by the fork
    // site (`config.timeoutMs ?? resolveSubagentTimeoutMs()`). Pure-function
    // contract, mirroring resolveTtfbTimeoutMs: unset/empty/invalid → default,
    // valid finite int >= 0 → that value, 0 → 0 (unbounded).
    describe('resolveSubagentTimeoutMs (AFK_SUBAGENT_TIMEOUT_MS)', () => {
      const KEY = 'AFK_SUBAGENT_TIMEOUT_MS';
      let original: string | undefined;
      beforeEach(() => {
        original = process.env[KEY];
        delete process.env[KEY];
      });
      afterEach(() => {
        if (original !== undefined) process.env[KEY] = original;
        else delete process.env[KEY];
      });

      it('returns SUBAGENT_DEFAULT_TIMEOUT_MS when unset', () => {
        expect(resolveSubagentTimeoutMs()).toBe(SUBAGENT_DEFAULT_TIMEOUT_MS);
      });

      it('returns SUBAGENT_DEFAULT_TIMEOUT_MS when empty / whitespace', () => {
        process.env[KEY] = '';
        expect(resolveSubagentTimeoutMs()).toBe(SUBAGENT_DEFAULT_TIMEOUT_MS);
        process.env[KEY] = '   ';
        expect(resolveSubagentTimeoutMs()).toBe(SUBAGENT_DEFAULT_TIMEOUT_MS);
      });

      it('parses a valid integer', () => {
        process.env[KEY] = '600000';
        expect(resolveSubagentTimeoutMs()).toBe(600_000);
      });

      it('treats 0 as the explicit unbounded escape hatch', () => {
        process.env[KEY] = '0';
        expect(resolveSubagentTimeoutMs()).toBe(0);
      });

      it('falls back to the default on a negative value', () => {
        process.env[KEY] = '-1';
        expect(resolveSubagentTimeoutMs()).toBe(SUBAGENT_DEFAULT_TIMEOUT_MS);
      });

      it('falls back to the default on unparseable garbage', () => {
        process.env[KEY] = 'not-a-number';
        expect(resolveSubagentTimeoutMs()).toBe(SUBAGENT_DEFAULT_TIMEOUT_MS);
      });

      it('keeps the ENV_REGISTRY documented default in lockstep with the constant', () => {
        // Guards against SUBAGENT_DEFAULT_TIMEOUT_MS drifting from the registry
        // `default` string that feeds docs/env-registry.{json,md}. A mismatch
        // means the published default no longer matches the code default.
        const entry = ENV_REGISTRY.find((e) => e.name === 'AFK_SUBAGENT_TIMEOUT_MS');
        expect(entry?.default).toBe(String(SUBAGENT_DEFAULT_TIMEOUT_MS));
      });
    });

    // Fork-site precedence: the env default is consulted ONLY when the caller
    // omits config.timeoutMs. An explicit config.timeoutMs (including 0 and the
    // background SUBAGENT_BACKGROUND_TIMEOUT_MS) still wins via the `??`.
    describe('AFK_SUBAGENT_TIMEOUT_MS at the fork site', () => {
      const KEY = 'AFK_SUBAGENT_TIMEOUT_MS';
      let original: string | undefined;
      beforeEach(() => {
        original = process.env[KEY];
      });
      afterEach(() => {
        if (original !== undefined) process.env[KEY] = original;
        else delete process.env[KEY];
      });

      it('applies the env override as the fork default when config omits timeoutMs', async () => {
        vi.useFakeTimers();
        try {
          process.env[KEY] = '5000'; // 5s — far below the 45m default
          const mgr = new SubagentManager();
          const h = await mgr.forkSubagent({
            parent: { sessionId: 'p' },
            config: { model: 'sonnet' }, // no timeoutMs → env override applies
          });
          // Never replies within the env budget.
          lastSessionState().replyDelayMs = 60_000;
          const signal = lastSessionAbortSignal();

          const run = h.run('slow');
          const rejection = expect(run).rejects.toThrow(/timed out after 5000ms/);
          await vi.advanceTimersByTimeAsync(5000);
          await rejection;
          expect(signal.aborted).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('lets an explicit config.timeoutMs win over the env override', async () => {
        vi.useFakeTimers();
        try {
          process.env[KEY] = '5000'; // env says 5s…
          const mgr = new SubagentManager();
          const h = await mgr.forkSubagent({
            parent: { sessionId: 'p' },
            config: { model: 'sonnet', timeoutMs: 20_000 }, // …explicit 20s wins
          });
          // Reply lands after the env budget but before the explicit one.
          lastSessionState().replyDelayMs = 10_000;

          const run = h.run('slow');
          // Advancing past the env budget (5s) must NOT time out — explicit wins.
          await vi.advanceTimersByTimeAsync(11_000);
          const msg = await run;
          expect(msg.content).toBe('ok:slow');
        } finally {
          vi.useRealTimers();
        }
      });

      it('lets an explicit timeoutMs:0 stay unbounded regardless of the env override', async () => {
        vi.useFakeTimers();
        try {
          process.env[KEY] = '5000'; // small env default…
          const mgr = new SubagentManager();
          const h = await mgr.forkSubagent({
            parent: { sessionId: 'p' },
            // Explicit `0` is the caller's unbounded escape hatch — the env
            // override must not re-cap it: `0 ?? resolveSubagentTimeoutMs()`
            // short-circuits on the explicit value, and withTimeout(0) installs
            // no timer.
            config: { model: 'sonnet', timeoutMs: 0 },
          });
          lastSessionState().replyDelayMs = 60_000;

          const run = h.run('slow');
          await vi.advanceTimersByTimeAsync(61_000);
          const msg = await run;
          expect(msg.content).toBe('ok:slow');
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not let the env override re-cap the background carve-out (SUBAGENT_BACKGROUND_TIMEOUT_MS wins)', async () => {
        // The real background carve-out: the SubagentExecutor stamps
        // config.timeoutMs = SUBAGENT_BACKGROUND_TIMEOUT_MS (60 min) for
        // background dispatches. That explicit value must win over a small
        // AFK_SUBAGENT_TIMEOUT_MS via the fork-site `??`, so a background child
        // is NOT guillotined at the (far smaller) env budget. (Distinct from the
        // explicit-0 case above — background is BOUNDED at 60 min, not unbounded.)
        vi.useFakeTimers();
        try {
          process.env[KEY] = '5000'; // 5s env default — far below the 60-min bg budget
          const mgr = new SubagentManager();
          const h = await mgr.forkSubagent({
            parent: { sessionId: 'p' },
            config: { model: 'sonnet', timeoutMs: SUBAGENT_BACKGROUND_TIMEOUT_MS },
          });
          // Reply lands at 60s — well past the 5s env budget but far inside the
          // 60-min background budget. Had env re-capped, this would abort at 5s.
          lastSessionState().replyDelayMs = 60_000;

          const run = h.run('slow');
          await vi.advanceTimersByTimeAsync(61_000);
          const msg = await run;
          expect(msg.content).toBe('ok:slow');
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  // Progress-aware idle watchdog: fires when a forked child produces no
  // observable OutputEvent for the idle window (default 8 min), DISTINCT from
  // the 45-min blunt wall-clock. On fire it aborts the child controller with an
  // IdleWatchdogError (extends TimeoutError) so the run classifies 'failed'
  // (own-budget) with partial output preserved, reusing the wall-clock path.
  describe('idle watchdog', () => {
    it('pins SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS to 8 minutes', () => {
      // Locked default (spec Decisions §2): 8 min clears the ~363s transient-429
      // blind spot with ~2 min margin while staying 5.6× tighter than the
      // 45-min wall-clock. Guards against drift back toward the floated 5 min
      // before the transient-429 follow-up lands.
      expect(SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS).toBe(8 * 60_000);
    });

    it('aborts a no-progress child with IdleWatchdogError (failed) BEFORE the wall-clock', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          // Small explicit idle window; leave the wall-clock at the 45-min
          // default so the idle bound is provably first-to-fire.
          config: { model: 'sonnet', idleTimeoutMs: 5_000 },
        });
        // Child would eventually reply — but far past both bounds and it emits
        // NOTHING in the meantime, so the idle watchdog fires first.
        lastSessionState().replyDelayMs = SUBAGENT_DEFAULT_TIMEOUT_MS + 60_000;
        const signal = lastSessionAbortSignal();

        const run = h.run('silent');
        const rejection = expect(run).rejects.toBeInstanceOf(IdleWatchdogError);
        // Cross the 5s idle window — well before the 45-min wall-clock.
        await vi.advanceTimersByTimeAsync(5_000);
        await rejection;

        expect(signal.aborted).toBe(true);
        expect(signal.reason).toBeInstanceOf(IdleWatchdogError);
        // Own-budget expiry (idle watchdog is a TimeoutError) → 'failed', not
        // 'cancelled': the classification check in run()'s catch reads the
        // IdleWatchdogError on the signal as this handle's own budget.
        expect(h.status).toBe('failed');
      } finally {
        vi.useRealTimers();
      }
    });

    it('never cuts off a child that keeps streaming within the idle window', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'sonnet', idleTimeoutMs: 5_000 },
        });
        // Emit a content chunk every 4s (< the 5s idle window) for 10 rounds —
        // a total of 40s, far beyond the idle window had it not been reset each
        // time — then a terminal message + done.
        const steps: Array<{ afterMs: number; event: OutputEvent }> = [];
        for (let i = 0; i < 10; i++) steps.push({ afterMs: 4_000, event: contentChunk(`d${i}`) });
        steps.push({ afterMs: 4_000, event: assistantMessage('final answer') });
        steps.push({ afterMs: 0, event: { type: 'done' } });
        lastSessionState().streamEvents = streamWithGaps(steps);

        const run = h.run('busy');
        await vi.advanceTimersByTimeAsync(60_000);
        const msg = await run;

        expect(msg.content).toBe('final answer');
        expect(h.status).toBe('succeeded');
      } finally {
        vi.useRealTimers();
      }
    });

    it('never cuts off a child running a long silent tool (in-flight tool is a bounded wait)', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'sonnet', idleTimeoutMs: 5_000 },
        });
        // The child streams a bit, STARTS a tool, then the provider stream goes
        // silent for 30s while the tool runs (6× the 5s idle window — e.g. a
        // long `bash`/test command or a nested `agent` turn), then the result
        // arrives and the child answers. The watchdog must treat the in-flight
        // tool as a bounded wait and NOT idle-fire. Regression guard for the
        // codex P2: without the suspend this 30s silent tool trips the idle bound.
        lastSessionState().streamEvents = streamWithGaps([
          { afterMs: 1_000, event: contentChunk('starting') },
          {
            afterMs: 1_000,
            event: {
              type: 'chunk',
              chunk: { type: 'tool_use_detail', toolUseId: 't1', toolName: 'bash', toolInput: 'pnpm test' },
            },
          },
          // 30s of legitimate tool-execution silence — well past the idle window.
          {
            afterMs: 30_000,
            event: { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 't1', content: 'ok' } },
          },
          { afterMs: 1_000, event: assistantMessage('tool answer') },
          { afterMs: 0, event: { type: 'done' } },
        ]);

        const run = h.run('long tool');
        await vi.advanceTimersByTimeAsync(40_000);
        const msg = await run;

        expect(msg.content).toBe('tool answer');
        expect(h.status).toBe('succeeded');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not fire during an OAuth paused→resumed park, then completes', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'sonnet', idleTimeoutMs: 5_000 },
        });
        // paused parks for 30s (>> the 5s idle window). While parked the
        // watchdog must NOT fire; resumed collapses back; then a quick answer.
        const resetsAt = new Date(Date.now() + 30_000);
        lastSessionState().streamEvents = streamWithGaps([
          { afterMs: 1_000, event: { type: 'paused', reason: 'usage-limit', resetsAt } },
          // 30s of legitimate park silence — well past the 5s idle window.
          { afterMs: 30_000, event: { type: 'resumed', hotSwapped: false } },
          { afterMs: 1_000, event: assistantMessage('resumed answer') },
          { afterMs: 0, event: { type: 'done' } },
        ]);

        const run = h.run('parked');
        await vi.advanceTimersByTimeAsync(40_000);
        const msg = await run;

        expect(msg.content).toBe('resumed answer');
        expect(h.status).toBe('succeeded');
      } finally {
        vi.useRealTimers();
      }
    });

    it('populates partialOutput when it fires after streaming some content', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'sonnet', idleTimeoutMs: 5_000 },
        });
        // Stream two content chunks, then go silent forever — the watchdog fires
        // and the accumulated text must survive as partialOutput.
        lastSessionState().streamEvents = streamWithGaps([
          { afterMs: 1_000, event: contentChunk('partial ') },
          { afterMs: 1_000, event: contentChunk('findings') },
          // Never yields again; a long trailing gap lets the idle window elapse.
          { afterMs: 60_000, event: { type: 'done' } },
        ]);

        const result = h.runToResult('half');
        await vi.advanceTimersByTimeAsync(10_000);
        const res = await result;

        expect(res.status).toBe('failed');
        expect(res.error).toBeInstanceOf(IdleWatchdogError);
        expect(res.partialOutput).toBe('partial findings');
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves an explicit idleTimeoutMs of 0 (watchdog disabled; wall-clock still applies)', async () => {
      vi.useFakeTimers();
      try {
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          // Watchdog off; give a small wall-clock so the test terminates.
          config: { model: 'sonnet', idleTimeoutMs: 0, timeoutMs: 30_000 },
        });
        // Child stays silent for 20s (> any idle window) then replies — must
        // NOT be idle-fired; it completes because 20s < the 30s wall-clock.
        lastSessionState().replyDelayMs = 20_000;

        const run = h.run('silent-but-allowed');
        await vi.advanceTimersByTimeAsync(21_000);
        const msg = await run;

        expect(msg.content).toBe('ok:silent-but-allowed');
        expect(h.status).toBe('succeeded');
      } finally {
        vi.useRealTimers();
      }
    });

    it('applies the env override (AFK_SUBAGENT_IDLE_TIMEOUT_MS) as the fork default', async () => {
      const KEY = 'AFK_SUBAGENT_IDLE_TIMEOUT_MS';
      const original = process.env[KEY];
      vi.useFakeTimers();
      try {
        process.env[KEY] = '3000'; // 3s — far below the 8-min default
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'sonnet' }, // no idleTimeoutMs → env override applies
        });
        lastSessionState().replyDelayMs = SUBAGENT_DEFAULT_TIMEOUT_MS + 60_000;
        const signal = lastSessionAbortSignal();

        const run = h.run('silent');
        const rejection = expect(run).rejects.toBeInstanceOf(IdleWatchdogError);
        await vi.advanceTimersByTimeAsync(3_000);
        await rejection;
        expect(signal.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
        if (original !== undefined) process.env[KEY] = original;
        else delete process.env[KEY];
      }
    });

    it('lets an explicit config.idleTimeoutMs win over the env override', async () => {
      const KEY = 'AFK_SUBAGENT_IDLE_TIMEOUT_MS';
      const original = process.env[KEY];
      vi.useFakeTimers();
      try {
        process.env[KEY] = '3000'; // env says 3s…
        const mgr = new SubagentManager();
        const h = await mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'sonnet', idleTimeoutMs: 10_000 }, // …explicit 10s wins
        });
        // Child streams a chunk at 5s (past the 3s env window, inside the 10s
        // explicit one) then finishes — proving the explicit value governs.
        lastSessionState().streamEvents = streamWithGaps([
          { afterMs: 5_000, event: assistantMessage('explicit wins') },
          { afterMs: 0, event: { type: 'done' } },
        ]);

        const run = h.run('slow-first-event');
        await vi.advanceTimersByTimeAsync(6_000);
        const msg = await run;
        expect(msg.content).toBe('explicit wins');
        expect(h.status).toBe('succeeded');
      } finally {
        vi.useRealTimers();
        if (original !== undefined) process.env[KEY] = original;
        else delete process.env[KEY];
      }
    });

    // resolveSubagentIdleTimeoutMs is the DEFAULT resolver consulted by the fork
    // site (`config.idleTimeoutMs ?? resolveSubagentIdleTimeoutMs()`). Pure
    // function, mirroring resolveSubagentTimeoutMs byte-for-byte: unset/empty/
    // invalid → default, valid finite int >= 0 → that value, 0 → 0 (disabled).
    describe('resolveSubagentIdleTimeoutMs (AFK_SUBAGENT_IDLE_TIMEOUT_MS)', () => {
      const KEY = 'AFK_SUBAGENT_IDLE_TIMEOUT_MS';
      let original: string | undefined;
      beforeEach(() => {
        original = process.env[KEY];
        delete process.env[KEY];
      });
      afterEach(() => {
        if (original !== undefined) process.env[KEY] = original;
        else delete process.env[KEY];
      });

      it('returns SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS when unset', () => {
        expect(resolveSubagentIdleTimeoutMs()).toBe(SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS);
      });

      it('returns SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS when empty / whitespace', () => {
        process.env[KEY] = '';
        expect(resolveSubagentIdleTimeoutMs()).toBe(SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS);
        process.env[KEY] = '   ';
        expect(resolveSubagentIdleTimeoutMs()).toBe(SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS);
      });

      it('parses a valid integer', () => {
        process.env[KEY] = '300000';
        expect(resolveSubagentIdleTimeoutMs()).toBe(300_000);
      });

      it('treats 0 as the explicit disable escape hatch', () => {
        process.env[KEY] = '0';
        expect(resolveSubagentIdleTimeoutMs()).toBe(0);
      });

      it('falls back to the default on a negative value', () => {
        process.env[KEY] = '-1';
        expect(resolveSubagentIdleTimeoutMs()).toBe(SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS);
      });

      it('falls back to the default on unparseable garbage', () => {
        process.env[KEY] = 'not-a-number';
        expect(resolveSubagentIdleTimeoutMs()).toBe(SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS);
      });

      it('keeps the ENV_REGISTRY documented default in lockstep with the constant', () => {
        // Guards against SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS drifting from the
        // registry `default` string that feeds docs/env-registry.{json,md}.
        const entry = ENV_REGISTRY.find((e) => e.name === 'AFK_SUBAGENT_IDLE_TIMEOUT_MS');
        expect(entry?.default).toBe(String(SUBAGENT_DEFAULT_IDLE_TIMEOUT_MS));
      });
    });
  });

  // External constraint: a forked sub-agent has no human relationship of its
  // own, so every fork is non-interactive by default — DENY_ELICITATION is
  // installed on the child config so the SDK auto-declines MCP elicitations
  // instead of routing them to the operator. A caller opts a fork back in with
  // denyElicitations: false (then the parent's handler, if any, propagates).
  describe('denyElicitations / DENY_ELICITATION', () => {
    it('DENY_ELICITATION resolves to { action: "decline" } regardless of input', async () => {
      const { DENY_ELICITATION } = await import('./subagent.js');
      const ac = new AbortController();
      const result = await DENY_ELICITATION(
        { type: 'permission', message: 'any' } as any,
        { signal: ac.signal },
      );
      expect(result).toEqual({ action: 'decline' });
    });

    it('denyElicitations: true installs DENY_ELICITATION on childConfig.onElicitation', async () => {
      const { DENY_ELICITATION } = await import('./subagent.js');
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        denyElicitations: true,
      });
      expect(shared.lastConfig?.onElicitation).toBe(DENY_ELICITATION);
    });

    it('denyElicitations: false (explicit opt-out) leaves onElicitation untouched', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        denyElicitations: false,
      });
      // Explicit opt-out: no DENY_ELICITATION installed. No handler on the
      // parent config → child receives none.
      expect(shared.lastConfig?.onElicitation).toBeUndefined();
    });

    it('denyElicitations: true overrides a parent-provided onElicitation handler', async () => {
      const { DENY_ELICITATION } = await import('./subagent.js');
      const parentHandler = vi.fn();
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet', onElicitation: parentHandler as any },
        denyElicitations: true,
      });
      // Override wins — bg children never route elicitations through a
      // parent-supplied handler, since the parent itself may not have
      // a live surface.
      expect(shared.lastConfig?.onElicitation).toBe(DENY_ELICITATION);
    });

    it('denyElicitations omitted: DENY_ELICITATION installed by default (overrides parent handler)', async () => {
      const { DENY_ELICITATION } = await import('./subagent.js');
      const parentHandler = vi.fn();
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet', onElicitation: parentHandler as any },
        // denyElicitations omitted — forks now default to non-interactive, so
        // DENY_ELICITATION is installed unless the caller opts out with false.
      });
      // Default-deny: a fork is non-interactive by default, so even a
      // parent-provided handler is overridden. The parent owns the operator
      // relationship; the sub-agent reports findings back rather than eliciting.
      expect(shared.lastConfig?.onElicitation).toBe(DENY_ELICITATION);
    });

    it('denyElicitations: false (opt-out) lets a parent onElicitation propagate to the child', async () => {
      const parentHandler = vi.fn();
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet', onElicitation: parentHandler as any },
        denyElicitations: false,
      });
      // Explicit opt-out preserves transitive inheritance via the
      // ...options.config spread (e.g. a parent that itself has a live surface).
      expect(shared.lastConfig?.onElicitation).toBe(parentHandler);
    });

    it('forked sub-agents are non-interactive by default (isNonInteractive omitted → true)', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
      });
      // The provider strips `ask_question` from a non-interactive toolset, so a
      // fork cannot prompt the operator via that tool either.
      expect(shared.lastConfig?.isNonInteractive).toBe(true);
    });

    it('isNonInteractive: false on the fork config is respected (caller opt-in to interactive)', async () => {
      shared.lastConfig = null;
      const mgr = new SubagentManager();
      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet', isNonInteractive: false },
      });
      expect(shared.lastConfig?.isNonInteractive).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // [R4] AbortGraph node cleanup on AgentSession constructor failure
  // ---------------------------------------------------------------------------
  //
  // External constraint: AbortGraph nodes registered before child construction
  // must be released if construction fails — otherwise graph accumulates orphan
  // nodes across forge/farm runs that retry on misconfigured models.
  describe('[R4] AbortGraph cleanup when AgentSession constructor throws', () => {
    it('forkSubagent disposes the AbortGraph node when AgentSession constructor throws', async () => {
      // Track every register/dispose call on AbortGraph instances so we can
      // verify that any id registered before the throwing construction is also
      // disposed (i.e. no orphan node remains after a failed fork).
      const { AbortGraph: AG } = await import('./abort-graph.js');
      const registered: string[] = [];
      const disposed: string[] = [];

      const origRegister = AG.prototype.register;
      const origDispose = AG.prototype.dispose;

      vi.spyOn(AG.prototype, 'register').mockImplementation(function (
        this: InstanceType<typeof AG>,
        id: string,
        controller: AbortController,
      ) {
        registered.push(id);
        return origRegister.call(this, id, controller);
      });

      vi.spyOn(AG.prototype, 'dispose').mockImplementation(function (
        this: InstanceType<typeof AG>,
        id: string,
      ) {
        disposed.push(id);
        return origDispose.call(this, id);
      });

      // Capture the manager's AbortGraph instance so we can probe parent→child
      // links after the failed fork.
      let capturedGraph: InstanceType<typeof AG> | undefined;
      const origLinkChild = AG.prototype.linkChild;
      vi.spyOn(AG.prototype, 'linkChild').mockImplementation(function (
        this: InstanceType<typeof AG>,
        parentId: string,
        childId: string,
      ) {
        capturedGraph = this;
        return origLinkChild.call(this, parentId, childId);
      });

      // Arm the module-level mock: next AgentSession construction will throw.
      shared.throwOnNextConstruction = true;

      const mgr = new SubagentManager();

      // forkSubagent must reject (construction failed).
      await expect(
        mgr.forkSubagent({
          parent: { sessionId: 'p' },
          config: { model: 'invalid-model-that-triggers-sync-throw' },
          idPrefix: 'r4-orphan',
        }),
      ).rejects.toThrow('simulated AgentSession constructor failure');

      // Post-condition [R4]: the child id that was registered in the AbortGraph
      // before construction was attempted must have been disposed — no orphan
      // node survives a failed fork.
      //
      // registered contains: rootId (from SubagentManager ctor) + childId (from forkSubagent).
      // disposed must contain the childId (not the rootId, which is still live).
      const childIds = registered.filter((id) => id.startsWith('r4-orphan'));
      expect(childIds).toHaveLength(1);
      const childId = childIds[0]!;
      expect(disposed).toContain(childId);

      // Manager's active map must also be empty — no stale handle.
      expect(mgr.list()).toHaveLength(0);

      // Post-condition [R4 — link cleanup]: dispose must also remove the
      // parent→child edge, not just the child node. Without this guard, a
      // ghost link persists and a later abort on the root would try to
      // cascade to a non-existent child.
      expect(capturedGraph).toBeDefined();
      const rootIds = registered.filter((id) => !id.startsWith('r4-orphan'));
      expect(rootIds).toHaveLength(1);
      const rootId = rootIds[0]!;
      expect(capturedGraph!.childrenOf(rootId)).not.toContain(childId);

      vi.restoreAllMocks();
    });

    it('forkSubagent does NOT dispose a node on successful construction', async () => {
      // Regression guard: the try/catch must not call dispose on the happy path.
      const { AbortGraph: AG } = await import('./abort-graph.js');
      const disposed: string[] = [];
      const origDispose = AG.prototype.dispose;

      vi.spyOn(AG.prototype, 'dispose').mockImplementation(function (
        this: InstanceType<typeof AG>,
        id: string,
      ) {
        disposed.push(id);
        return origDispose.call(this, id);
      });

      const mgr = new SubagentManager();
      const handle = await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' },
        idPrefix: 'r4-success',
      });

      // On success, the child node must still be live (dispose not called yet).
      expect(disposed.some((id) => id === handle.id)).toBe(false);

      // Cleanup: kill removes it, dispose fires then.
      await mgr.kill(handle.id);
      expect(disposed.some((id) => id === handle.id)).toBe(true);

      vi.restoreAllMocks();
    });
  });

  // -------------------------------------------------------------------------
  // History: #3794 advisory found that unconfinement fork inheritance through
  // SubagentManager was not exercised — provider-query-setup.cwd.test.ts:78-92
  // covered the query dispatcher path but not forkSubagent itself. #4501 adds
  // this describe block to close that gap.
  //
  // An unconfined SubagentManager (no `cwd`, no `parentReadRoots`) must:
  //   1. Report { parentReadRoots: undefined, parentCwd: undefined } from
  //      getReadScopeInputs() — the canonical "unconfined" signal.
  //   2. When forking a child that has an explicit `cwd`, propagate a read-open
  //      root ([readOpenRootFor(childCwd)]) into the child's AgentConfig so the
  //      child is NOT silently re-confined to its own cwd.
  //   3. When forking a child with no explicit `cwd`, leave readRoots unset
  //      (the child is already unconfined because its resolveBase is undefined).
  // -------------------------------------------------------------------------
  describe('unconfinement fork inheritance (#4501)', () => {
    it('getReadScopeInputs returns both fields undefined for an unconfined manager', () => {
      // A manager constructed with no cwd and no parentReadRoots is the
      // canonical representation of an unconfined parent session. The
      // getReadScopeInputs() contract is what executeOnce, skill-executor and
      // compose-executor use to decide how to seed a grandchild manager.
      const mgr = new SubagentManager();
      const scope = mgr.getReadScopeInputs();
      expect(scope.parentReadRoots).toBeUndefined();
      expect(scope.parentCwd).toBeUndefined();
    });

    it('forkSubagent propagates a read-open root when unconfined parent forks a child with explicit cwd', async () => {
      // Regression guard for the SubagentManager code path:
      // computeInheritedReadRoots({ parentReadRoots: undefined, parentCwd: undefined, childCwd })
      // must return [readOpenRootFor(childCwd)] so the child is read-open, not
      // silently confined to its own cwd.
      shared.lastConfig = null;
      const childCwd = '/tmp/wt/unconfined-child';
      const mgr = new SubagentManager(); // unconfined: no cwd, no parentReadRoots

      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet', cwd: childCwd },
        agentType: 'unconfinement-check',
      });

      const cfg = shared.lastConfig as unknown as Record<string, unknown>;
      // The child's readRoots must be the read-open root, not just [childCwd].
      expect(cfg['readRoots']).toEqual([readOpenRootFor(childCwd)]);
    });

    it('forkSubagent leaves readRoots unset when unconfined parent forks a child with no cwd', async () => {
      // A child with no cwd is already unconfined (resolveBase undefined →
      // containment bypassed entirely). computeInheritedReadRoots returns
      // undefined in this case, so readRoots must not be set on the config.
      shared.lastConfig = null;
      const mgr = new SubagentManager(); // unconfined: no cwd, no parentReadRoots

      await mgr.forkSubagent({
        parent: { sessionId: 'p' },
        config: { model: 'sonnet' }, // no cwd
        agentType: 'unconfinement-check',
      });

      const cfg = shared.lastConfig as unknown as Record<string, unknown>;
      expect(cfg['readRoots']).toBeUndefined();
    });

    it('getReadScopeInputs reflects the manager cwd when constructed with one', () => {
      // Contrast: a confined manager (has parentCwd) must expose it in
      // getReadScopeInputs so callers can derive a properly-confined child scope.
      const mgr = new SubagentManager({ cwd: '/repo/main' });
      const scope = mgr.getReadScopeInputs();
      expect(scope.parentReadRoots).toBeUndefined();
      expect(scope.parentCwd).toBe('/repo/main');
    });
  });
});
