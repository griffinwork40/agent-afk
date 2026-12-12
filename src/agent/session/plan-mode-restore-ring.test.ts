/**
 * The Shift+Tab permission ring is a two-stop toggle: `plan ↔ bypassPermissions`.
 * `default` is no longer in the ring (removed in PR #5566) and is no longer a
 * valid `PermissionMode`.
 *
 * These tests exercise `setPermissionMode` capture + `getPrePlanMode()` (the value
 * both `/plan off` and the `exit_plan_mode` picker restore) directly on a real
 * `AgentSession` backed by the mock provider.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { AgentSession } from '../session.js';
import type { AgentConfig } from '../types.js';
import { createMockProvider } from '../__fixtures__/mock-provider.js';

function makeSession(): AgentSession {
  const config: AgentConfig = {
    model: 'sonnet',
    apiKey: 'test-key',
    provider: createMockProvider(),
  };
  return new AgentSession(config);
}

let active: AgentSession | undefined;
afterEach(async () => {
  await active?.close();
  active = undefined;
});

describe('plan-mode pre-plan restore across the Shift+Tab ring', () => {
  it('bypass → plan directly (/plan on from bypass) restores bypass', async () => {
    const s = (active = makeSession());
    await s.waitForInitialization();
    await s.setPermissionMode('bypassPermissions');
    await s.setPermissionMode('plan');
    expect(s.getPrePlanMode()).toBe('bypassPermissions');
  });

  it('acceptEdits → plan restores acceptEdits', async () => {
    const s = (active = makeSession());
    await s.waitForInitialization();
    await s.setPermissionMode('acceptEdits');
    await s.setPermissionMode('plan');
    expect(s.getPrePlanMode()).toBe('acceptEdits');
  });

  it('redundant plan → plan flip does not overwrite the captured pre-plan mode', async () => {
    const s = (active = makeSession());
    await s.waitForInitialization();
    await s.setPermissionMode('bypassPermissions');
    await s.setPermissionMode('plan');
    await s.setPermissionMode('plan'); // redundant flip
    expect(s.getPrePlanMode()).toBe('bypassPermissions');
  });
});
