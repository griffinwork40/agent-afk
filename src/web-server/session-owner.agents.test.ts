import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stripVTControlCharacters } from 'node:util';
import { WebSessionControl } from './session-owner.control.js';
import { createSessionStats } from '../cli/slash/session-stats.js';
import { BufferingWriter } from './writer.buffer.js';
import { createWebSlashContext } from './slash-context.web.js';
import { FastModeController } from '../agent/fast-mode.js';
import { initialAgentsCmd } from '../cli/slash/plugin-agents.js';
import { registerOrReplace } from '../cli/slash/registry.js';
import type { AgentSession } from '../agent/session/agent-session.js';

vi.mock('../cli/session-store.js', () => ({ saveSession: vi.fn() }));

function run(supportedAgents: () => Promise<{ name: string; description?: string; model?: string }[]>) {
  const stats = createSessionStats('sonnet');
  const session = { supportedAgents, waitForInitialization: vi.fn(async () => ({})) } as unknown as AgentSession;
  const control = new WebSessionControl('web-1', session, stats, vi.fn(), new FastModeController());
  const writer = new BufferingWriter();
  const ctx = createWebSlashContext({ current: session }, stats, writer, '/tmp');
  // The caller (the commands route) hands over whatever the registry holds:
  // on a fresh web process that is the placeholder.
  return control.execute(initialAgentsCmd, ctx, '').then(() => stripVTControlCharacters(writer.getChunks().join('\n')));
}

// Regression: /agents on web answered "still loading" forever, because only
// the REPL ever replaced the placeholder with a real list.
describe('/agents on the web surface', () => {
  beforeEach(() => {
    registerOrReplace(initialAgentsCmd);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it("lists the session's agents instead of the loading placeholder", async () => {
    const out = await run(async () => [{ name: 'research-agent', description: 'read-only research', model: 'sonnet' }]);
    expect(out).toContain('research-agent');
    expect(out).toContain('1 loaded');
    expect(out).not.toContain('still loading');
  });

  it('says there are none only when the session really has none', async () => {
    const out = await run(async () => []);
    expect(out).toContain('No plugin agents loaded');
    expect(out).not.toContain('still loading');
  });

  it('falls back to the placeholder when the agent query fails', async () => {
    const out = await run(async () => { throw new Error('provider down'); });
    expect(out).toContain('still loading');
  });
});
