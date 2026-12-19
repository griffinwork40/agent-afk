/**
 * createComposeManager — #652 coercion substitute.
 *
 * The compose manager pairs its credential with `credentialModel` (the model
 * the key was resolved FROM, e.g. the bare `medium` default tier on
 * `afk chat --model <id>`). The cross-provider coercion substitute must instead
 * be the session's own model (`defaultModel`), or a Claude node forced onto an
 * openai-compatible backend is "substituted" with another Claude tier.
 */
import { describe, expect, it } from 'vitest';
import { createComposeManager } from './compose-executor.manager.js';
import type { ComposeExecutorContext } from './compose-executor.context.js';

function managerModel(ctx: Partial<ComposeExecutorContext>): string | undefined {
  const manager = createComposeManager({
    ctx: ctx as ComposeExecutorContext,
    signal: new AbortController().signal,
    currentCwd: undefined,
    nodeReadRoots: undefined,
  });
  return (manager as unknown as { parentModel: string | undefined }).parentModel;
}

describe('createComposeManager: #652 coercion substitute', () => {
  it('uses the session model, not the credential source model', () => {
    expect(managerModel({ apiKey: 'k', credentialModel: 'medium', defaultModel: 'gpt-5.5' })).toBe('gpt-5.5');
  });

  it('falls back to the credential source model when no session model is known', () => {
    expect(managerModel({ apiKey: 'k', credentialModel: 'medium' })).toBe('medium');
  });
});
