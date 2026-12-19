import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from './session-manager.js';
import type { AgentConfig, IAgentSession } from '../agent/types.js';

beforeEach(() => {
  vi.stubEnv('AFK_AUTO_COMPACT', '');
  vi.stubEnv('AFK_AUTO_COMPACT_THRESHOLD', '');
});
afterEach(() => { vi.unstubAllEnvs(); });

async function captureConfig(): Promise<AgentConfig | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-autocompact-'));
  let captured: AgentConfig | undefined;
  const session = { state: 'idle', close: vi.fn(async () => {}) } as unknown as IAgentSession;
  const manager = new SessionManager({ dataDir: dir, defaultModel: 'sonnet', apiKey: 'test',
    createSession: async (config) => { captured = config; return session; },
  });
  try {
    await manager.getSession(424242);
  } finally { await manager.closeAll(); await rm(dir, { recursive: true, force: true }); }
  return captured;
}

it('Telegram top-level sessions get the 0.45 auto-compact default', async () => {
  expect((await captureConfig())?.autoCompact).toEqual({ threshold: 0.45 });
});

it('AFK_AUTO_COMPACT=0 disables auto-compaction for Telegram sessions', async () => {
  vi.stubEnv('AFK_AUTO_COMPACT', '0');
  expect((await captureConfig())?.autoCompact).toBe(false);
});
