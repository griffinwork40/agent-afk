/**
 * Papercut test for slash-registry (D4): after ensureSlashRegistry() the
 * /agents command no longer returns the "still loading" placeholder message.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// ---- module mocks -----------------------------------------------------------

vi.mock('./register-plugin-skills.js', () => ({
  registerPluginSkillsForWeb: vi.fn().mockResolvedValue(undefined),
}));

// ---- tests -----------------------------------------------------------------

describe('slash-registry D4 — /agents placeholder removed on web', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('the /agents command does not return "still loading" after ensureSlashRegistry', async () => {
    // Fresh module import so registrationDone starts false.
    const { ensureSlashRegistry, resetSlashRegistry } = await import('./slash-registry.js');
    resetSlashRegistry();

    await ensureSlashRegistry();

    // Look up /agents in the registry.
    const { lookup } = await import('../cli/slash/registry.js');
    const cmd = lookup('/agents');
    expect(cmd).toBeDefined();

    // Execute the handler with a minimal stub context.
    const lines: string[] = [];
    const ctx = {
      out: { line: (s = '') => { lines.push(s); } },
      capabilities: {},
      session: {},
      stats: {},
    } as never;

    const result = await cmd!.handler(ctx, '');
    expect(result).toBe('continue');

    // The "still loading" placeholder text must NOT appear.
    const output = lines.join('\n');
    expect(output).not.toContain('still loading');
    // Should say "No plugin agents loaded" (the truthful empty-list message).
    expect(output).toContain('No plugin agents');
  });
});
