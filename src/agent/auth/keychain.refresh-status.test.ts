/**
 * `refreshClaudeCodeOauthTokenWithStatus` status matrix, with the focus on
 * the new `unreadable` status: a blob the store DOES hold but afk cannot
 * understand (for example truncated by another tool overwriting the Keychain
 * item) must never collapse into `no-login`, which would tell the first-run
 * gate there was no stored login and show the first-time auth wizard.
 *
 * Portable by construction: `process.platform` is overridden to darwin, the
 * `security` subprocess (`execFileSync`) and the refresh endpoint
 * (`h1ModelFetch`) are mocked, so no real Keychain access happens on any
 * machine, including this developer's.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const execFileSyncMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFileSync: execFileSyncMock };
});
const h1ModelFetchMock = vi.hoisted(() => vi.fn());
vi.mock('../providers/shared/h1-fetch.js', () => ({ h1ModelFetch: h1ModelFetchMock }));

const { refreshClaudeCodeOauthTokenWithStatus, _resetKeychainReadCache } = await import('./keychain.js');

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function oauthLogin(fields: Record<string, unknown>): string {
  return JSON.stringify({ claudeAiOauth: fields });
}

/** A refresh response the mock endpoint returns for a successful exchange. */
function successfulExchange(): { ok: true; json: () => Promise<Record<string, unknown>> } {
  return { ok: true, json: async () => ({ access_token: 'tok-fresh', expires_in: 3600 }) };
}

describe('refresh status: stored-login-present-but-unusable cases', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'darwin' });
    _resetKeychainReadCache();
    execFileSyncMock.mockReset();
    h1ModelFetchMock.mockReset();
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    _resetKeychainReadCache();
    vi.restoreAllMocks();
  });

  it('reports unreadable (not no-login) for a truncated, non-JSON blob', async () => {
    // The real-world failure: another tool overwrote the Keychain item with
    // data that is not a Claude Code login record at all.
    execFileSyncMock.mockReturnValue('{"claudeAiOauth": {"accessToken": "tok-');

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result).toEqual({ status: 'unreadable' });
    expect(h1ModelFetchMock).not.toHaveBeenCalled();
  });

  it('reports unreadable for a blob that parses but is not a login record', async () => {
    // Uses the exact field name the `-a` guard comment in `readCredentialsBlob`
    // references (`mcpOAuth`): a blob with only non-Claude-Code OAuth fields is
    // readable JSON but contains no `claudeAiOauth` key, so it must not collapse
    // into `no-login`.
    execFileSyncMock.mockReturnValue(JSON.stringify({ mcpOAuth: { token: 'some-mcp-token' } }));

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result).toEqual({ status: 'unreadable' });
  });

  it('reports unreadable for claudeAiOauth: null', async () => {
    // `oauthRecord()` returns `undefined` for `{"claudeAiOauth": null}` because
    // of the `typeof oauth === 'object' && oauth !== null` guard — the result
    // is `'unreadable'`, not `'no-login'` (which would wrongly imply no stored
    // login exists at all).
    execFileSyncMock.mockReturnValue(JSON.stringify({ claudeAiOauth: null }));

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result).toEqual({ status: 'unreadable' });
  });

  it('still reports no-login when the store holds nothing at all', async () => {
    execFileSyncMock.mockImplementation(() => {
      throw Object.assign(new Error('exit 44'), { status: 44 });
    });

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result).toEqual({ status: 'no-login' });
  });

  it('keeps no-token for a readable record whose access token is empty', async () => {
    execFileSyncMock.mockReturnValue(oauthLogin({ accessToken: '', refreshToken: '' }));

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result).toEqual({ status: 'no-token' });
    expect(h1ModelFetchMock).not.toHaveBeenCalled();
  });

  it('keeps expired-no-refresh for an expired access token with no refresh token', async () => {
    execFileSyncMock.mockReturnValue(oauthLogin({ accessToken: 'tok-old', expiresAt: Date.now() - 60_000 }));

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result).toEqual({ status: 'expired-no-refresh' });
    expect(h1ModelFetchMock).not.toHaveBeenCalled();
  });

  it('keeps refresh-failed when the token exchange is rejected', async () => {
    execFileSyncMock.mockReturnValue(
      oauthLogin({ accessToken: 'tok-old', refreshToken: 'rt-old', expiresAt: Date.now() - 60_000 }),
    );
    h1ModelFetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({}) });

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result).toEqual({ status: 'refresh-failed' });
    expect(h1ModelFetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps valid / refreshed semantics for a usable login', async () => {
    execFileSyncMock.mockReturnValue(oauthLogin({ accessToken: 'tok-a', expiresAt: Date.now() + 3_600_000 }));
    expect(await refreshClaudeCodeOauthTokenWithStatus()).toEqual({ token: 'tok-a', status: 'valid' });

    execFileSyncMock.mockReturnValue(
      oauthLogin({ accessToken: 'tok-old', refreshToken: 'rt-old', expiresAt: Date.now() - 60_000 }),
    );
    h1ModelFetchMock.mockResolvedValue(successfulExchange());
    const refreshed = await refreshClaudeCodeOauthTokenWithStatus();
    expect(refreshed.token).toBe('tok-fresh');
    expect(refreshed.status).toBe('refreshed');
  });

  it('repairs a record with an empty access token but a usable refresh token', async () => {
    execFileSyncMock.mockReturnValue(oauthLogin({ accessToken: '', refreshToken: 'rt-old' }));
    h1ModelFetchMock.mockResolvedValue(successfulExchange());

    const result = await refreshClaudeCodeOauthTokenWithStatus();

    expect(result.token).toBe('tok-fresh');
    expect(result.status).toBe('refreshed');
  });
});