import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHILD_ALLOWED_TOOLS,
  RECON_ALLOWED_TOOLS,
  DEFAULT_MAX_NESTING_DEPTH,
  DEFAULT_READ_ONLY_SKILLS,
  MAX_NESTING_DEPTH_CEILING,
  buildReadOnlyReconProvider,
  buildSkillRestrictedProvider,
  createChildProviderFactory,
  resolveMaxNestingDepth,
} from './nesting.js';
import type { SubagentExecutor } from './subagent-executor.js';
import { ENV_REGISTRY } from '../../config/env.js';
import { checkToolPermission } from './permissions.js';
import { READ_ONLY_PHASE_TOOLS } from '../tool-category.js';

describe('CHILD_ALLOWED_TOOLS', () => {
  it("includes 'memory_search'", () => {
    expect(CHILD_ALLOWED_TOOLS).toContain('memory_search');
  });

  it("includes 'memory_update' (target:fact writes are safe; hot writes blocked by hook)", () => {
    // memory_update is now allowed so sub-agents can persist findings to the
    // fact archive (target:"fact"). Writing to target:"hot" (HOT.md — injected
    // into every future session's system prompt) is blocked at runtime by the
    // createChildMemoryHotBlockHook PreToolUse hook in default-hook-registry.ts.
    expect(CHILD_ALLOWED_TOOLS).toContain('memory_update');
  });

  it("does NOT include 'procedure_write'", () => {
    // procedure_write is a write path; per-skill opt-in via a
    // buildPhaseRestrictedProvider-style builder is the intended route.
    expect(CHILD_ALLOWED_TOOLS).not.toContain('procedure_write');
  });

  it("includes 'agent' and 'skill'", () => {
    expect(CHILD_ALLOWED_TOOLS).toContain('agent');
    expect(CHILD_ALLOWED_TOOLS).toContain('skill');
  });

  it("does NOT include 'compose'", () => {
    // compose is excluded to prevent unbounded DAG fan-out from child nodes.
    expect(CHILD_ALLOWED_TOOLS).not.toContain('compose');
  });

  it("includes 'state_get' and 'state_query'", () => {
    expect(CHILD_ALLOWED_TOOLS).toContain('state_get');
    expect(CHILD_ALLOWED_TOOLS).toContain('state_query');
  });

  it("does NOT include 'state_put' or 'state_delete'", () => {
    expect(CHILD_ALLOWED_TOOLS).not.toContain('state_put');
    expect(CHILD_ALLOWED_TOOLS).not.toContain('state_delete');
  });

  it('contains no duplicate tool names', () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const name of CHILD_ALLOWED_TOOLS) {
      if (seen.has(name)) duplicates.push(name);
      seen.add(name);
    }
    expect(duplicates).toEqual([]);
  });
});

describe('RECON_ALLOWED_TOOLS — no-duplicates regression', () => {
  // Mirrors the CHILD_ALLOWED_TOOLS duplicate guard above (#5301).
  // RECON_ALLOWED_TOOLS is composed from several spread sources and is subject
  // to the same class of duplicate-entry error that was fixed in #5283.
  it('contains no duplicate tool names', () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const name of RECON_ALLOWED_TOOLS) {
      if (seen.has(name)) duplicates.push(name);
      seen.add(name);
    }
    expect(duplicates).toEqual([]);
  });
});

describe('buildSkillRestrictedProvider', () => {
  it('returns a provider without throwing for a valid allowedTools list', () => {
    const provider = buildSkillRestrictedProvider(['read_file', 'grep', 'glob'], 'sonnet');
    expect(provider).toBeDefined();
    expect(typeof provider.query).toBe('function');
  });

  it('returns a provider for undefined model (falls back to Anthropic)', () => {
    const provider = buildSkillRestrictedProvider(['read_file'], undefined);
    expect(provider).toBeDefined();
  });

  it('returns a provider for an OpenAI-routed model', () => {
    const provider = buildSkillRestrictedProvider(['read_file', 'bash'], 'gpt-4o');
    expect(provider).toBeDefined();
    expect(typeof provider.query).toBe('function');
  });

  it('enforces the allowlist via checkToolPermission on the provider permissions', () => {
    // This test verifies the structural guarantee: permissions.allowedTools is
    // exactly what was passed in, so the dispatcher will block disallowed tools.
    const allowedTools = ['read_file', 'grep', 'glob', 'list_directory'];
    // We can't call provider.query() without an API key, but we CAN verify
    // that checkToolPermission with the same allowedTools list correctly
    // allows/blocks tools — which is what the provider passes to the dispatcher.
    const config = { allowedTools };
    expect(checkToolPermission('read_file', config).allowed).toBe(true);
    expect(checkToolPermission('grep', config).allowed).toBe(true);
    expect(checkToolPermission('edit_file', config).allowed).toBe(false);
    expect(checkToolPermission('write_file', config).allowed).toBe(false);
    expect(checkToolPermission('bash', config).allowed).toBe(false);
  });

  it('does NOT include CHILD_ALLOWED_TOOLS write tools when a narrow list is given', () => {
    // Regression guard: a skill declaring `tools: read_file, grep` must NOT
    // silently inherit edit_file / write_file from CHILD_ALLOWED_TOOLS.
    const narrowList = ['read_file', 'grep'];
    const config = { allowedTools: narrowList };
    expect(checkToolPermission('edit_file', config).allowed).toBe(false);
    expect(checkToolPermission('write_file', config).allowed).toBe(false);
    // But the declared tools are allowed
    expect(checkToolPermission('read_file', config).allowed).toBe(true);
    expect(checkToolPermission('grep', config).allowed).toBe(true);
  });

  it('blocks ALL tools when called with an empty allowlist (fail-closed enforcement)', () => {
    // M3: end-to-end enforcement test — proves the gate fires.
    //
    // Invariant: buildSkillRestrictedProvider([]) produces a provider whose
    // permissions.allowedTools = [] which causes checkToolPermission to deny
    // every tool. This is the fail-closed contract: a SKILL.md `tools:` field
    // that resolves to zero valid tools MUST block everything, not silently grant
    // full CHILD_ALLOWED_TOOLS access.
    //
    // We drive the enforcement through checkToolPermission with the same
    // allowedTools list the provider would pass to the dispatcher — the
    // same seam used by the existing 'enforces the allowlist via checkToolPermission'
    // test above, and the cleanest no-network path available.
    const provider = buildSkillRestrictedProvider([], 'sonnet');
    expect(provider).toBeDefined();

    // The provider passes { allowedTools: [] } to the dispatcher via its
    // permissions field. Verify that checkToolPermission correctly blocks
    // every tool when the list is empty.
    const config = { allowedTools: [] as string[] };
    expect(checkToolPermission('read_file', config).allowed).toBe(false);
    expect(checkToolPermission('grep', config).allowed).toBe(false);
    expect(checkToolPermission('edit_file', config).allowed).toBe(false);
    expect(checkToolPermission('bash', config).allowed).toBe(false);
    expect(checkToolPermission('write_file', config).allowed).toBe(false);
    expect(checkToolPermission('agent', config).allowed).toBe(false);
    expect(checkToolPermission('skill', config).allowed).toBe(false);
  });
});

describe('RECON_ALLOWED_TOOLS (read-only skill child allowlist)', () => {
  it("EXCLUDES 'write_file' and 'edit_file' (the file-mutation tools)", () => {
    // This is the tool half of read-only-skill enforcement: a read-only skill's
    // forked child cannot mutate files because these tools are not in the
    // allowlist `checkToolPermission` consults.
    expect(RECON_ALLOWED_TOOLS).not.toContain('write_file');
    expect(RECON_ALLOWED_TOOLS).not.toContain('edit_file');
  });

  it("INCLUDES 'bash' (read-only recon needs git status/log/diff)", () => {
    // bash is admitted but gated by the dispatcher's readOnlyBash classifier —
    // mutating bash is blocked at execution time, read-only bash passes.
    expect(RECON_ALLOWED_TOOLS).toContain('bash');
  });

  it("INCLUDES 'agent' and 'skill' (surveyor fan-out)", () => {
    expect(RECON_ALLOWED_TOOLS).toContain('agent');
    expect(RECON_ALLOWED_TOOLS).toContain('skill');
  });

  it("INCLUDES the core read tools", () => {
    for (const t of ['read_file', 'grep', 'glob', 'list_directory', 'web_scrape', 'memory_search']) {
      expect(RECON_ALLOWED_TOOLS).toContain(t);
    }
  });

  it("INCLUDES 'get_runtime_state' (via AWARENESS_TOOL_NAMES)", () => {
    expect(RECON_ALLOWED_TOOLS).toContain('get_runtime_state');
  });

  it("includes 'state_get' and 'state_query'", () => {
    expect(RECON_ALLOWED_TOOLS).toContain('state_get');
    expect(RECON_ALLOWED_TOOLS).toContain('state_query');
  });

  it("does NOT include state write tools", () => {
    expect(RECON_ALLOWED_TOOLS).not.toContain('state_put');
    // state_cas removed
    expect(RECON_ALLOWED_TOOLS).not.toContain('state_delete');
  });

  it('EXCLUDES side-effecting + environment tools', () => {
    for (const t of [
      'send_telegram',
      'ask_question',
      'browser_open',
      'browser_act',
      'create_schedule',
      'update_schedule',
      'cancel_schedule',
    ]) {
      expect(RECON_ALLOWED_TOOLS).not.toContain(t);
    }
  });

  it('the allowlist actually DENIES write_file / edit_file through checkToolPermission', () => {
    // Close the loop: the dispatcher's permission gate is what enforces the
    // allowlist, and it reads exactly this array. A read-only skill's child
    // provider is constructed with `permissions.allowedTools = RECON_ALLOWED_TOOLS`.
    const permissions = { allowedTools: [...RECON_ALLOWED_TOOLS] };
    expect(checkToolPermission('write_file', permissions).allowed).toBe(false);
    expect(checkToolPermission('edit_file', permissions).allowed).toBe(false);
    // ...and ALLOWS the recon tools.
    expect(checkToolPermission('read_file', permissions).allowed).toBe(true);
    expect(checkToolPermission('bash', permissions).allowed).toBe(true);
    expect(checkToolPermission('agent', permissions).allowed).toBe(true);
  });
});

describe('checkToolPermission — workspace_publish under a read-only phase context (PR #1213)', () => {
  // Regression (PR #1213): workspace_publish is listed in READ_ONLY_PHASE_TOOLS
  // so that read-only spec/research/plan phases (mint) can seed sibling findings
  // via the workspace. If it were absent, the provider's permission gate would
  // deny it in any phase-restricted fork, silently dropping all workspace
  // findings from the preamble for those forks.
  //
  // The test drives enforcement through checkToolPermission with
  // { allowedTools: READ_ONLY_PHASE_TOOLS } — exactly the shape that
  // SubagentManager.forkSubagent passes to the dispatcher when phaseRole is
  // 'read-only'. This is the same no-network seam the RECON_ALLOWED_TOOLS tests
  // above use (permissions.allowedTools → checkToolPermission).
  it("allows 'workspace_publish' when allowedTools is READ_ONLY_PHASE_TOOLS", () => {
    const config = { allowedTools: [...READ_ONLY_PHASE_TOOLS] };
    const result = checkToolPermission('workspace_publish', config);
    expect(result.allowed).toBe(true);
  });

  it("still denies 'write_file' and 'edit_file' under the same read-only phase context", () => {
    const config = { allowedTools: [...READ_ONLY_PHASE_TOOLS] };
    expect(checkToolPermission('write_file', config).allowed).toBe(false);
    expect(checkToolPermission('edit_file', config).allowed).toBe(false);
  });

  it("READ_ONLY_PHASE_TOOLS contains 'workspace_publish' (membership invariant)", () => {
    // Belt-and-suspenders: if workspace_publish is ever removed from the
    // constant, this fails loudly before the checkToolPermission tests even run.
    expect(READ_ONLY_PHASE_TOOLS).toContain('workspace_publish');
  });
});

describe('buildReadOnlyReconProvider allowlist override (issue #499 finding 2)', () => {
  // Both provider classes store the resolved allowlist, readOnlyBash, and
  // readOnlyMemory as private fields. Introspect them directly — the same
  // no-network seam the baseURL tests use for `providerOpts`.
  const allowedOf = (provider: unknown): string[] =>
    (provider as { permissions: { allowedTools: string[] } }).permissions.allowedTools;
  const readOnlyBashOf = (provider: unknown): boolean =>
    (provider as { readOnlyBash: boolean }).readOnlyBash;
  const readOnlyMemoryOf = (provider: unknown): boolean =>
    (provider as { readOnlyMemory: boolean }).readOnlyMemory;

  it('defaults to the full RECON set when no allowlist is passed (backward compat)', () => {
    const provider = buildReadOnlyReconProvider('sonnet');
    expect(allowedOf(provider)).toEqual([...RECON_ALLOWED_TOOLS]);
  });

  it('restricts to the passed allowlist instead of the full RECON superset', () => {
    // A `read-only: true` + `tools: [bash]` skill forked at the depth cap must
    // get ONLY [bash] — not the whole RECON set (which would grant web_scrape
    // egress, read_file, etc. the SKILL.md never declared).
    const provider = buildReadOnlyReconProvider('sonnet', undefined, ['bash']);
    expect(allowedOf(provider)).toEqual(['bash']);
    expect(allowedOf(provider)).not.toContain('web_scrape');
    expect(allowedOf(provider)).not.toContain('read_file');
  });

  it('preserves the readOnlyBash + readOnlyMemory gates when narrowed', () => {
    // Least-privilege must NOT come at the cost of the mutating-bash gate: a
    // narrowed `tools: [bash]` child still needs readOnlyBash so the dispatcher
    // blocks mutating shell commands.
    const provider = buildReadOnlyReconProvider('sonnet', undefined, ['bash']);
    expect(readOnlyBashOf(provider)).toBe(true);
    expect(readOnlyMemoryOf(provider)).toBe(true);
  });

  it('materializes a fresh array so caller mutation cannot bleed across siblings', () => {
    const shared = ['read_file', 'bash'];
    const provider = buildReadOnlyReconProvider('sonnet', undefined, shared);
    shared.push('write_file');
    expect(allowedOf(provider)).toEqual(['read_file', 'bash']);
  });
});

describe('createChildProviderFactory — readOnlyState invariant', () => {
  // Children must never write to the state store (state_put/cas/delete), but
  // they may write facts to the memory archive (memory_update target:"fact").
  // readOnlyState gates state writes independently of readOnlyMemory.
  const readOnlyStateOf = (provider: unknown): boolean =>
    (provider as { readOnlyState: boolean }).readOnlyState;

  it('sets readOnlyState: true on Anthropic-routed child providers', () => {
    const factory = createChildProviderFactory();
    const stubExecutor = { execute: () => Promise.resolve({ content: [] }) } as unknown as import('./subagent-executor.js').SubagentExecutor;
    const provider = factory({ childExecutor: stubExecutor, model: 'sonnet' });
    expect(readOnlyStateOf(provider)).toBe(true);
  });

  it('sets readOnlyState: true on OpenAI-compatible child providers', () => {
    const factory = createChildProviderFactory();
    const stubExecutor = { execute: () => Promise.resolve({ content: [] }) } as unknown as import('./subagent-executor.js').SubagentExecutor;
    const provider = factory({ childExecutor: stubExecutor, model: 'gpt-4o' });
    // OpenAI-compatible provider stores options in providerOpts
    const opts = (provider as unknown as { providerOpts: { readOnlyState?: boolean } }).providerOpts;
    expect(opts.readOnlyState).toBe(true);
  });
});

describe('DEFAULT_READ_ONLY_SKILLS', () => {
  it("contains 'ground-state'", () => {
    expect(DEFAULT_READ_ONLY_SKILLS.has('ground-state')).toBe(true);
  });

  it('does not contain an arbitrary skill name', () => {
    expect(DEFAULT_READ_ONLY_SKILLS.has('mint')).toBe(false);
  });
});

describe('restricted builders thread openaiBaseUrl into the OpenAI client baseURL', () => {
  // Regression: a deep OpenAI-routed subagent built via these restricted/depth-cap
  // builders must point at the configured endpoint, not default to api.openai.com
  // (where a non-OpenAI key 401s as "Incorrect API key provided"). Complements the
  // query-time fallback in openai-compatible/base-url.ts. Mirrors the providerOpts
  // baseURL introspection in providers/routing.test.ts.
  const bakedBaseURL = (provider: unknown): string | undefined =>
    (provider as { providerOpts: { baseURL?: string } }).providerOpts.baseURL;

  it('buildReadOnlyReconProvider bakes openaiBaseUrl into an OpenAI-routed child', () => {
    const provider = buildReadOnlyReconProvider('gpt-4o', 'https://opencode.ai/zen/go/v1');
    expect(bakedBaseURL(provider)).toBe('https://opencode.ai/zen/go/v1');
  });

  it('buildReadOnlyReconProvider leaves baseURL unset when no openaiBaseUrl is given', () => {
    const provider = buildReadOnlyReconProvider('gpt-4o');
    expect(bakedBaseURL(provider)).toBeUndefined();
  });

  it('buildSkillRestrictedProvider bakes openaiBaseUrl into an OpenAI-routed child', () => {
    const provider = buildSkillRestrictedProvider(
      ['read_file'],
      'gpt-4o',
      false,
      'https://opencode.ai/zen/go/v1',
    );
    expect(bakedBaseURL(provider)).toBe('https://opencode.ai/zen/go/v1');
  });

  it('buildSkillRestrictedProvider leaves baseURL unset when no openaiBaseUrl is given', () => {
    const provider = buildSkillRestrictedProvider(['read_file'], 'gpt-4o');
    expect(bakedBaseURL(provider)).toBeUndefined();
  });
});

// resolveMaxNestingDepth is snapshotted by root wiring and remains the fallback
// for directly constructed executors. Pure-function contract, mirroring
// resolveSubagentTimeoutMs: unset/empty/invalid → default, valid int
// within [0, MAX_NESTING_DEPTH_CEILING] → that value, 0 → 0 (nesting disabled).
describe('resolveMaxNestingDepth (AFK_MAX_NESTING_DEPTH)', () => {
  const KEY = 'AFK_MAX_NESTING_DEPTH';
  let original: string | undefined;
  beforeEach(() => {
    original = process.env[KEY];
    delete process.env[KEY];
  });
  afterEach(() => {
    if (original !== undefined) process.env[KEY] = original;
    else delete process.env[KEY];
  });

  it('returns DEFAULT_MAX_NESTING_DEPTH when unset', () => {
    expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
  });

  it('returns DEFAULT_MAX_NESTING_DEPTH when empty / whitespace', () => {
    process.env[KEY] = '';
    expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
    process.env[KEY] = '   ';
    expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
  });

  it('parses a valid integer below the default', () => {
    process.env[KEY] = '1';
    expect(resolveMaxNestingDepth()).toBe(1);
  });

  it('parses a valid integer above the default, up to the ceiling', () => {
    process.env[KEY] = String(MAX_NESTING_DEPTH_CEILING);
    expect(resolveMaxNestingDepth()).toBe(MAX_NESTING_DEPTH_CEILING);
  });

  it('treats 0 as the explicit "disable nested delegation" escape hatch', () => {
    process.env[KEY] = '0';
    expect(resolveMaxNestingDepth()).toBe(0);
  });

  it('falls back to the default on a negative value', () => {
    process.env[KEY] = '-1';
    expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
  });

  it('falls back to the default above the ceiling', () => {
    // The typo case the ceiling exists for: `30` for `3` would turn one
    // dispatch into an unbounded fan-out tree against a shared rate limit.
    process.env[KEY] = String(MAX_NESTING_DEPTH_CEILING + 1);
    expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
    process.env[KEY] = '30';
    expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
  });

  it('ignores AFK_DELEGATION_PROFILE when AFK_MAX_NESTING_DEPTH is parseable but above the ceiling', () => {
    // Regression guard (F1): a parseable but out-of-range depth (e.g. "7") must
    // return DEFAULT_MAX_NESTING_DEPTH, NOT the profile depth. Previously the
    // parseable-but-invalid branch fell through to the profile lookup, so
    // AFK_MAX_NESTING_DEPTH=7 + AFK_DELEGATION_PROFILE=deep would silently
    // return 5 (the deep profile\'s maxNestingDepth) instead of 3.
    const PROFILE_KEY = 'AFK_DELEGATION_PROFILE';
    const savedProfile = process.env[PROFILE_KEY];
    process.env[PROFILE_KEY] = 'deep'; // deep profile maxNestingDepth = 5
    process.env[KEY] = String(MAX_NESTING_DEPTH_CEILING + 1); // "7" — above ceiling
    try {
      expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH); // 3, not 5
    } finally {
      if (savedProfile !== undefined) process.env[PROFILE_KEY] = savedProfile;
      else delete process.env[PROFILE_KEY];
    }
  });

  it('falls back to the default on unparseable garbage', () => {
    process.env[KEY] = 'not-a-number';
    expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
  });

  it.each(['0.5', '0x5', '0b10', '1oops'])(
    'falls back to the default for non-decimal input %s',
    (malformed) => {
      process.env[KEY] = malformed;
      expect(resolveMaxNestingDepth()).toBe(DEFAULT_MAX_NESTING_DEPTH);
    },
  );

  it('keeps the ENV_REGISTRY documented default in lockstep with the constant', () => {
    // Guards against DEFAULT_MAX_NESTING_DEPTH drifting from the registry
    // `default` string that feeds docs/env-registry.{json,md}.
    const entry = ENV_REGISTRY.find((e) => e.name === KEY);
    expect(entry?.default).toBe(String(DEFAULT_MAX_NESTING_DEPTH));
  });
});

// ── ground-state scope fix (#5013 item 4) ───────────────────────────────────
// The isGroundStateSession flag must be set ONLY for ground-state forks, not
// for every read-only skill. The PR-as-landed bug: nesting.ts keyed the flag
// on `readOnlyBash === true`, which fires for ALL read-only skills.

describe('buildReadOnlyReconProvider — isGroundStateSession scoping (#5013)', () => {
  const isGroundStateOf = (provider: unknown): boolean =>
    (provider as { isGroundStateSession: boolean }).isGroundStateSession;
  const isGroundStateOfOAI = (provider: unknown): boolean => {
    const opts = (provider as { providerOpts: { isGroundStateSession?: boolean } }).providerOpts;
    return opts.isGroundStateSession === true;
  };

  it('does NOT set isGroundStateSession by default (non-ground-state read-only skill)', () => {
    // Any read-only skill that is NOT ground-state must NOT receive the prefix.
    const provider = buildReadOnlyReconProvider('sonnet');
    expect(isGroundStateOf(provider)).toBe(false);
  });

  it('sets isGroundStateSession when isGroundState=true (ground-state fork)', () => {
    const provider = buildReadOnlyReconProvider('sonnet', undefined, undefined, undefined, undefined, true);
    expect(isGroundStateOf(provider)).toBe(true);
  });

  it('does NOT set isGroundStateSession for OAI-routed non-ground-state fork', () => {
    const provider = buildReadOnlyReconProvider('gpt-4o', 'https://api.example.com');
    expect(isGroundStateOfOAI(provider)).toBe(false);
  });

  it('sets isGroundStateSession for OAI-routed ground-state fork', () => {
    const provider = buildReadOnlyReconProvider('gpt-4o', 'https://api.example.com', undefined, undefined, undefined, true);
    expect(isGroundStateOfOAI(provider)).toBe(true);
  });
});

describe('createChildProviderFactory — isGroundStateSession scoping (#5013)', () => {
  const stubExecutor = { execute: () => Promise.resolve({ content: [] }) } as unknown as SubagentExecutor;

  const isGroundStateOf = (provider: unknown): boolean =>
    (provider as { isGroundStateSession: boolean }).isGroundStateSession;
  const isGroundStateOfOAI = (provider: unknown): boolean => {
    const opts = (provider as { providerOpts: { isGroundStateSession?: boolean } }).providerOpts;
    return opts.isGroundStateSession === true;
  };

  it('does NOT set isGroundStateSession for a non-ground-state read-only skill (Anthropic)', () => {
    // A readOnly=true plugin skill (e.g. `research-agent`) must NOT get the prefix.
    const factory = createChildProviderFactory();
    const provider = factory({ childExecutor: stubExecutor, model: 'sonnet', readOnlyBash: true });
    expect(isGroundStateOf(provider)).toBe(false);
  });

  it('does NOT set isGroundStateSession for a named agent with readOnlyBash (Anthropic)', () => {
    // Named read-only agents (child-config.helpers.ts sets readOnlyBash) must NOT get prefix.
    const factory = createChildProviderFactory();
    const provider = factory({ childExecutor: stubExecutor, model: 'sonnet', readOnlyBash: true });
    expect(isGroundStateOf(provider)).toBe(false);
  });

  it('sets isGroundStateSession when isGroundState=true (Anthropic, ground-state fork)', () => {
    const factory = createChildProviderFactory();
    const provider = factory({ childExecutor: stubExecutor, model: 'sonnet', readOnlyBash: true, isGroundState: true });
    expect(isGroundStateOf(provider)).toBe(true);
  });

  it('does NOT set isGroundStateSession for a non-ground-state read-only skill (OAI)', () => {
    const factory = createChildProviderFactory();
    const provider = factory({ childExecutor: stubExecutor, model: 'gpt-4o', readOnlyBash: true });
    expect(isGroundStateOfOAI(provider)).toBe(false);
  });

  it('sets isGroundStateSession when isGroundState=true (OAI, ground-state fork)', () => {
    const factory = createChildProviderFactory();
    const provider = factory({ childExecutor: stubExecutor, model: 'gpt-4o', readOnlyBash: true, isGroundState: true });
    expect(isGroundStateOfOAI(provider)).toBe(true);
  });

  it('does NOT set isGroundStateSession for a non-read-only skill (Anthropic)', () => {
    // Write-capable skills must never receive the ground-state prefix.
    const factory = createChildProviderFactory();
    const provider = factory({ childExecutor: stubExecutor, model: 'sonnet' });
    expect(isGroundStateOf(provider)).toBe(false);
  });
});
