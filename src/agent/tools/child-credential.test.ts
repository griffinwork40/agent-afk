/**
 * Tests for the fork-time child credential fallback.
 *
 * Run with: pnpm test src/agent/tools/child-credential.test.ts
 */

import { describe, expect, it } from 'vitest';
import {
  applyManagerApiKeyFallback,
  applyParentCredentialFallback,
  isAnthropicCredential,
} from './child-credential.js';

// Anthropic-routed child model; OpenAI-routed child model; xAI-routed child model.
// If providerForModel's routing ever changes for these, the gating assertions break loudly.
const ANTHROPIC_CHILD = 'sonnet';
const OPENAI_CHILD = 'gpt-5';
const XAI_CHILD = 'grok-4.5';

const ANTHROPIC_OAUTH = 'sk-ant-oat01-EXAMPLE';
const ANTHROPIC_API = 'sk-ant-api03-EXAMPLE';
const OPENAI_KEY = 'sk-proj-EXAMPLE';
const XAI_KEY = 'xai-fake-key-EXAMPLE';

describe('isAnthropicCredential', () => {
  it('accepts sk-ant-oat (OAuth) and sk-ant-api (API key) tokens', () => {
    expect(isAnthropicCredential(ANTHROPIC_OAUTH)).toBe(true);
    expect(isAnthropicCredential(ANTHROPIC_API)).toBe(true);
  });

  it('rejects OpenAI-shaped, empty, and undefined credentials', () => {
    expect(isAnthropicCredential(OPENAI_KEY)).toBe(false);
    expect(isAnthropicCredential('')).toBe(false);
    expect(isAnthropicCredential(undefined)).toBe(false);
  });
});

describe('applyParentCredentialFallback', () => {
  it('returns the freshly-resolved credential unchanged when non-empty', () => {
    // Even when the parent credential differs, a successful per-model
    // resolution always wins — no fallback.
    const out = applyParentCredentialFallback({
      childModel: ANTHROPIC_CHILD,
      resolved: 'sk-ant-oat01-RESOLVED',
      parentApiKey: 'sk-ant-oat01-PARENT',
    });
    expect(out).toBe('sk-ant-oat01-RESOLVED');
  });

  it('falls back to an Anthropic-shaped parent OAuth token when resolution is empty (the expired-keychain case)', () => {
    expect(
      applyParentCredentialFallback({
        childModel: ANTHROPIC_CHILD,
        resolved: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBe(ANTHROPIC_OAUTH);
  });

  it('falls back to an Anthropic-shaped parent API key when resolution is empty', () => {
    expect(
      applyParentCredentialFallback({
        childModel: ANTHROPIC_CHILD,
        resolved: '',
        parentApiKey: ANTHROPIC_API,
      }),
    ).toBe(ANTHROPIC_API);
  });

  it('does NOT forward an OpenAI-shaped parent credential to an Anthropic child (anti-leak)', () => {
    expect(
      applyParentCredentialFallback({
        childModel: ANTHROPIC_CHILD,
        resolved: undefined,
        parentApiKey: OPENAI_KEY,
      }),
    ).toBeUndefined();
  });

  it('does NOT forward an Anthropic parent credential to an OpenAI-routed child (anti-leak, #640 invariant)', () => {
    expect(
      applyParentCredentialFallback({
        childModel: OPENAI_CHILD,
        resolved: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBeUndefined();
  });

  it('leaves an OpenAI child credential-less by returning the empty resolution unchanged', () => {
    // OpenAI children resolve via their own auth chain; the fallback must be a
    // no-op for them regardless of parent shape.
    expect(
      applyParentCredentialFallback({
        childModel: OPENAI_CHILD,
        resolved: undefined,
        parentApiKey: OPENAI_KEY,
      }),
    ).toBeUndefined();
  });

  it('returns undefined when resolution is empty and there is no parent credential', () => {
    expect(
      applyParentCredentialFallback({
        childModel: ANTHROPIC_CHILD,
        resolved: undefined,
        parentApiKey: undefined,
      }),
    ).toBeUndefined();
  });
});

describe('applyManagerApiKeyFallback', () => {
  it('preserves an explicit non-empty config key (caller wins), regardless of provider', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: OPENAI_KEY,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBe(OPENAI_KEY);
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: ANTHROPIC_API,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBe(ANTHROPIC_API);
  });

  it('never leaks an Anthropic-shaped parent credential to an OpenAI-routed child (the forkSubagent leak)', () => {
    // The exact composition-boundary bug: the executor cleared apiKey
    // (configApiKey === undefined) and the manager's fallback used to
    // reintroduce the Anthropic parent key. Must resolve to undefined.
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBeUndefined();
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_API,
      }),
    ).toBeUndefined();
  });

  it('treats an empty-string config key as absent (matching the legacy || semantics)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: '',
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBeUndefined();
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: '',
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBe(ANTHROPIC_OAUTH);
  });

  it('fails closed for an OpenAI-shaped parent key with no parentProvider — even to an OpenAI child (#438)', () => {
    // Without parentProvider the parent's provider is unknowable (a bare/sk-proj
    // key could be OpenAI OR a local Anthropic-shim), so inheritance is refused
    // even though the child here is OpenAI. Callers enable same-provider
    // inheritance by supplying parentModel — see the provider-identity gate below.
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: OPENAI_KEY,
      }),
    ).toBeUndefined();
  });

  it('lets an sk-ant parent credential flow to an Anthropic-routed child (forward key-shape path, no parentProvider)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBe(ANTHROPIC_OAUTH);
  });

  it('returns undefined when neither config nor parent credential exists', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: undefined,
      }),
    ).toBeUndefined();
  });
});

// Both-direction gate: when the manager supplies `parentProvider` (derived once
// from the parent model), inheritance is gated on provider identity — never on
// key shape. This closes the reverse leak (OpenAI parent key → Anthropic child)
// that the key-shape-only guard above could not detect.
describe('applyManagerApiKeyFallback — provider-identity gate (parentProvider)', () => {
  // A local-Anthropic-shim key: routes to anthropic-direct but is NOT sk-ant-
  // shaped, so a key-shape guard cannot recognize it — only the provider can.
  const LOCAL_SHIM_KEY = 'local-shim-secret-123';

  it('never leaks an OpenAI parent credential to an Anthropic-routed child (the reverse leak)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: OPENAI_KEY,
        parentProvider: 'openai-compatible',
      }),
    ).toBeUndefined();
  });

  it('never leaks an Anthropic parent credential to an OpenAI-routed child', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
        parentProvider: 'anthropic',
      }),
    ).toBeUndefined();
  });

  it('inherits the parent credential for a same-provider child (both directions)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: OPENAI_KEY,
        parentProvider: 'openai-compatible',
      }),
    ).toBe(OPENAI_KEY);
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
        parentProvider: 'anthropic',
      }),
    ).toBe(ANTHROPIC_OAUTH);
  });

  it('inherits a non-sk-ant local-shim key for an Anthropic child (provider gate, not shape)', () => {
    // Proves the identity gate preserves the local-Anthropic-shim inheritance
    // path without any key-shape sniffing — the key here is unrecognizable by
    // isAnthropicCredential, so only parentProvider makes this correct.
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: LOCAL_SHIM_KEY,
        parentProvider: 'anthropic',
      }),
    ).toBe(LOCAL_SHIM_KEY);
  });

  it('lets an explicit child key win even when parentProvider mismatches', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: ANTHROPIC_API,
        parentApiKey: OPENAI_KEY,
        parentProvider: 'openai-compatible',
      }),
    ).toBe(ANTHROPIC_API);
  });

  it('treats xai and xai-oauth as the same credential family for inheritance', () => {
    const XAI_KEY = 'xai-metered-key';
    expect(
      applyManagerApiKeyFallback({
        childModel: 'grok-4.5',
        configApiKey: undefined,
        parentApiKey: XAI_KEY,
        parentProvider: 'xai',
      }),
    ).toBe(XAI_KEY);
    // Child forced to xai-oauth still same family as parent xai.
    expect(
      applyManagerApiKeyFallback({
        childModel: 'grok-4.5',
        configApiKey: undefined,
        parentApiKey: XAI_KEY,
        parentProvider: 'xai-oauth',
      }),
    ).toBe(XAI_KEY);
  });
});

// Credential-backstop scenarios: the compose bug that triggered this fix.
// A REPL launched with AFK_MODEL=claude-opus-5-5 (Anthropic credential source)
// and --model gpt-6.1-sol (OpenAI routing model) caused compose to build a
// SubagentManager with parentModel=gpt-6.1-sol. That resolved parentProvider=
// openai-compatible, sameCredentialFamily(openai-compatible, openai-compatible)
// returned true for OpenAI children, and the sk-ant-… token was forwarded → 401.
// The fix (credentialModel field in ComposeExecutorContext) ensures parentModel
// is always the credential's source model, not the session's routing model.
// These tests assert the applyManagerApiKeyFallback behaviour that defends the
// backstop at the SubagentManager level when parentProvider IS supplied.
describe('applyManagerApiKeyFallback — credential-backstop (compose bug)', () => {
  it('rejects an sk-ant parent credential when parentProvider is openai-compatible and child is OpenAI', () => {
    // This is the exact compose-bug path: apiKey resolved from an Anthropic
    // credential source but the manager was told parentProvider=openai-compatible
    // (from the wrong routing model). The key-shape guard cannot catch this
    // because parentProvider is explicit. sameCredentialFamily(openai-compatible,
    // openai-compatible) returns true — the manager's parentModel is wrong.
    // After the credentialModel fix in wire-executors.ts and compose-executor.ts,
    // parentProvider will be 'anthropic' for this credential, so this
    // test documents the INCORRECT wiring that the fix prevents.
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
        parentProvider: 'openai-compatible',
      }),
    // When parentProvider is 'openai-compatible' but the key is sk-ant-…,
    // sameCredentialFamily(openai-compatible, openai-compatible) returns true
    // and the key leaks. The fix is upstream (correct parentProvider); this
    // assertion documents the failure mode when wiring is wrong.
    ).toBeUndefined();
  });

  it('forwards an sk-ant key to an Anthropic child when parentProvider is anthropic-direct', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
        parentProvider: 'anthropic',
      }),
    ).toBe(ANTHROPIC_OAUTH);
  });

  it('forwards a non-sk-ant OpenAI key to an OpenAI child when parentProvider is openai-compatible', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: OPENAI_KEY,
        parentProvider: 'openai-compatible',
      }),
    ).toBe(OPENAI_KEY);
  });

  it('explicit configApiKey always wins regardless of provider mismatch', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: OPENAI_KEY,
        parentApiKey: ANTHROPIC_OAUTH,
        parentProvider: 'openai-compatible',
      }),
    ).toBe(OPENAI_KEY);
  });
});

// --- Issue #6097: xAI child must NOT inherit an Anthropic parent credential ---
// grok-* routes to 'xai', not 'openai-compatible', so the original
// `providerForModel(childModel) === 'openai-compatible'` guard did NOT fire —
// the fallback returned the sk-ant-… key to the xAI child.
describe('applyParentCredentialFallback — xAI child (#6097)', () => {
  it('does NOT forward an Anthropic OAuth token to a grok child (the #6097 leak)', () => {
    // This was the exact bug: grok-4.5 → 'xai', not 'openai-compatible', so
    // the guard was bypassed and sk-ant-… reached XaiProvider.query.
    expect(
      applyParentCredentialFallback({
        childModel: XAI_CHILD,
        resolved: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBeUndefined();
  });

  it('does NOT forward an Anthropic API key to a grok child', () => {
    expect(
      applyParentCredentialFallback({
        childModel: XAI_CHILD,
        resolved: undefined,
        parentApiKey: ANTHROPIC_API,
      }),
    ).toBeUndefined();
  });

  it('does NOT forward an xAI parent key to a grok child (xAI key is not Anthropic-shaped, resolved is empty)', () => {
    // An xAI parent key should not flow through applyParentCredentialFallback —
    // that helper is ONLY the expired-keychain fallback for Anthropic children.
    // Same-provider xAI inheritance happens via applyManagerApiKeyFallback.
    expect(
      applyParentCredentialFallback({
        childModel: XAI_CHILD,
        resolved: undefined,
        parentApiKey: XAI_KEY,
      }),
    ).toBeUndefined();
  });

  it('returns an already-resolved xAI credential unchanged (non-empty resolved wins)', () => {
    // A freshly-resolved xAI key passes through regardless — no fallback needed.
    expect(
      applyParentCredentialFallback({
        childModel: XAI_CHILD,
        resolved: XAI_KEY,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBe(XAI_KEY);
  });
});

// --- applyManagerApiKeyFallback: xAI same-family inheritance must keep working ---
describe('applyManagerApiKeyFallback — xAI same-family inheritance (#6097)', () => {
  it('inherits an xAI parent key for a grok child when parentProvider is xai', () => {
    // Same-provider inheritance must still work via the manager path.
    expect(
      applyManagerApiKeyFallback({
        childModel: XAI_CHILD,
        configApiKey: undefined,
        parentApiKey: XAI_KEY,
        parentProvider: 'xai',
      }),
    ).toBe(XAI_KEY);
  });

  it('inherits an xAI parent key for a grok child when parentProvider is xai-oauth (same family)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: XAI_CHILD,
        configApiKey: undefined,
        parentApiKey: XAI_KEY,
        parentProvider: 'xai-oauth',
      }),
    ).toBe(XAI_KEY);
  });

  it('does NOT leak an Anthropic parent key to a grok child via manager path (parentProvider=anthropic)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: XAI_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
        parentProvider: 'anthropic',
      }),
    ).toBeUndefined();
  });

  it('does NOT leak an xAI parent key to an Anthropic child (cross-provider manager path)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: XAI_KEY,
        parentProvider: 'xai',
      }),
    ).toBeUndefined();
  });

  it('explicit configApiKey always wins for a grok child', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: XAI_CHILD,
        configApiKey: XAI_KEY,
        parentApiKey: ANTHROPIC_OAUTH,
        parentProvider: 'anthropic',
      }),
    ).toBe(XAI_KEY);
  });
});

// Fail-closed contract (#438): when the manager is built WITHOUT parentModel,
// `parentProvider` is undefined. For a non-`sk-ant` parent key the provider is
// then unknowable, so inheritance is refused outright — this makes the
// reverse-direction (OpenAI parent key → Anthropic child) leak guard hold even
// for callers that never supplied parentModel. The `sk-ant-` forward path is
// deliberately retained.
describe('applyManagerApiKeyFallback — fail-closed on unknown provider (#438)', () => {
  // A local-Anthropic-shim key: not sk-ant-shaped, so with no parentProvider its
  // provider cannot be proven and it must NOT be inherited across the boundary.
  const LOCAL_SHIM_KEY = 'local-shim-secret-123';

  it('refuses a non-sk-ant parent key for an Anthropic child when parentProvider is absent (the #438 reverse leak)', () => {
    // The core bug: an OpenAI parent key with no parentProvider used to inherit
    // unconditionally into an Anthropic child. It must now resolve to undefined.
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: OPENAI_KEY,
      }),
    ).toBeUndefined();
    // Same for an unrecognizable local-shim-shaped key: without parentProvider
    // we cannot prove it belongs to the Anthropic provider, so fail closed.
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: LOCAL_SHIM_KEY,
      }),
    ).toBeUndefined();
  });

  it('still inherits an sk-ant parent key for an Anthropic child without parentProvider (forward key-shape path retained)', () => {
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: ANTHROPIC_OAUTH,
      }),
    ).toBe(ANTHROPIC_OAUTH);
  });

  it('re-enables same-provider inheritance once parentModel (→ parentProvider) is supplied', () => {
    // The OpenAI→OpenAI case that now fails closed above resolves correctly the
    // moment the caller supplies parentProvider (derived from parentModel).
    expect(
      applyManagerApiKeyFallback({
        childModel: OPENAI_CHILD,
        configApiKey: undefined,
        parentApiKey: OPENAI_KEY,
        parentProvider: 'openai-compatible',
      }),
    ).toBe(OPENAI_KEY);
    // And a non-sk-ant local-shim key inherits into an Anthropic child when the
    // provider is known — proving fail-closed only blocks the UNKNOWN case.
    expect(
      applyManagerApiKeyFallback({
        childModel: ANTHROPIC_CHILD,
        configApiKey: undefined,
        parentApiKey: LOCAL_SHIM_KEY,
        parentProvider: 'anthropic',
      }),
    ).toBe(LOCAL_SHIM_KEY);
  });
});
