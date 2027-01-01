import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Module mocks ────────────────────────────────────────────────────────────

vi.mock('./config.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./config.js')>();
  return {
    ...original,
    loadCredential: vi.fn(),
  };
});

vi.mock('./auth-wizard.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./auth-wizard.js')>();
  return {
    ...original,
    runAuthWizard: vi.fn(),
  };
});

// providerForModel needs to be mockable — stub the providers module
vi.mock('../agent/providers/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../agent/providers/index.js')>();
  return {
    ...original,
    providerForModel: vi.fn(() => 'anthropic'),
  };
});

// The startup keychain-OAuth refresh is exercised by its own guard tests in
// credential-resolver.test.ts; here we only assert the detector WIRING (it is
// awaited before the sync loadCredential() read), so stub it out.
vi.mock('../agent/auth/credential-resolver.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../agent/auth/credential-resolver.js')>();
  return {
    ...original,
    preloadClaudeKeychainOAuth: vi.fn(async () => undefined),
  };
});

// dotenv config — prevent it from actually reading files during tests
vi.mock('dotenv', () => ({
  config: vi.fn(),
}));

// ─── Imports (after mocks are registered) ────────────────────────────────────

import { loadCredential } from './config.js';
import { runAuthWizard } from './auth-wizard.js';
import { providerForModel } from '../agent/providers/index.js';
import { preloadClaudeKeychainOAuth } from '../agent/auth/credential-resolver.js';
import { Command } from 'commander';
import { resetEnvConfigCache } from './config/env-tier.js';
import { runFirstRunDetector, needsCredentialGate } from './first-run.js';

// Parsed-command helper; alias/default-command behavior is exercised in the
// companion real-Commander suite rather than duplicated in an argv parser.
const commandFor = (name = 'interactive') => new Command(name);

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('needsCredentialGate', () => {
  it('does not gate utility commands', () => {
    expect(needsCredentialGate(commandFor('login'))).toBe(false);
    expect(needsCredentialGate(commandFor('doctor'))).toBe(false);
    expect(needsCredentialGate(commandFor('telegram'))).toBe(false);
  });

  it('does not gate pre-auth commands (login, doctor, config, status, …)', () => {
    for (const cmd of ['login', 'doctor', 'config', 'status', 'plugin', 'completion', 'update']) {
      expect(needsCredentialGate(commandFor(cmd))).toBe(false);
    }
  });

  it('gates commands that need a credential', () => {
    for (const cmd of ['chat', 'interactive', 'daemon', 'farm']) {
      expect(needsCredentialGate(commandFor(cmd))).toBe(true);
    }
  });

  it('gates bare invocation and program-flag-only invocation (REPL start)', () => {
    expect(needsCredentialGate(commandFor())).toBe(true);
    expect(needsCredentialGate(commandFor('interactive'))).toBe(true);
  });
});

describe('runFirstRunDetector', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let originalIsTTY: boolean | undefined;
  const originalStdoutTTY = process.stdout.isTTY;

  beforeEach(() => {
    originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    vi.stubEnv('AFK_DAEMON_TASK', undefined);
    vi.clearAllMocks();
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    // Restore original isTTY value
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalIsTTY,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTTY, configurable: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(['daemon', 'farm'])('never prompts unattended %s even with terminals', async (name) => {
    vi.mocked(loadCredential).mockReturnValue(undefined);
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue(undefined);
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    await runFirstRunDetector(commandFor(name));
    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('refuses a service-like redirected stdout even when stdin is a terminal', async () => {
    vi.mocked(loadCredential).mockReturnValue(undefined);
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue(undefined);
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    await runFirstRunDetector(commandFor());
    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith('agent-afk: No Anthropic credential found. Run `afk login` to authenticate.\n');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('skips the wizard when a credential is already present', async () => {
    vi.mocked(loadCredential).mockReturnValue('sk-ant-api03-existing-key');
    vi.mocked(providerForModel).mockReturnValue('anthropic');

    await runFirstRunDetector(commandFor());

    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it.each(['chat', 'interactive', 'daemon'])('%s needs no Anthropic credential with a local server', async (name) => {
    vi.stubEnv('AFK_LOCAL_BASE_URL', 'http://127.0.0.1:9');
    resetEnvConfigCache();
    vi.mocked(loadCredential).mockReturnValue(undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await runFirstRunDetector(commandFor(name));
      expect(exit).not.toHaveBeenCalled();
      expect(runAuthWizard).not.toHaveBeenCalled();
      expect(preloadClaudeKeychainOAuth).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
      vi.unstubAllEnvs();
      resetEnvConfigCache();
    }
  });

  it('skips the wizard when provider is not anthropic-direct', async () => {
    vi.mocked(loadCredential).mockReturnValue(undefined);
    vi.mocked(providerForModel).mockReturnValue('openai-compatible');

    await runFirstRunDetector(commandFor());

    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(preloadClaudeKeychainOAuth).not.toHaveBeenCalled();
    expect(loadCredential).not.toHaveBeenCalled();
  });

  it('writes to stderr and exits 1 when no credential and non-TTY', async () => {
    vi.mocked(loadCredential).mockReturnValue(undefined);
    vi.mocked(providerForModel).mockReturnValue('anthropic');

    // Force non-TTY environment
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
      writable: true,
    });

    await runFirstRunDetector(commandFor());

    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('No Anthropic credential found'),
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(runAuthWizard).not.toHaveBeenCalled();
  });

  it('calls runAuthWizard and does not exit when no credential and TTY', async () => {
    vi.mocked(loadCredential).mockReturnValue(undefined);
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    vi.mocked(runAuthWizard).mockResolvedValue(undefined);

    // Force TTY environment
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
      writable: true,
    });

    await runFirstRunDetector(commandFor());

    expect(runAuthWizard).toHaveBeenCalledOnce();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('refreshes the keychain OAuth token BEFORE the sync credential read', async () => {
    const order: string[] = [];
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    vi.mocked(preloadClaudeKeychainOAuth).mockImplementation(async () => {
      order.push('preload');
      return undefined;
    });
    vi.mocked(loadCredential).mockImplementation(() => {
      order.push('loadCredential');
      return 'sk-ant-api03-existing';
    });

    await runFirstRunDetector(commandFor('daemon'));

    expect(preloadClaudeKeychainOAuth).toHaveBeenCalledWith('anthropic');
    expect(order).toEqual(['preload', 'loadCredential']);
  });

  it('recovers the non-TTY daemon path when the preload refreshes an expired token', async () => {
    // Regression for the P1 gap: an expired keychain token makes the pre-parse
    // loadCredential() return undefined, so before this fix the non-TTY daemon
    // exited(1) here — before the command action's own refresh could run. The
    // preload now writes a fresh token back so the post-preload read succeeds.
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    let refreshed = false;
    vi.mocked(preloadClaudeKeychainOAuth).mockImplementation(async () => {
      refreshed = true;
      return { token: 'sk-ant-oat01-fresh', status: 'refreshed' as const };
    });
    vi.mocked(loadCredential).mockImplementation(() =>
      refreshed ? 'sk-ant-oat01-fresh' : undefined,
    );
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
      writable: true,
    });

    await runFirstRunDetector(commandFor('daemon'));

    expect(exitSpy).not.toHaveBeenCalled();
    expect(runAuthWizard).not.toHaveBeenCalled();
  });

  it('uses the refreshed token when credential-store write-back fails', async () => {
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue({ token: 'sk-ant-oat01-fresh', status: 'refreshed' as const });
    vi.mocked(loadCredential).mockReturnValue(undefined);
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
      writable: true,
    });

    await runFirstRunDetector(commandFor('chat'));

    expect(exitSpy).not.toHaveBeenCalled();
    expect(runAuthWizard).not.toHaveBeenCalled();
  });

  it('short-circuits on a token even when status is unusable (token + refresh-failed)', async () => {
    // `preloadClaudeKeychainOAuth` can return both a token AND an unusable status
    // when the refresh attempt failed but the existing token is still usable
    // (e.g. not yet expired). `refreshedToken` is truthy so `credential` is set
    // and `if (credential) return` fires before the unusable-login gate — the
    // wizard must NOT be called and the process must NOT exit.
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue({
      token: 'tok-valid',
      status: 'refresh-failed' as const,
    });
    vi.mocked(loadCredential).mockReturnValue(undefined);
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    await runFirstRunDetector(commandFor());

    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('does not attempt a refresh for non-gated commands', async () => {
    await runFirstRunDetector(commandFor('doctor'));
    expect(preloadClaudeKeychainOAuth).not.toHaveBeenCalled();
  });

  // ── Stored login present but unusable (damaged Keychain item) ──────────
  // The gate must NOT drop into the first-time auth wizard here: the wizard
  // claims auto-detection without saying it was tried, and pasting the key it
  // asks for silently moves the user onto paid API billing. It explains the
  // case and exits non-zero instead.

  function stubNoCredential() {
    vi.mocked(loadCredential).mockReturnValue(undefined);
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  }

  it.each([
    ['unreadable', 'damaged'],
    ['no-token', 'holds no sign-in information'],
    ['expired-no-refresh', 'has expired'],
    ['refresh-failed', 'temporary network problem'],
  ] as const)('interactive: explains the unusable stored login (%s) and exits 1 without the wizard', async (status, reason) => {
    stubNoCredential();
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue({ status });

    await runFirstRunDetector(commandFor());

    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Claude Code login saved in your Keychain'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('run `claude`'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('`/login`'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('run afk again'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('run `afk login`'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('billed as API usage'));
  });

  it('daemon with a genuinely absent stored login keeps the original unattended message', async () => {
    stubNoCredential();
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue({ status: 'no-login' });

    await runFirstRunDetector(commandFor('daemon'));

    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrSpy).toHaveBeenCalledWith(
      'agent-afk: No Anthropic credential found. Run `afk login` to authenticate.\n',
    );
  });

  it('interactive: a genuinely absent stored login (no-login) still shows the wizard', async () => {
    stubNoCredential();
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue({ status: 'no-login' });
    vi.mocked(runAuthWizard).mockResolvedValue(undefined);

    await runFirstRunDetector(commandFor());

    expect(runAuthWizard).toHaveBeenCalledOnce();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('unattended: an unusable stored login keeps the original prefix and adds the reason', async () => {
    vi.mocked(loadCredential).mockReturnValue(undefined);
    vi.mocked(providerForModel).mockReturnValue('anthropic');
    vi.mocked(preloadClaudeKeychainOAuth).mockResolvedValue({ status: 'unreadable' });
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

    await runFirstRunDetector(commandFor());

    expect(runAuthWizard).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    const stderr = stderrSpy.mock.calls.flat().join('');
    expect(stderr).toContain('agent-afk: No Anthropic credential found.');
    expect(stderr).toContain('Claude Code login saved in your Keychain');
    expect(stderr).toContain('`claude`');
    expect(stderr).toContain('`/login`');
    expect(stderr).toContain('billed as API usage');
  });
});
