/**
 * Direct unit tests for `buildChildConfig` — child AgentConfig construction +
 * nesting/depth wiring.
 *
 * Follow-up to #443. `buildChildConfig` depends on manager/provider/credential
 * resolution, but its DETERMINISTIC behavior is unit-testable by:
 *   - injecting `resolveApiKeyForModel` (a first-class parameter) so the live
 *     keychain/credential resolver is never touched;
 *   - passing stub `createChildExecutor` / `childProviderFactory` callbacks.
 *
 * Scope (intentionally narrow — model/credential anti-leak and depth-2 cwd
 * propagation are already covered transitively in `subagent-executor.test.ts`):
 *   1. turn-budget resolution (explicit vs. named-agent frontmatter vs. default)
 *   2. depth wiring (`depth + 1`, `maxDepth`) into the child config
 *   3. systemPrompt selection (named-agent body vs. scoped worker prompt)
 *   4. named-agent tool-access intersection (fail-closed narrowing against a cage)
 *   5. cwd threading + omission
 *   6. model resolution legs (named fixed / named `inherit` / unnamed fallback)
 *   7. nesting skip at maxDepth (no childManager)
 *   8. restricted-provider fallback at the depth cap
 *
 * Deferred (covered transitively, not re-implemented here): the full
 * cross-provider credential anti-leak matrix and depth-2+ childManager cwd
 * inheritance — see `subagent-executor.test.ts` `resolveApiKeyForModel` and
 * `parentId attribution` describe blocks.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildChildConfig, type BuildChildConfigArgs } from './child-config.js';
import { UNNAMED_SUBAGENT_WORKER_PROMPT } from '../system-prompt.js';
import { SUBAGENT_HANDOFF_CONTRACT } from '../../subagent-contract.js';
import { TOOL_SYSTEM_PROMPT_BASE, WORKER_OPERATOR_CONFIG_HEADER } from '../system-prompt.js';
import { InMemoryTraceWriter } from '../../trace/writer.js';
import type { AgentInput } from './input-parse.js';
import { buildInitialState } from '../../session/session-setup.js';
import { pathContainmentBypassed } from '../../permission-policy.js';
import { DEFAULT_CLI_PERMISSION_MODE } from '../../../cli/config/types.js';
import type { RegisteredAgent } from '../../agents/index.js';
import type { ModelProvider } from '../../provider.js';
import type { SubagentExecutor, SubagentExecutorContext } from '../subagent-executor.js';
import { builtinAgents } from '../../agents/builtins.js';

/** A parsed AgentInput with the fields buildChildConfig reads. */
function parsed(overrides?: Partial<AgentInput>): AgentInput {
  return {
    prompt: 'do the thing',
    max_turns: 10,
    max_turns_explicit: false,
    max_tool_use_iterations: 0,
    max_tool_use_iterations_explicit: false,
    id_prefix: 'agent-tool',
    mode: 'foreground',
    ...overrides,
  };
}

/** A registered named agent with a definition. */
function namedAgent(
  definition: Partial<RegisteredAgent['definition']>,
  extra?: Partial<RegisteredAgent>,
): RegisteredAgent {
  return {
    name: 'test-agent',
    source: 'user',
    definition: {
      description: 'a test agent',
      prompt: 'You are a test agent.',
      ...definition,
    },
    ...extra,
  };
}

/** A stub child executor — buildChildConfig only stores the reference. */
function stubChildExecutor(): SubagentExecutor {
  return {} as unknown as SubagentExecutor;
}

/**
 * Base args. `resolveApiKeyForModel` is injected so the live credential
 * resolver is never called; `createChildExecutor` is a no-op stub.
 */
function baseArgs(overrides?: Partial<BuildChildConfigArgs>): BuildChildConfigArgs {
  const signal = new AbortController().signal;
  return {
    parsed: parsed(),
    namedAgent: undefined,
    depth: 0,
    maxDepth: 3,
    currentCwd: undefined,
    signal,
    defaultConfig: {
      apiKey: 'parent-anthropic-key',
      systemPrompt: 'parent base prompt',
      baseUrl: undefined,
      openaiBaseUrl: undefined,
      xaiBaseUrl: undefined,
    },
    resolveApiKeyForModel: vi.fn((_m: string) => 'child-resolved-key'),
    createChildExecutor: vi.fn((_ctx: SubagentExecutorContext) => stubChildExecutor()),
    defaultSubagentModel: 'sonnet',
    ...overrides,
  };
}

describe('buildChildConfig', () => {
  it('copies the configured xAI endpoint into the spawned child config', () => {
    const { childConfig } = buildChildConfig(
      baseArgs({ defaultConfig: { ...baseArgs().defaultConfig, xaiBaseUrl: 'https://xai.test/v1' } }),
    );
    expect(childConfig.xaiBaseUrl).toBe('https://xai.test/v1');
  });

  describe('turn budget (effectiveMaxTurns)', () => {
    it('uses the parse-time default when no named agent and not explicit', () => {
      const { childConfig } = buildChildConfig(baseArgs({ parsed: parsed({ max_turns: 10 }) }));
      expect(childConfig.maxTurns).toBe(10);
    });

    it('uses an explicit per-call max_turns even when a named agent has maxTurns', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          parsed: parsed({ max_turns: 7, max_turns_explicit: true }),
          namedAgent: namedAgent({ maxTurns: 30 }),
        }),
      );
      expect(childConfig.maxTurns).toBe(7);
    });

    it("uses a named agent's maxTurns frontmatter when max_turns is not explicit", () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          parsed: parsed({ max_turns: 10, max_turns_explicit: false }),
          namedAgent: namedAgent({ maxTurns: 30 }),
        }),
      );
      expect(childConfig.maxTurns).toBe(30);
    });

    it('preserves a named agent maxTurns above the former cap unchanged (999 stays 999)', () => {
      // #448 removed the old upper clamp — effectiveMaxTurns floors to ≥1 but
      // imposes no ceiling (child-config.ts effectiveMaxTurns).
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ maxTurns: 999 }) }),
      );
      expect(childConfig.maxTurns).toBe(999);
    });

    it('clamps a named agent maxTurns below 1 up to 1', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ maxTurns: 0 }) }),
      );
      expect(childConfig.maxTurns).toBe(1);
    });

    it('floors a fractional named agent maxTurns', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ maxTurns: 12.9 }) }),
      );
      expect(childConfig.maxTurns).toBe(12);
    });
  });

  describe('depth wiring', () => {
    it('sets childConfig.depth to depth + 1', () => {
      const { childConfig } = buildChildConfig(baseArgs({ depth: 2, maxDepth: 5 }));
      expect(childConfig.depth).toBe(3);
    });

    it('propagates maxDepth to the child config', () => {
      const { childConfig } = buildChildConfig(baseArgs({ depth: 0, maxDepth: 5 }));
      expect(childConfig.maxDepth).toBe(5);
    });
  });

  describe('childWriteCapable (isolation gating)', () => {
    it('is true for an unrestricted dispatch (no cage → full write surface)', () => {
      const { childWriteCapable } = buildChildConfig(baseArgs());
      expect(childWriteCapable).toBe(true);
    });

    it('is false for a read-only cage (no write/edit, no bash)', () => {
      const { childWriteCapable } = buildChildConfig(
        baseArgs({ allowedTools: ['read_file', 'grep', 'glob', 'web_scrape'] }),
      );
      expect(childWriteCapable).toBe(false);
    });

    it('is false when bash is allowed but read-only', () => {
      const { childWriteCapable } = buildChildConfig(
        baseArgs({ allowedTools: ['read_file', 'grep', 'bash'], readOnlyBash: true }),
      );
      expect(childWriteCapable).toBe(false);
    });

    it('is true when the cage includes write_file', () => {
      const { childWriteCapable } = buildChildConfig(
        baseArgs({ allowedTools: ['read_file', 'write_file'] }),
      );
      expect(childWriteCapable).toBe(true);
    });

    it('is true when the cage includes mutating (non-read-only) bash', () => {
      const { childWriteCapable } = buildChildConfig(
        baseArgs({ allowedTools: ['read_file', 'bash'] }),
      );
      expect(childWriteCapable).toBe(true);
    });
  });

  describe('childSideEffectFree (stream-cut retry gating)', () => {
    it('is true only for an explicitly pure-read cage', () => {
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({ allowedTools: ['read_file', 'grep', 'config_get'] }),
      );
      expect(childSideEffectFree).toBe(true);
    });

    it.each(['send_telegram', 'config_set', 'create_schedule', 'browser_act', 'bash'])(
      'is false when the cage grants side-effecting tool %s',
      (tool) => {
        const { childSideEffectFree } = buildChildConfig(
          baseArgs({ allowedTools: ['read_file', tool] }),
        );
        expect(childSideEffectFree).toBe(false);
      },
    );

    it('never treats best-effort read-only bash as replay-safe', () => {
      expect(buildChildConfig(
        baseArgs({ allowedTools: ['read_file', 'bash'], readOnlyBash: true }),
      ).childSideEffectFree).toBe(false);
    });

    it('treats the real research-agent surface as replay-safe', () => {
      const realResearchAgent = builtinAgents().get('research-agent');
      expect(realResearchAgent).toBeDefined();
      // Registry required: research-agent's `Agent(git-investigator)` scope is
      // now RESOLVED, not merely counted, so the leaf's own surface is checked.
      expect(
        buildChildConfig(
          baseArgs({ namedAgent: realResearchAgent, agentRegistry: builtinAgents() }),
        ).childSideEffectFree,
      ).toBe(true);
    });

    // Invariant: scoping alone must never authorize a replay. `general-purpose`
    // is inherit-all (write_file/edit_file/bash) and, at top level, the
    // grandchild is UNCAGED — child-config forwards the absent cage and
    // nesting.ts falls back to CHILD_ALLOWED_TOOLS. A scoped grant naming it
    // therefore has to fail closed exactly like a bare `Agent` token does.
    it('is false for a SCOPED grant naming a write-capable type (Agent(general-purpose))', () => {
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ tools: ['read_file', 'Agent(general-purpose)'] }),
          agentRegistry: builtinAgents(),
        }),
      );
      expect(childSideEffectFree).toBe(false);
    });

    it('is false for a scoped grant naming an unresolvable type', () => {
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ tools: ['read_file', 'Agent(no-such-agent)'] }),
          agentRegistry: builtinAgents(),
        }),
      );
      expect(childSideEffectFree).toBe(false);
    });

    it('is false for a scoped grant when no registry is wired to resolve it', () => {
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ tools: ['read_file', 'Agent(git-investigator)'] }) }),
      );
      expect(childSideEffectFree).toBe(false);
    });

    // Invariant: `agent` is the one member of STREAM_CUT_RETRY_SAFE_TOOLS whose
    // reach is transitive, so membership alone must never authorize a replay.
    // A bare `Agent` token resolves to `nestedAgentTypes: undefined` =
    // UNRESTRICTED nesting (agents/resolve.ts extractNestedAgentScope), which
    // leaves `nestedAgentAllowlist` unset and lets the executor dispatch
    // `general-purpose` — inherit-all, write_file/edit_file/bash — as a
    // grandchild. Replaying the prompt would re-fire those writes.
    it('is false for an UNSCOPED nested-agent grant (bare Agent token)', () => {
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ tools: ['read_file', 'Agent'] }) }),
      );
      expect(childSideEffectFree).toBe(false);
    });

    it('is false when a cage grants nested dispatch with no scoping resolvable', () => {
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({ allowedTools: ['read_file', 'agent'] }),
      );
      expect(childSideEffectFree).toBe(false);
    });

    it('stays true for a SCOPED nested-agent grant naming a read-only leaf', () => {
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ tools: ['read_file', 'Agent(git-investigator)'] }),
          agentRegistry: builtinAgents(),
        }),
      );
      expect(childSideEffectFree).toBe(true);
    });

    it('stays true for an explicit deny-all nested grant (Agent())', () => {
      // `Agent()` → nestedAgentTypes: [] — dispatch tool granted, zero types
      // permitted, so no grandchild is reachable and replay stays safe.
      const { childSideEffectFree } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ tools: ['read_file', 'Agent()'] }) }),
      );
      expect(childSideEffectFree).toBe(true);
    });
  });

  describe('systemPrompt selection', () => {
    it('uses the scoped worker prompt (not the parent base) for an unnamed dispatch', () => {
      const { childConfig } = buildChildConfig(baseArgs({ namedAgent: undefined }));
      // Unnamed dispatch receives the lean worker prompt — TOOL_SYSTEM_PROMPT_BASE
      // + SUBAGENT_HANDOFF_CONTRACT — regardless of what the parent base prompt
      // contains. The coordinator-framed parent base (~54 KB) is not forwarded
      // to worker children (see UNNAMED_SUBAGENT_WORKER_PROMPT in system-prompt.ts).
      expect(childConfig.systemPrompt).toBe(UNNAMED_SUBAGENT_WORKER_PROMPT);
      expect(childConfig.systemPrompt).toContain(TOOL_SYSTEM_PROMPT_BASE);
      expect(childConfig.systemPrompt).toContain(SUBAGENT_HANDOFF_CONTRACT);
      // Must NOT contain the parent base prompt text.
      expect(childConfig.systemPrompt).not.toMatch(/^parent base prompt/);
    });

    it('uses the same worker prompt even when there is no parent base prompt', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: undefined,
          defaultConfig: {
            apiKey: 'parent-anthropic-key',
            systemPrompt: undefined,
            baseUrl: undefined,
            openaiBaseUrl: undefined,
            xaiBaseUrl: undefined,
          },
        }),
      );
      // No parent base prompt → still uses UNNAMED_SUBAGENT_WORKER_PROMPT,
      // not the old fallback of SUBAGENT_HANDOFF_CONTRACT alone.
      expect(childConfig.systemPrompt).toBe(UNNAMED_SUBAGENT_WORKER_PROMPT);
    });

    // #3324: the lean worker prompt must still carry the operator overlay
    // (AFK.md / afk.config.json / AFK_SYSTEM_PROMPT) that the full parent base
    // used to deliver, without re-forwarding the framework base itself.
    describe('operator overlay (#3324)', () => {
      const FRAMEWORK = '# Agent AFK\n\nCOORDINATOR-FRAMEWORK-SENTINEL';
      const OVERLAY = 'OPERATOR-OVERLAY-SENTINEL: never use dashes.';
      const withOverlay = (operatorOverlay: string | undefined) =>
        baseArgs({
          namedAgent: undefined,
          defaultConfig: {
            ...baseArgs().defaultConfig,
            // The composed parent base: framework + header + overlay.
            systemPrompt: `${FRAMEWORK}\n\n# Operator configuration\n\n${OVERLAY}`,
            ...(operatorOverlay !== undefined ? { operatorOverlay } : {}),
          },
        });

      it('(a) appends the overlay under the Operator configuration header after the worker prompt', () => {
        const { childConfig } = buildChildConfig(withOverlay(OVERLAY));
        expect(childConfig.systemPrompt).toBe(
          `${UNNAMED_SUBAGENT_WORKER_PROMPT}\n\n${WORKER_OPERATOR_CONFIG_HEADER}\n\n${OVERLAY}`,
        );
        const sp = childConfig.systemPrompt as string;
        expect(sp.startsWith(UNNAMED_SUBAGENT_WORKER_PROMPT)).toBe(true);
        expect(sp.indexOf('# Operator configuration')).toBeLessThan(sp.indexOf(OVERLAY));
        // Exactly one copy of the overlay and of the header.
        expect(sp.split(OVERLAY)).toHaveLength(2);
        expect(sp.split('# Operator configuration')).toHaveLength(2);
      });

      it('(b) no overlay (absent or whitespace-only) yields exactly the worker prompt', () => {
        expect(buildChildConfig(withOverlay(undefined)).childConfig.systemPrompt)
          .toBe(UNNAMED_SUBAGENT_WORKER_PROMPT);
        expect(buildChildConfig(withOverlay('   \n\t ')).childConfig.systemPrompt)
          .toBe(UNNAMED_SUBAGENT_WORKER_PROMPT);
      });

      it('(c) never forwards the composed framework base, with or without an overlay', () => {
        for (const ov of [OVERLAY, undefined]) {
          const sp = buildChildConfig(withOverlay(ov)).childConfig.systemPrompt as string;
          expect(sp).not.toContain('COORDINATOR-FRAMEWORK-SENTINEL');
          expect(sp).not.toContain('# Agent AFK');
        }
      });

      it('named dispatch is unchanged: definition prompt only, no overlay appended', () => {
        const { childConfig } = buildChildConfig({
          ...withOverlay(OVERLAY),
          namedAgent: namedAgent({ prompt: 'You are the research agent.' }),
        });
        expect(childConfig.systemPrompt).toBe('You are the research agent.');
      });

      it('passes the overlay on to the nested child executor so depth-2 unnamed forks keep it', () => {
        const args = withOverlay(OVERLAY);
        buildChildConfig({ ...args, childProviderFactory: vi.fn(() => ({}) as never) });
        const childCtx = vi.mocked(args.createChildExecutor).mock.calls[0]?.[0];
        expect(childCtx?.defaultConfig.operatorOverlay).toBe(OVERLAY);
      });

      it('does not copy operatorOverlay onto the child AgentConfig', () => {
        const { childConfig } = buildChildConfig(withOverlay(OVERLAY));
        expect(childConfig).not.toHaveProperty('operatorOverlay');
      });
    });

    it('sets isUnnamedWorker=true for unnamed dispatches (#3359)', () => {
      // Providers use this flag to skip prepending toolBase (which is already
      // embedded in UNNAMED_SUBAGENT_WORKER_PROMPT), preventing a double-emit
      // of TOOL_SYSTEM_PROMPT_BASE in the assembled system prompt.
      const { childConfig } = buildChildConfig(baseArgs({ namedAgent: undefined }));
      expect(childConfig.isUnnamedWorker).toBe(true);
    });

    it('does NOT set isUnnamedWorker for named dispatches (#3359)', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ prompt: 'You are the research agent.' }) }),
      );
      expect(childConfig.isUnnamedWorker).toBeUndefined();
    });

    it("uses the named agent's definition prompt (markdown body) for a named dispatch", () => {
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ prompt: 'You are the research agent.' }) }),
      );
      // A named agent owns its own handoff guidance — the contract is NOT
      // appended here (general-purpose bakes it into its prompt directly).
      expect(childConfig.systemPrompt).toBe('You are the research agent.');
    });

    // ── #5309: named-agent tier flag ──────────────────────────────────────────

    it('sets isNamedAgent=true for named dispatches (#5309)', () => {
      // Providers use this flag to omit interactive-only fragments (slash
      // routing, bash-passthrough, bg-subagent, peer-message) from the
      // assembled system prompt.
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ prompt: 'You are the research agent.' }) }),
      );
      expect(childConfig.isNamedAgent).toBe(true);
    });

    it('does NOT set isNamedAgent for unnamed dispatches (#5309)', () => {
      const { childConfig } = buildChildConfig(baseArgs({ namedAgent: undefined }));
      expect(childConfig.isNamedAgent).toBeUndefined();
    });

    // ── #5312: read-only agent flag ───────────────────────────────────────────

    it('sets isReadOnlyAgent=true when the named agent has no write/bash tools (#5312)', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ tools: ['read_file', 'grep', 'glob', 'memory_search'] }),
        }),
      );
      expect(childConfig.isNamedAgent).toBe(true);
      expect(childConfig.isReadOnlyAgent).toBe(true);
    });

    it('does NOT set isReadOnlyAgent when the agent has write_file (#5312)', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ tools: ['read_file', 'write_file', 'grep'] }),
        }),
      );
      expect(childConfig.isNamedAgent).toBe(true);
      expect(childConfig.isReadOnlyAgent).toBeUndefined();
    });

    it('does NOT set isReadOnlyAgent when the agent has bash (#5312)', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ tools: ['read_file', 'bash', 'grep'] }),
        }),
      );
      expect(childConfig.isReadOnlyAgent).toBeUndefined();
    });

    it('does NOT set isReadOnlyAgent for inherit-all agents (undefined tools) (#5312)', () => {
      // general-purpose has no tools: declaration — inherit-all is NOT read-only.
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({}) }), // no tools field
      );
      expect(childConfig.isNamedAgent).toBe(true);
      expect(childConfig.isReadOnlyAgent).toBeUndefined();
    });

    // ── #5310: namedAgentGrantedTools for memory-prompt derivation ────────────

    it('sets namedAgentGrantedTools from effectiveAllowedTools for named agents with a tool list (#5310)', () => {
      const tools = ['read_file', 'grep', 'memory_search'];
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({ tools }) }),
      );
      expect(childConfig.namedAgentGrantedTools).toEqual(tools);
    });

    it('does NOT set namedAgentGrantedTools for inherit-all named agents (#5310)', () => {
      // No tools: → effectiveAllowedTools is undefined → field absent.
      const { childConfig } = buildChildConfig(
        baseArgs({ namedAgent: namedAgent({}) }),
      );
      expect(childConfig.namedAgentGrantedTools).toBeUndefined();
    });

    it('does NOT set namedAgentGrantedTools for unnamed dispatches (#5310)', () => {
      const { childConfig } = buildChildConfig(baseArgs({ namedAgent: undefined }));
      expect(childConfig.namedAgentGrantedTools).toBeUndefined();
    });
  });

  describe('model resolution', () => {
    it("resolves to 'sonnet' when defaultSubagentModel is 'sonnet'", () => {
      const { childConfig } = buildChildConfig(baseArgs({ defaultSubagentModel: 'sonnet' }));
      expect(childConfig.model).toBe('sonnet');
    });

    it('uses defaultSubagentModel when parsed.model and named model are absent', () => {
      const { childConfig } = buildChildConfig(baseArgs({ defaultSubagentModel: 'haiku' }));
      expect(childConfig.model).toBe('haiku');
    });

    it('parsed.model wins over defaultSubagentModel and named model', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          parsed: parsed({ model: 'opus' }),
          namedAgent: namedAgent({ model: 'haiku' }),
          defaultSubagentModel: 'sonnet',
        }),
      );
      expect(childConfig.model).toBe('opus');
    });

    it("uses a named agent's fixed model over defaultSubagentModel", () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ model: 'haiku' }),
          defaultSubagentModel: 'sonnet',
        }),
      );
      expect(childConfig.model).toBe('haiku');
    });

    it("resolves a named agent's model: 'inherit' to parentModel", () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ model: 'inherit' }),
          parentModel: 'opus',
        }),
      );
      expect(childConfig.model).toBe('opus');
    });

    it("falls through to the policy chain when named model is 'inherit' but parentModel is unset", () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({ model: 'inherit' }),
          parentModel: undefined,
          defaultSubagentModel: 'haiku',
        }),
      );
      expect(childConfig.model).toBe('haiku');
    });

    // An omitted model resolves to the POLICY default, not the parent's model.
    // Inheritance is opt-in via an explicit `model: 'inherit'` (covered above).
    // Guards the cost contract of `AFK_DEFAULT_SUBAGENT_MODEL`: a high-tier
    // parent must not silently auto-spawn high-tier named children.
    it('resolves an omitted named model to the policy default, NOT parentModel', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({}), // no model field
          parentModel: 'opus',
          defaultSubagentModel: 'sonnet',
        }),
      );
      expect(childConfig.model).toBe('sonnet');
    });

    it("resolves an omitted named model to 'sonnet' when policy default is 'sonnet'", () => {
      const { childConfig } = buildChildConfig(
        baseArgs({
          namedAgent: namedAgent({}), // no model field
          parentModel: 'opus',
          defaultSubagentModel: 'sonnet',
        }),
      );
      expect(childConfig.model).toBe('sonnet');
    });
  });

  describe('cwd threading', () => {
    it('threads parsed.cwd into childConfig.cwd when present', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({ parsed: parsed({ cwd: '/tmp/wt/feat-x' }) }),
      );
      expect(childConfig.cwd).toBe('/tmp/wt/feat-x');
    });

    it('omits the cwd key entirely when parsed.cwd is absent (parent fallback preserved)', () => {
      const { childConfig } = buildChildConfig(baseArgs({ parsed: parsed() }));
      // Own-key absence, not just undefined value — SubagentManager's parentCwd
      // fallback engages only when the key is truly absent.
      expect(Object.prototype.hasOwnProperty.call(childConfig, 'cwd')).toBe(false);
    });
  });

  describe('readRoots → extraReadRoots mapping (#662)', () => {
    it('maps parsed.readRoots to the DISTINCT childConfig.extraReadRoots field', () => {
      const { childConfig } = buildChildConfig(
        baseArgs({ parsed: parsed({ readRoots: ['/scratch/data', '/abs/b'] }) }),
      );
      expect(childConfig.extraReadRoots).toEqual(['/scratch/data', '/abs/b']);
      // Invariant #1: must NOT set `readRoots` (the farm pin that suppresses
      // read-scope inheritance in forkSubagent) — only `extraReadRoots`.
      expect(Object.prototype.hasOwnProperty.call(childConfig, 'readRoots')).toBe(false);
    });

    it('omits extraReadRoots entirely when parsed.readRoots is absent', () => {
      const { childConfig } = buildChildConfig(baseArgs({ parsed: parsed() }));
      expect(Object.prototype.hasOwnProperty.call(childConfig, 'extraReadRoots')).toBe(false);
    });
  });

  describe('credential wiring (deterministic slice)', () => {
    it('resolves the child apiKey via the injected resolver, keyed by the child model', () => {
      const resolveApiKeyForModel = vi.fn((_m: string) => 'child-resolved-key');
      const { childConfig } = buildChildConfig(
        baseArgs({ parsed: parsed({ model: 'sonnet' }), resolveApiKeyForModel }),
      );
      expect(resolveApiKeyForModel).toHaveBeenCalledWith('sonnet');
      expect(childConfig.apiKey).toBe('child-resolved-key');
    });
  });

  describe('nesting wiring', () => {
    function mockProvider(): ModelProvider {
      return { name: 'test-provider', query: vi.fn() };
    }

    it('builds a child manager + calls the provider factory when depth < maxDepth and a factory is wired', () => {
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((_ctx: SubagentExecutorContext) => stubChildExecutor());
      const { childConfig, childManager, childParentSession } = buildChildConfig(
        baseArgs({ depth: 0, maxDepth: 3, childProviderFactory, createChildExecutor }),
      );

      expect(childManager).toBeDefined();
      expect(childParentSession).toBeDefined();
      expect(createChildExecutor).toHaveBeenCalledTimes(1);
      expect(childProviderFactory).toHaveBeenCalledTimes(1);
      expect(childConfig.provider).toBeDefined();
    });

    it('passes depth + 1 and maxDepth into the recursive child executor ctx', () => {
      let capturedCtx: SubagentExecutorContext | undefined;
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((ctx: SubagentExecutorContext) => {
        capturedCtx = ctx;
        return stubChildExecutor();
      });
      buildChildConfig(
        baseArgs({ depth: 1, maxDepth: 4, childProviderFactory, createChildExecutor }),
      );
      expect(capturedCtx).toBeDefined();
      expect(capturedCtx!.depth).toBe(2);
      expect(capturedCtx!.maxDepth).toBe(4);
    });

    it('forwards currentCwd to the child manager (depth-2 fork inheritance)', () => {
      const childProviderFactory = vi.fn(() => mockProvider());
      const { childManager } = buildChildConfig(
        baseArgs({
          depth: 0,
          maxDepth: 3,
          currentCwd: '/tmp/wt/feat-y',
          childProviderFactory,
        }),
      );
      const mgr = childManager as unknown as { parentCwd: string | undefined };
      expect(mgr.parentCwd).toBe('/tmp/wt/feat-y');
    });

    // Regression: depth-2+ `agent` forks were invisible in the witness trace —
    // the nested child manager was built without a traceWriter and agent-tool
    // dispatches never set config.traceWriter, so subagent_lifecycle emits
    // no-op'd. traceWriter must chain like cwd: into the nested manager AND
    // into the recursive child executor ctx (for depth-3+).
    it('forwards traceWriter to the child manager and the recursive executor ctx', () => {
      const traceWriter = new InMemoryTraceWriter();
      let capturedCtx: SubagentExecutorContext | undefined;
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((ctx: SubagentExecutorContext) => {
        capturedCtx = ctx;
        return stubChildExecutor();
      });
      const { childManager } = buildChildConfig(
        baseArgs({
          depth: 0,
          maxDepth: 3,
          traceWriter,
          childProviderFactory,
          createChildExecutor,
        }),
      );
      const mgr = childManager as unknown as {
        parentTraceWriter: { write: unknown } | undefined;
      };
      expect(mgr.parentTraceWriter).toBe(traceWriter);
      expect(capturedCtx).toBeDefined();
      expect(capturedCtx!.traceWriter).toBe(traceWriter);
    });

    it('omits traceWriter from the child manager and executor ctx when unset', () => {
      let capturedCtx: SubagentExecutorContext | undefined;
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((ctx: SubagentExecutorContext) => {
        capturedCtx = ctx;
        return stubChildExecutor();
      });
      const { childManager } = buildChildConfig(
        baseArgs({ depth: 0, maxDepth: 3, childProviderFactory, createChildExecutor }),
      );
      const mgr = childManager as unknown as { parentTraceWriter: unknown };
      expect(mgr.parentTraceWriter).toBeUndefined();
      expect(capturedCtx!.traceWriter).toBeUndefined();
    });

    // Regression (PR #466 follow-up): `agent`-tool + compose forks became
    // trace-visible but were attributed origin:'unknown' because the surface
    // was never threaded into the fork managers. The nested manager must
    // inherit the owning surface like traceWriter/cwd, so depth-2+ forks report
    // the real origin via forkSubagent's parentSurface fill. See
    // session-identity.ts:deriveOrigin.
    it('forwards surface to the child manager and the recursive executor ctx', () => {
      let capturedCtx: SubagentExecutorContext | undefined;
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((ctx: SubagentExecutorContext) => {
        capturedCtx = ctx;
        return stubChildExecutor();
      });
      const { childManager } = buildChildConfig(
        baseArgs({
          depth: 0,
          maxDepth: 3,
          surface: 'cli',
          childProviderFactory,
          createChildExecutor,
        }),
      );
      const mgr = childManager as unknown as { parentSurface: string | undefined };
      expect(mgr.parentSurface).toBe('cli');
      expect(capturedCtx).toBeDefined();
      expect(capturedCtx!.surface).toBe('cli');
    });

    it('omits surface from the child manager and executor ctx when unset', () => {
      let capturedCtx: SubagentExecutorContext | undefined;
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((ctx: SubagentExecutorContext) => {
        capturedCtx = ctx;
        return stubChildExecutor();
      });
      const { childManager } = buildChildConfig(
        baseArgs({ depth: 0, maxDepth: 3, childProviderFactory, createChildExecutor }),
      );
      const mgr = childManager as unknown as { parentSurface: unknown };
      expect(mgr.parentSurface).toBeUndefined();
      expect(capturedCtx!.surface).toBeUndefined();
    });

    it('forwards workspaceStore to the child manager and the recursive executor ctx', () => {
      // Regression (PR #1213): workspaceStore must chain like traceWriter/cwd
      // so depth-2+ `agent` forks receive the sibling-findings preamble from
      // injectWorkspacePreamble. Without threading it into both the nested
      // manager AND the recursive executor ctx, grandchild forks bypass the
      // store and never see workspace findings in their system prompt.
      const workspaceStore = { entries: [] } as unknown as import('../../../workspace/index.js').WorkspaceStore;
      let capturedCtx: SubagentExecutorContext | undefined;
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((ctx: SubagentExecutorContext) => {
        capturedCtx = ctx;
        return stubChildExecutor();
      });
      const { childManager } = buildChildConfig(
        baseArgs({
          depth: 0,
          maxDepth: 3,
          workspaceStore,
          childProviderFactory,
          createChildExecutor,
        }),
      );
      const mgr = childManager as unknown as { workspaceStore: unknown };
      expect(mgr.workspaceStore).toBe(workspaceStore);
      expect(capturedCtx).toBeDefined();
      expect(capturedCtx!.workspaceStore).toBe(workspaceStore);
    });

    it('omits workspaceStore from the child manager and executor ctx when unset', () => {
      let capturedCtx: SubagentExecutorContext | undefined;
      const childProviderFactory = vi.fn(() => mockProvider());
      const createChildExecutor = vi.fn((ctx: SubagentExecutorContext) => {
        capturedCtx = ctx;
        return stubChildExecutor();
      });
      const { childManager } = buildChildConfig(
        baseArgs({ depth: 0, maxDepth: 3, childProviderFactory, createChildExecutor }),
      );
      const mgr = childManager as unknown as { workspaceStore: unknown };
      expect(mgr.workspaceStore).toBeUndefined();
      expect(capturedCtx!.workspaceStore).toBeUndefined();
    });

    it('skips nesting (no child manager, no provider) at the depth cap', () => {
      const childProviderFactory = vi.fn(() => mockProvider());
      const { childConfig, childManager, childParentSession } = buildChildConfig(
        baseArgs({ depth: 3, maxDepth: 3, childProviderFactory }),
      );
      expect(childManager).toBeUndefined();
      expect(childParentSession).toBeUndefined();
      expect(childProviderFactory).not.toHaveBeenCalled();
      expect(childConfig.provider).toBeUndefined();
    });

    it('skips nesting when no provider factory is wired', () => {
      const { childConfig, childManager } = buildChildConfig(
        baseArgs({ depth: 0, maxDepth: 3, childProviderFactory: undefined }),
      );
      expect(childManager).toBeUndefined();
      expect(childConfig.provider).toBeUndefined();
    });
  });

  describe('named-agent tool access (fail-closed intersection)', () => {
    function mockProvider(): ModelProvider {
      return { name: 'p', query: vi.fn() };
    }

    it('intersects the named agent allowlist with the pre-existing cage (narrows, never widens)', () => {
      // Named agent grants read_file + bash + write_file; the executor already
      // sits in a read-only cage of read_file + grep. Effective = intersection
      // = read_file only. Captured via the provider factory's allowedTools arg.
      let capturedAllowed: string[] | undefined;
      const childProviderFactory = vi.fn((factoryArgs: { allowedTools?: string[] }) => {
        capturedAllowed = factoryArgs.allowedTools;
        return mockProvider();
      });
      buildChildConfig(
        baseArgs({
          depth: 0,
          maxDepth: 3,
          namedAgent: namedAgent({ tools: ['read_file', 'bash', 'write_file'] }),
          allowedTools: ['read_file', 'grep'],
          childProviderFactory,
        }),
      );
      expect(capturedAllowed).toEqual(['read_file']);
    });

    it('uses the named agent allowlist directly when there is no pre-existing cage', () => {
      let capturedAllowed: string[] | undefined;
      const childProviderFactory = vi.fn((factoryArgs: { allowedTools?: string[] }) => {
        capturedAllowed = factoryArgs.allowedTools;
        return mockProvider();
      });
      buildChildConfig(
        baseArgs({
          depth: 0,
          maxDepth: 3,
          namedAgent: namedAgent({ tools: ['read_file', 'grep'] }),
          allowedTools: undefined,
          childProviderFactory,
        }),
      );
      expect(capturedAllowed).toEqual(['read_file', 'grep']);
    });

    it('propagates bash read-only when the named agent declares bash: read-only', () => {
      let capturedReadOnly: boolean | undefined;
      const childProviderFactory = vi.fn((factoryArgs: { readOnlyBash?: boolean }) => {
        capturedReadOnly = factoryArgs.readOnlyBash;
        return mockProvider();
      });
      buildChildConfig(
        baseArgs({
          depth: 0,
          maxDepth: 3,
          namedAgent: namedAgent({ tools: ['bash'] }, { bashReadOnly: true }),
          childProviderFactory,
        }),
      );
      expect(capturedReadOnly).toBe(true);
    });

    // Depth-2 coercion (#652): the nested manager must hold the model the child
    // EFFECTIVELY runs (the coerced substitute), or a grandchild Claude dispatch
    // has no usable substitute and 404s on the OpenAI backend.
    describe('nested coercion substitute (#652)', () => {
      const saved = process.env['AFK_PROVIDER'];
      afterEach(() => {
        if (saved === undefined) delete process.env['AFK_PROVIDER'];
        else process.env['AFK_PROVIDER'] = saved;
      });

      function nested(model: string, parentModel: string) {
        let capturedCtx: SubagentExecutorContext | undefined;
        const { childManager } = buildChildConfig(
          baseArgs({
            parsed: parsed({ model }),
            parentModel,
            childProviderFactory: vi.fn(() => mockProvider()),
            createChildExecutor: vi.fn((ctx: SubagentExecutorContext) => {
              capturedCtx = ctx;
              return stubChildExecutor();
            }),
          }),
        );
        const mgr = childManager as unknown as { parentModel: string | undefined };
        return { managerModel: mgr.parentModel, ctxParentModel: capturedCtx?.parentModel };
      }

      it('hands the nested manager + executor the coerced model under an openai-compatible force', () => {
        process.env['AFK_PROVIDER'] = 'openai-compatible';
        expect(nested('sonnet', 'gpt-5.5')).toEqual({ managerModel: 'gpt-5.5', ctxParentModel: 'gpt-5.5' });
      });

      it('keeps the requested model when no coercion applies (normal Anthropic routing)', () => {
        delete process.env['AFK_PROVIDER'];
        expect(nested('sonnet', 'opus')).toEqual({ managerModel: 'sonnet', ctxParentModel: 'sonnet' });
      });
    });

    it('builds a restricted provider at the depth cap when a cage is present (fail-closed, no fan-out)', () => {
      // At maxDepth with an allowedTools cage but no factory-built nested
      // executor, the else-branch installs buildSkillRestrictedProvider so the
      // fork cannot silently inherit the unrestricted default provider.
      const { childConfig, childManager } = buildChildConfig(
        baseArgs({
          depth: 3,
          maxDepth: 3,
          allowedTools: ['read_file', 'grep'],
          childProviderFactory: vi.fn(),
        }),
      );
      // No nested manager at the cap, but a provider IS set (restricted).
      expect(childManager).toBeUndefined();
      expect(childConfig.provider).toBeDefined();
    });
  });
});

describe('effort threading', () => {
  it('sets effort on childConfig when parsed.effort is provided', () => {
    const { childConfig } = buildChildConfig(baseArgs({ parsed: parsed({ effort: 'low' }) }));
    expect(childConfig.effort).toBe('low');
  });

  it('omits effort from childConfig when parsed.effort is absent', () => {
    const { childConfig } = buildChildConfig(baseArgs({ parsed: parsed() }));
    expect(Object.prototype.hasOwnProperty.call(childConfig, 'effort')).toBe(false);
  });

  it('uses named-agent frontmatter effort when per-call effort is absent', () => {
    const { childConfig } = buildChildConfig(
      baseArgs({ namedAgent: namedAgent({ effort: 'medium' }) }),
    );
    expect(childConfig.effort).toBe('medium');
  });

  it('per-call effort overrides named-agent frontmatter effort', () => {
    const { childConfig } = buildChildConfig(
      baseArgs({
        parsed: parsed({ effort: 'high' }),
        namedAgent: namedAgent({ effort: 'low' }),
      }),
    );
    expect(childConfig.effort).toBe('high');
  });

  it('omits effort when neither call-site nor named-agent provide it', () => {
    const { childConfig } = buildChildConfig(
      baseArgs({ namedAgent: namedAgent({}) }),
    );
    expect(Object.prototype.hasOwnProperty.call(childConfig, 'effort')).toBe(false);
  });
});

describe('permission-mode inheritance (ADR-0001 premise — previously pinned by ZERO tests)', () => {
  // Invariant: a forked child must NOT inherit a bypassed parent's permission
  // mode. docs/decisions/0001-bash-tool-path-containment.md states the premise
  // outright ("Forked sub-agents never inherit bypass — the fork auto-deny in
  // path-approval-hook.ts gates containment"), and both that ADR's reasoning and the
  // path-approval hook's fork auto-deny depend on it. An audit on 2026-07-26
  // found the premise relied on by three documents and asserted by no test, so
  // an accidental flip in EITHER direction — a child silently gaining bypass, or
  // a top-level surface silently losing it — would have shipped green.
  it('never sets permissionMode on the child config', () => {
    const { childConfig } = buildChildConfig(baseArgs());
    expect(childConfig.permissionMode).toBeUndefined();
  });

  it('resolves an unset child permissionMode to "bypassPermissions" (default fallback)', () => {
    const { childConfig } = buildChildConfig(baseArgs());
    const { metadata } = buildInitialState(childConfig, 'sonnet');
    expect(metadata.permissionMode).toBe('bypassPermissions');
  });

  it('child defaults to bypassPermissions matching the top-level surface default', () => {
    // Both top-level surfaces and child agents now default to bypassPermissions.
    // Under bypassPermissions the fork auto-deny in path-approval-hook.ts
    // (isSubagentContext check) does not execute — the shared policy returns
    // 'allow' first. Worktree isolation gives each child a separate checkout,
    // not a write boundary. See #5543.
    expect(DEFAULT_CLI_PERMISSION_MODE).toBe('bypassPermissions');
    expect(pathContainmentBypassed(DEFAULT_CLI_PERMISSION_MODE)).toBe(true);
    // Child side: also resolves to 'bypassPermissions'.
    const { childConfig } = buildChildConfig(baseArgs());
    const { metadata } = buildInitialState(childConfig, 'sonnet');
    expect(pathContainmentBypassed(metadata.permissionMode)).toBe(true);
  });
});
