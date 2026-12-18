import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { gmailFailure } from './errors.js';

describe('gmailFailure', () => {
  it.each([
    ['spawn gog ENOENT', 'gog-not-found'],
    ['unknown flag --readonly', 'gog-incompatible'],
    ['Gmail sending is blocked for SECRET (config no-send)', 'send-blocked'],
    ['OAuth client credentials missing (OAuth client ID JSON).', 'oauth-client-missing'],
    ['OAuth token request failed (invalid_client); check credentials.json', 'oauth-client-invalid'],
    ['No auth for gmail', 'auth-required'],
    ['Secret not found in keyring (refresh token missing)', 'auth-required'],
    ['OAuth token expired or revoked (invalid_grant)', 'token-revoked'],
    ['no TTY available for keyring password prompt', 'keyring-locked'],
    ['Gmail API is not enabled for this OAuth project.', 'gmail-api-disabled'],
    ['403 accessNotConfigured', 'gmail-api-disabled'],
    ['403 Request had insufficient authentication scopes.', 'insufficient-scopes'],
    ['Google API error (403 insufficientPermissions)', 'insufficient-scopes'],
    ['403 userRateLimitExceeded', 'rate-limited'],
    ['access_denied', 'access-denied'],
    ['context deadline exceeded', 'timeout'],
    ['dial tcp: lookup gmail.googleapis.com: no such host', 'network-error'],
    ['unrecognized failure', 'gog-failed'],
  ])('classifies %s without echoing untrusted details', (text, reason) => {
    const input = Object.assign(new Error('Command failed: --body SECRET invalid_grant'), {
      stderr: `${text} SECRET https://example.org/SECRET?code=SECRET`, stdout: 'SECRET',
    });
    const failure = gmailFailure(input);
    expect(failure.reason).toBe(reason);
    expect(failure.message.length).toBeGreaterThan(20);
    expect(JSON.stringify(failure)).not.toContain('SECRET');
  });

  it('uses subprocess metadata and ignores echoed command arguments', () => {
    expect(gmailFailure({ code: 'ENOENT', stderr: '' }).reason).toBe('gog-not-found');
    expect(gmailFailure({ killed: true, stderr: '401' }).reason).toBe('timeout');
    expect(gmailFailure({ stderr: Buffer.from('invalid_grant') }).reason).toBe('token-revoked');
    expect(gmailFailure({ message: 'Command failed: gog send --body invalid_grant' }).reason).toBe('gog-failed');
    expect(gmailFailure({ message: 'Command failed: gog send --body invalid_grant\n429' }).reason).toBe('rate-limited');
    expect(gmailFailure({ stdout: 'invalid_grant' }).reason).toBe('gog-failed');
  });

  it('recognizes only the v0.49 error envelope on stdout', () => {
    const error = { class: 'auth_required', code: 4, message: 'invalid_grant SECRET' };
    const failure = gmailFailure({ stdout: JSON.stringify({ error }), stderr: '' });
    expect(failure.reason).toBe('token-revoked');
    expect(failure.message).not.toContain('SECRET');
    expect(gmailFailure({ stdout: JSON.stringify({ error, messages: [] }) }).reason).toBe('gog-failed');
    expect(gmailFailure({ stdout: '{"error":' }).reason).toBe('gog-failed');
  });

  it('handles unknown or malformed exceptions', () => {
    for (const error of [undefined, null, 42, {}, { message: 21, code: Symbol() }, new Error('SECRET')]) {
      expect(gmailFailure(error)).toEqual(gmailFailure(null));
    }
  });
});
