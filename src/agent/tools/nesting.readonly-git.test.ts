/**
 * OS-level sandbox enforcement for read-only bash surfaces.
 *
 * Previously (#3754 item 2) this file tested that AFK_READONLY_GIT_TOOL swaps
 * bash for git_read on read-only surfaces. That swap is now a no-op: the
 * OS-level sandbox (macOS sandbox-exec / Linux bubblewrap) enforces filesystem
 * read-only at the kernel level instead.
 *
 * This file now asserts:
 *   - read-only surfaces KEEP bash in their tool list (no swap).
 *   - git_read is never injected by the flag (flag is deprecated/no-op).
 *   - write-capable children are unchanged.
 *   - The deprecated AFK_READONLY_GIT_TOOL flag has no effect on tool lists.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHILD_ALLOWED_TOOLS,
  RECON_ALLOWED_TOOLS,
  buildComposeNodeProvider,
  buildReadOnlyReconProvider,
  buildSkillRestrictedProvider,
  createChildProviderFactory,
} from './nesting.js';
import { resolveComposeNodeAgent } from './compose-agent-resolve.js';
import { builtinAgents } from '../agents/builtins.js';
import type { ModelProvider } from '../provider.js';
import type { SessionToolDispatcher } from './dispatcher.js';

const FLAG = 'AFK_READONLY_GIT_TOOL';
let tmp: string;
let saved: string | undefined;
const opened: ModelProvider[] = [];

beforeEach(() => {
  saved = process.env[FLAG];
  tmp = mkdtempSync(join(tmpdir(), 'ro-git-'));
});
afterEach(async () => {
  if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved;
  for (const p of opened.splice(0)) await (p as { close?: () => Promise<void> }).close?.();
  rmSync(tmp, { recursive: true, force: true });
});

function dispatcher(p: ModelProvider): SessionToolDispatcher {
  opened.push(p);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (p as any).buildDispatcher('default', {
    cwd: tmp, readRoots: [tmp], writeRoots: [tmp],
    sessionId: 's', parentSessionId: 'parent', subagentId: 'child-1',
  }) as SessionToolDispatcher;
}

function names(p: ModelProvider): string[] {
  return dispatcher(p).toolDefs.map((t) => t.name);
}

function readOnlySurfaces(): Array<[string, () => ModelProvider]> {
  const factory = createChildProviderFactory();
  const composeNode = (): ModelProvider => {
    const resolved = resolveComposeNodeAgent('git-investigator', builtinAgents());
    return buildComposeNodeProvider('sonnet', undefined, {
      readOnlyBash: true,
      ...(resolved.canUseTool !== undefined ? { canUseTool: resolved.canUseTool } : {}),
      ...(resolved.namedAgentAllowedTools !== undefined ? { namedAgentAllowedTools: resolved.namedAgentAllowedTools } : {}),
    });
  };
  return [
    ['read-only skill fork (factory)', () => factory({ childExecutor: undefined as never, model: 'sonnet', allowedTools: [...RECON_ALLOWED_TOOLS], readOnlyBash: true })],
    ['read-only skill fork (factory, openai)', () => factory({ childExecutor: undefined as never, model: 'gpt-4o', allowedTools: [...RECON_ALLOWED_TOOLS], readOnlyBash: true })],
    ['read-only skill fork (depth cap)', () => buildReadOnlyReconProvider('sonnet')],
    ['read-only skill fork (depth cap, openai)', () => buildReadOnlyReconProvider('gpt-4o')],
    ['bash:read-only named agent (cap path)', () => buildSkillRestrictedProvider(['bash', 'read_file', 'grep', 'glob'], 'sonnet', true)],
    ['compose node running git-investigator', composeNode],
  ];
}

describe('read-only surfaces: bash is kept, git_read is never injected', () => {
  it.each(readOnlySurfaces())('%s keeps bash in tool list', (_label, build) => {
    const tools = names(build());
    expect(tools).toContain('bash');
  });

  it.each(readOnlySurfaces())('%s does not gain git_read (swap is deprecated no-op)', (_label, build) => {
    const tools = names(build());
    expect(tools).not.toContain('git_read');
  });

  it('write-capable child keeps bash and has no git_read', () => {
    const tools = names(createChildProviderFactory()({ childExecutor: undefined as never, model: 'sonnet' }));
    expect(tools).toContain('bash');
    expect(tools).not.toContain('git_read');
  });

  it('shared allowlist constants are not mutated', () => {
    expect(RECON_ALLOWED_TOOLS).toContain('bash');
    expect(CHILD_ALLOWED_TOOLS).toContain('bash');
  });
});

describe('AFK_READONLY_GIT_TOOL flag is a no-op (deprecated)', () => {
  it('flag off: read-only surface keeps bash', () => {
    delete process.env[FLAG];
    const tools = names(buildReadOnlyReconProvider('sonnet'));
    expect(tools).toContain('bash');
    expect(tools).not.toContain('git_read');
  });

  it('flag on: read-only surface still keeps bash (flag has no effect)', () => {
    process.env[FLAG] = '1';
    const tools = names(buildReadOnlyReconProvider('sonnet'));
    expect(tools).toContain('bash');
    expect(tools).not.toContain('git_read');
  });

  it('flag on: write-capable child unchanged', () => {
    process.env[FLAG] = '1';
    const tools = names(createChildProviderFactory()({ childExecutor: undefined as never, model: 'sonnet' }));
    expect(tools).toContain('bash');
    expect(tools).not.toContain('git_read');
  });
});
