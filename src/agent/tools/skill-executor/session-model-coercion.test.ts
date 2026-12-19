/**
 * #652 coercion substitute on the `skill` fork paths.
 *
 * Under `AFK_PROVIDER=openai-compatible`, a Claude-family skill child (a
 * SKILL.md `model: sonnet` pin) or a Claude-family `agent` dispatch made BY a
 * skill child must be coerced onto the model the session actually runs. The
 * substitute is the manager's `parentModel`, so both skill-path managers must
 * carry the session model (fork-dispatch.ts) / the skill child's effective
 * model (fork-child-config.ts), mirroring the agent-tool fix in
 * subagent/child-config.helpers.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../auth/credential-resolver.js', () => ({
  resolveCredentialForModel: vi.fn(() => 'resolved-test-credential' as string | undefined),
  loadAnthropicCredential: vi.fn(() => 'resolved-test-credential'),
  loadOpenAICredential: vi.fn(() => undefined),
}));

import { SkillExecutor } from '../skill-executor.js';
import { registerSkill, _resetRegistry } from '../../../skills/skill-registry.js';
import { SubagentManager } from '../../subagent.js';
import { coerceCrossProviderChildModel } from '../../subagent/child-model-fallback.js';
import { buildForkedChildConfig } from './fork-child-config.js';
import type { SkillExecutorInternals } from './types.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { ModelProvider } from '../../provider.js';
import * as promptLoader from '../../../skills/_lib/prompt-loader.js';

const abortSignal = new AbortController().signal;
const savedProvider = process.env['AFK_PROVIDER'];

function restoreProvider(): void {
  if (savedProvider === undefined) delete process.env['AFK_PROVIDER'];
  else process.env['AFK_PROVIDER'] = savedProvider;
}

/** The model the fork's real coercion would run, given the manager it was forked through. */
function armForkCapture(): { effective: () => unknown } {
  let effective: unknown;
  vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockImplementation(
    async function (this: SubagentManager, options) {
      const substitute = (this as unknown as { parentModel: string | undefined }).parentModel;
      effective = coerceCrossProviderChildModel(String(options.config.model), substitute).model;
      return {
        id: 'child',
        runToResult: vi.fn().mockResolvedValue({ status: 'succeeded', message: { content: 'ok' } }),
        teardown: vi.fn().mockResolvedValue(undefined),
      } as unknown as Awaited<ReturnType<SubagentManager['forkSubagent']>>;
    },
  );
  vi.spyOn(SubagentManager.prototype, 'teardownAll').mockResolvedValue(undefined);
  return { effective: () => effective };
}

async function forkPinnedSkill(sessionModel: string): Promise<unknown> {
  registerSkill({ name: 'pinned', description: 'test', context: 'fork', model: 'sonnet', handler: vi.fn() });
  vi.spyOn(promptLoader, 'loadSkillPrompts').mockReturnValue({ 'system.md': 'sys' });
  const { effective } = armForkCapture();
  const executor = new SkillExecutor({
    parentSession: { sessionId: 'p', getInputStreamRef: () => ({ pushUserMessage: () => {} }), abortSignal },
    defaultModel: sessionModel,
    defaultSubagentModel: sessionModel,
    apiKey: 'k',
  });
  const result = await executor.execute({ id: 'c1', name: 'skill', input: { name: 'pinned' }, signal: abortSignal });
  expect(result.isError).toBeUndefined();
  return effective();
}

describe('skill fork manager coercion substitute (#652)', () => {
  beforeEach(() => _resetRegistry());
  afterEach(() => {
    vi.restoreAllMocks();
    restoreProvider();
  });

  it('coerces a SKILL.md `model: sonnet` pin onto the session model under an openai-compatible force', async () => {
    process.env['AFK_PROVIDER'] = 'openai-compatible';
    expect(await forkPinnedSkill('gpt-5.5')).toBe('gpt-5.5');
  });

  it('leaves the Claude pin alone in a normal Anthropic session', async () => {
    delete process.env['AFK_PROVIDER'];
    expect(await forkPinnedSkill('opus')).toBe('sonnet');
  });
});

describe('skill child nested manager coercion substitute (#652)', () => {
  afterEach(restoreProvider);

  function nested(skillModel: string, sessionModel: string) {
    let childExecutor: unknown;
    const internals: SkillExecutorInternals = {
      currentCwd: undefined,
      ctx: {
        parentSession: { sessionId: 'root', getInputStreamRef: () => ({ pushUserMessage: () => {} }), abortSignal },
        defaultModel: sessionModel,
        defaultSubagentModel: sessionModel,
        depth: 0,
        maxDepth: 3,
        childProviderFactory: vi.fn((args: { childExecutor: unknown }) => {
          childExecutor = args.childExecutor;
          return { name: 'test-provider', query: vi.fn() } as unknown as ModelProvider;
        }),
      } as unknown as SkillExecutorInternals['ctx'],
    };
    const { childManager } = buildForkedChildConfig(internals, { model: skillModel } as AgentConfig, abortSignal);
    return {
      managerModel: (childManager as unknown as { parentModel: string | undefined }).parentModel,
      executorParentModel: (childExecutor as { ctx: { parentModel?: string } }).ctx.parentModel,
    };
  }

  it('hands the grandchild manager + executor the coerced model under an openai-compatible force', () => {
    process.env['AFK_PROVIDER'] = 'openai-compatible';
    expect(nested('sonnet', 'gpt-5.5')).toEqual({ managerModel: 'gpt-5.5', executorParentModel: 'gpt-5.5' });
  });

  it('keeps the skill child model when no coercion applies (normal Anthropic routing)', () => {
    delete process.env['AFK_PROVIDER'];
    expect(nested('sonnet', 'opus')).toEqual({ managerModel: 'sonnet', executorParentModel: 'sonnet' });
  });
});
