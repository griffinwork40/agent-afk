import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { token } from './__test-utils__/surface-census-runtime.js';
import { probe, surfaces, type Surface } from './__test-utils__/surface-census-scenarios.js';
import { type SurfaceRuntime } from './__test-utils__/surface-census-runtime.js';
import { exemptions, productionSites } from './__test-utils__/surface-census-sites.js';

const src = fileURLToPath(new URL('../../', import.meta.url));
type Status = 'wired' | 'gap' | 'intentional' | 'not machine-checked';
interface Cell { status: Status; reason?: string; source?: string; quote?: string }
const wired: Cell = { status: 'wired' };
const gap: Cell = { status: 'gap' };
const intentional = (reason: string, source: string, quote: string): Cell => ({ status: 'intentional', reason, source, quote });
const unchecked = (reason: string): Cell => ({ status: 'not machine-checked', reason });
const ownership = 'agent/session/wire-executors.ts';
const cli = 'cli/commands/';
const daemon = `${cli}daemon-session-factory.ts`;

// Contract: entries describe builder wiring when optional inputs are supplied,
// not whether a user enabled tracing/configured MCP on a particular run.
// Gaps are assertions of absence, not exemptions: fixing one MUST update this
// table. An intentional omission needs a live source rationale, never our guess.
// Unknown sandbox exports fail closed. Real helpers and object spreads execute;
// AST scanning below is only for discovery, not capability inference.
const census: Record<Surface, Record<string, Cell>> = {
  REPL: {
    sessionTrace: wired, childTrace: wired, skillTrace: wired,
    sessionPrompt: wired, childPrompt: wired, childOverlay: wired,
    sessionOverlay: wired, hooksAtSessionCwd: wired,
    childCwd: wired, nestedCwd: wired, background: wired, diskMcp: wired, userHooks: wired,
    modelRouting: wired,
    outerOrchestration: unchecked('Component builders run with explicit inputs; bootstrapSession CLI/UI orchestration and prompt resolution are not executed.'),
  },
  chat: {
    sessionTrace: wired, childTrace: wired, skillTrace: wired,
    sessionPrompt: wired, childPrompt: wired, childOverlay: wired,
    sessionOverlay: wired, hooksAtSessionCwd: wired,
    childCwd: wired, nestedCwd: wired,
    background: intentional('Background dispatch is documented as REPL-only (historical policy; Telegram/web now also wire it).',
      ownership, 'elsewhere background dispatch reports as unconfigured'),
    diskMcp: wired, userHooks: wired, modelRouting: wired,
    outerOrchestration: unchecked('Builder/MCP helper run with explicit inputs; chat action trace creation and base/overlay resolution are not executed.'),
  },
  daemon: {
    sessionTrace: wired, childTrace: wired, skillTrace: wired,
    sessionPrompt: wired, childPrompt: wired, childOverlay: wired,
    sessionOverlay: wired, hooksAtSessionCwd: wired,
    childCwd: wired, nestedCwd: wired,
    background: intentional('Background dispatch is interactive-only.', daemon, 'No backgroundRegistry: background dispatch is interactive-only.'),
    diskMcp: wired, userHooks: wired, modelRouting: wired, outerOrchestration: unchecked('Builder chain runs; SDK/network/disk infrastructure and process startup are faked.'),
  },
  Telegram: {
    sessionTrace: wired, childTrace: wired,
    skillTrace: intentional('Preserved narrower tracing on skill forks.', ownership, 'Telegram traces its manager/agent/compose paths but leaves skill forks'),
    sessionPrompt: wired, childPrompt: wired, childOverlay: wired, childCwd: wired,
    sessionOverlay: wired, hooksAtSessionCwd: wired,
    nestedCwd: intentional('Preserved narrower anchoring at depth two.', ownership, 'Telegram passes `undefined` here to preserve its existing (narrower)'),
    background: wired, diskMcp: wired, userHooks: wired, modelRouting: wired, outerOrchestration: unchecked('Builder chain runs; SDK/network/disk infrastructure and process startup are faked.'),
  },
  web: {
    sessionTrace: wired, childTrace: wired, skillTrace: wired,
    sessionPrompt: wired, childPrompt: wired, childOverlay: wired,
    childCwd: wired, nestedCwd: wired, background: wired, diskMcp: wired,
    sessionOverlay: wired,
    hooksAtSessionCwd: intentional('Web server cannot safely load project hooks from a browser-supplied cwd.',
      'web-server/session-owner.ts', 'No hooksAtSessionCwd / userHooks: loadHooksConfig is not called here.'),
    userHooks: intentional('Web server has no concept of a user config dir relative to a browser-supplied cwd.',
      'web-server/session-owner.ts', 'No hooksAtSessionCwd / userHooks: loadHooksConfig is not called here.'),
    modelRouting: intentional('Web surface always uses AnthropicDirectProvider; no credential-resolution path at session-create time.',
      'web-server/session-owner.provider.ts', 'No modelRouting: the web surface always constructs AnthropicDirectProvider as'),
    outerOrchestration: unchecked('Builder chain runs; SDK/network/disk infrastructure and process startup are faked.'),
  },
  ACP: {
    sessionTrace: wired, childTrace: wired, skillTrace: wired,
    sessionPrompt: wired, childPrompt: wired, childOverlay: wired,
    sessionOverlay: wired, hooksAtSessionCwd: wired,
    childCwd: wired, nestedCwd: wired,
    background: intentional('ACP lists "No background subagents" as a surface limit (website/content/docs/surfaces/acp.mdx:264); executor wiring leaves it unconfigured.',
      `${cli}acp.session.ts`, 'No backgroundRegistry: ACP lists "No background subagents" as a surface'),
    diskMcp: wired, userHooks: wired, modelRouting: wired,
    outerOrchestration: unchecked('Builder chain runs with explicit inputs; JSON-RPC server, client-supplied MCP list and approval bridge are not executed.'),
  },
};

const hookDirectories: Record<Surface, string | undefined> = {
  REPL: 'session-cwd', chat: 'session-cwd', daemon: 'session-cwd',
  Telegram: 'session-cwd', web: undefined, ACP: 'session-cwd',
};

function actual(rt: SurfaceRuntime, otherModel: SurfaceRuntime): Record<string, boolean> {
  const wire = rt.calls('wireExecutors')[0]?.args[0] as Record<string, unknown> | undefined;
  const config = rt.sessions[0];
  const has = (key: string): boolean => wire?.[key] !== undefined;
  const providers = rt.calls('provider');
  const mcpPassed = providers.some((o) => (o.args[1] as Record<string, unknown> | undefined)?.['mcpManager'] === rt.mcp());
  const hookArgs = rt.calls('loadHooksConfig')[0]?.args[0] as { cwd?: string } | undefined;
  const contains = (value: unknown, text: string): boolean => typeof value === 'string' && value.includes(text);
  return {
    sessionTrace: config?.['traceWriter'] !== undefined,
    childTrace: has('traceWriter'), skillTrace: has('skillTraceWriter'),
    sessionPrompt: config?.['systemPrompt'] !== undefined,
    sessionOverlay: contains(config?.['systemPrompt'], 'overlay'),
    childPrompt: has('systemPrompt'), childOverlay: has('operatorOverlay'),
    childCwd: has('cwd'), nestedCwd: has('nestedCwd'), background: has('backgroundRegistry'),
    hooksAtSessionCwd: hookArgs?.cwd === 'session-cwd',
    diskMcp: rt.calls('loadMcpConfig').length > 0 && mcpPassed,
    // Match on token presence anywhere in args rather than pinning to position 4,
    // so a reordered createDefaultHookRegistry signature doesn't silently fail
    // the census with a misleading capability-name-only error message.
    userHooks: rt.calls('loadHooksConfig').length > 0 && rt.calls('createDefaultHookRegistry').some((o) => o.args.includes(token)),
    modelRouting: providers[0]?.args[0] !== otherModel.calls('provider')[0]?.args[0],
  };
}

function checkValues(surface: Surface, rt: SurfaceRuntime): void {
  const wire = rt.calls('wireExecutors')[0]?.args[0] as Record<string, unknown>;
  for (const key of ['cwd', 'nestedCwd']) {
    if (wire[key] !== undefined) expect(wire[key], `${surface}/${key}: preserve the supplied session cwd`).toBe('session-cwd');
  }
  for (const key of ['traceWriter', 'skillTraceWriter']) {
    if (wire[key] !== undefined) expect(wire[key], `${surface}/${key}: pass the session-owned witness writer`).toBe(token);
  }
  if (rt.sessions[0]?.['traceWriter'] !== undefined) expect(rt.sessions[0]?.['traceWriter']).toBe(token);
  if (rt.sessions[0]?.['systemPrompt'] !== undefined) expect(rt.sessions[0]?.['systemPrompt'], `${surface}/sessionPrompt: forward the base`).toContain('base');
  if (wire['systemPrompt'] !== undefined) expect(wire['systemPrompt'], `${surface}/childPrompt: forward the base`).toContain('base');
  for (const call of rt.calls('loadMcpConfig')) {
    expect((call.args[0] as { cwd?: string }).cwd, `${surface}/diskMcp: load project config at the session cwd`).toBe('session-cwd');
  }
  if (wire['operatorOverlay'] !== undefined) expect(wire['operatorOverlay'], `${surface}/childOverlay: forward operator instructions`).toBe('overlay');
  // The project-scope overlay (AFK.md) must come from the session's own
  // directory. A surface that resolves it anywhere else would hand one
  // project's instructions to a session working in another. Only surfaces
  // whose probed builder does the resolving are exercised here: ACP, web and
  // daemon. REPL and chat resolve in outer orchestration the probe does not
  // run, and Telegram takes a boot-time overlay.
  for (const name of ['resolveBaseSystemPrompt', 'resolveTaskSystemPrompt']) {
    for (const call of rt.calls(name)) {
      expect(call.args[0], `${surface}/sessionOverlay: ${name} must resolve operator instructions at the session cwd`).toBe('session-cwd');
    }
  }
}

function sourceComments(file: string): string {
  const text = readFileSync(path.join(src, file), 'utf8');
  // History: the previous implementation used ts.createScanner with skipTrivia=false,
  // but the TS lexer mis-tokenises template-middle spans that contain \n escape sequences
  // (e.g. `${a}\n\n${b}`): after the first CloseBraceToken the backslash is emitted as
  // FirstToken, making the scanner lose track of the template and consume the rest of the
  // file as a single FirstTemplateToken — swallowing every comment below that point.
  // ts.getLeadingCommentRanges works at the text level and is unaffected by template
  // tokenisation; it reliably extracts every // and /* */ comment in the source.
  const seen = new Set<number>();
  const comments: string[] = [];
  for (let pos = 0; pos < text.length; pos++) {
    const ranges = ts.getLeadingCommentRanges(text, pos);
    if (ranges === undefined) continue;
    for (const r of ranges) {
      if (!seen.has(r.pos)) { seen.add(r.pos); comments.push(text.slice(r.pos, r.end)); }
    }
  }
  return comments.join('\n');
}

function check(surface: string, capability: string, cell: Cell, present: boolean): void {
  if (cell.status === 'not machine-checked') {
    expect(cell.reason, `${surface}/${capability}: document why this is not machine-checked`).toBeTruthy();
    return;
  }
  const message = `${surface} / ${capability}: census says ${cell.status}, builder is ${present ? 'wired' : 'omitted'}. ` +
    'Either wire/restore the capability, or update the census to a known gap or a source-cited intentional omission. ' +
    'If a gap was fixed, remove the gap by marking it wired; do not weaken the probe.';
  expect(present, message).toBe(cell.status === 'wired');
  if (cell.status === 'intentional') {
    expect(cell.reason, message).toBeTruthy();
    expect(cell.source, message).toBeTruthy();
    expect(cell.quote, message).toBeTruthy();
    expect(sourceComments(cell.source!), `${message} Rationale must remain in a source comment, not a string or inferred policy.`).toContain(cell.quote);
  }
}

describe('session surface capability census', () => {
  it('accounts for every production session constructor and executor bootstrap', () => {
    for (const [file, reason] of Object.entries(exemptions)) {
      expect(expectedSites.some((site) => site.startsWith(`${file}:`)), reason).toBe(true);
    }
    expect(productionSites(src), 'New production bootstrap: add a surface probe/census, or a source-cited non-surface exemption in surface-census-sites.ts.').toEqual(expectedSites);
  });

  it('negative control: check() throws when a wired capability is recorded as a gap', () => {
    // This test commits the previously-manual "bite test": if check() does not
    // catch a wired-but-gap mismatch the census is silently broken. The
    // assertion error message must name the surface and capability.
    expect(() => check('REPL', 'sessionTrace', gap, /* observed = */ true)).toThrow(
      /REPL \/ sessionTrace: census says gap, builder is wired/,
    );
    expect(() => check('REPL', 'sessionTrace', wired, /* observed = */ false)).toThrow(
      /REPL \/ sessionTrace: census says wired, builder is omitted/,
    );
  });

  for (const surface of surfaces) {
    it(`${surface}: capabilities and hook config directory match the reasoned census`, async () => {
      const rt = await probe(src, surface);
      const otherModel = await probe(src, surface, 'gpt-4o');
      expect(rt.sessions, `${surface}: probe must reach exactly one real session constructor boundary`).toHaveLength(1);
      expect(rt.calls('wireExecutors'), `${surface}: probe must reach the executor builder`).toHaveLength(1);
      expect(rt.calls('provider'), `${surface}: probe must actually construct a provider`).not.toHaveLength(0);
      checkValues(surface, rt);
      const observed = actual(rt, otherModel);
      expect(Object.keys(census[surface]).filter((key) => key !== 'outerOrchestration').sort()).toEqual(Object.keys(observed).sort());
      for (const [capability, cell] of Object.entries(census[surface])) {
        check(surface, capability, cell, observed[capability] ?? false);
      }
      const hooks = rt.calls('loadHooksConfig');
      if (hookDirectories[surface] !== undefined) {
        expect(hooks, `${surface}/userHooks: load user hook config, or record why not`).toHaveLength(1);
        const options = (hooks[0]?.args[0] ?? {}) as { cwd?: string };
        expect(options.cwd ?? 'host-cwd', `${surface}/userHooks directory drift: update wiring or census with rationale`).toBe(hookDirectories[surface]);
      }
    });
  }
});

// Discovery includes SDK/child/probe constructors: explicitly account for them
// rather than silently excluding whole directories that could gain a surface.
const expectedSites = [
  'agent/daemon/session-spawn.ts:AgentSession',
  'agent/query.ts:AgentSession',
  'agent/session/create-wired-executors.ts:wireExecutors',
  'agent/subagent/fork-model-fallback.ts:AgentSession',
  'agent/subagent/fork-wiring.ts:AgentSession',
  'cli/commands/acp.session.ts:AgentSession', 'cli/commands/acp.session.ts:wireExecutors',
  'cli/commands/chat.session-setup.ts:AgentSession', 'cli/commands/chat.session-setup.ts:wireExecutors',
  'cli/commands/daemon-session-factory.ts:AgentSession', 'cli/commands/daemon-session-factory.ts:wireExecutors',
  'cli/commands/interactive/bootstrap-infra.ts:wireExecutors',
  'cli/commands/interactive/bootstrap-session-builder.ts:AgentSession',
  'cli/commands/status.ts:AgentSession',
  'telegram/construct-session.ts:AgentSession', 'telegram/wire-telegram-executors.ts:wireExecutors',
  'web-server/session-owner.ts:AgentSession', 'web-server/session-owner.wiring.ts:wireExecutors',
].sort();
