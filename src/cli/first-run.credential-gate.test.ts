/**
 * The credential-gate messaging contract: every stored-login-present-but-
 * unusable case gets a plain-language explanation and the re-login fix; the
 * genuine no-login case keeps the original messages byte-for-byte.
 *
 * Wording rules under test (they exist because a real user saw the generic
 * wizard every morning and could not tell why): no "blob"/"JSON"/"parse"/
 * "keychain item" jargon beyond "the Claude Code login saved in your
 * Keychain"; no em dashes or dash asides; the API-key alternative must
 * mention that an API key is billed as API usage, not the subscription.
 */

import { describe, it, expect } from 'vitest';
import {
  credentialGateMessage,
  isUnusableStoredLogin,
  unusableLoginExplanation,
} from './first-run.credential-gate.js';

const ORIGINAL_UNATTENDED_MESSAGE =
  'agent-afk: No Anthropic credential found. Run `afk login` to authenticate.\n';

describe('isUnusableStoredLogin', () => {
  it.each(['unreadable', 'no-token', 'expired-no-refresh', 'refresh-failed'] as const)(
    'classifies %s as a stored login that is unusable',
    (status) => {
      expect(isUnusableStoredLogin(status)).toBe(true);
    },
  );

  it.each(['no-login', 'valid', 'refreshed', undefined])(
    'does not classify %s as an unusable stored login',
    (status) => {
      expect(isUnusableStoredLogin(status)).toBe(false);
    },
  );
});

describe('unusableLoginExplanation', () => {
  it.each(['unreadable', 'no-token', 'expired-no-refresh', 'refresh-failed'] as const)(
    'names the case, the fix and the API-key alternative for %s',
    (status) => {
      const lines = unusableLoginExplanation(status);
      const text = lines.join(' ');
      expect(text).toContain('Claude Code login saved in your Keychain');
      expect(text).toContain('`claude`');
      expect(text).toContain('`/login`');
      expect(text).toContain('run afk again');
      expect(text).toContain('run `afk login`');
      expect(text).toContain('billed as API usage');
    },
  );

  it('offers a plain retry first for refresh-failed, the possibly-transient case', () => {
    const lines = unusableLoginExplanation('refresh-failed');
    expect(lines[0]).toContain('temporary network problem');
    expect(lines[0]).toContain('trying again first');
  });

  it('never leaks jargon or dashes into any case', () => {
    for (const status of ['unreadable', 'no-token', 'expired-no-refresh', 'refresh-failed'] as const) {
      const text = unusableLoginExplanation(status).join(' ');
      expect(text).not.toMatch(/blob|JSON|parse|keychain item/i);
      expect(text).not.toContain('—');
      expect(text).not.toContain(' – ');
    }
  });

  it('distinguishes the damaged case from the expired case in plain words', () => {
    expect(unusableLoginExplanation('unreadable').join(' ')).toContain('damaged');
    expect(unusableLoginExplanation('no-token').join(' ')).toContain('holds no sign-in information');
    expect(unusableLoginExplanation('expired-no-refresh').join(' ')).toContain('has expired');
  });
});

describe('credentialGateMessage (unattended stderr line)', () => {
  it('keeps the original message byte-for-byte for no-login and undefined', () => {
    expect(credentialGateMessage(undefined)).toBe(ORIGINAL_UNATTENDED_MESSAGE);
    expect(credentialGateMessage('no-login')).toBe(ORIGINAL_UNATTENDED_MESSAGE);
    expect(credentialGateMessage('valid')).toBe(ORIGINAL_UNATTENDED_MESSAGE);
    expect(credentialGateMessage('refreshed')).toBe(ORIGINAL_UNATTENDED_MESSAGE);
  });

  it.each(['unreadable', 'no-token', 'expired-no-refresh', 'refresh-failed'] as const)(
    'keeps the original prefix and appends the plain reason for %s',
    (status) => {
      const message = credentialGateMessage(status);
      expect(message.startsWith('agent-afk: No Anthropic credential found.')).toBe(true);
      expect(message).toContain('Claude Code login saved in your Keychain');
      expect(message).toContain('`claude`');
      expect(message).toContain('`/login`');
      expect(message).toContain('run `afk login`');
      expect(message).toContain('billed as API usage');
      expect(message.endsWith('\n')).toBe(true);
    },
  );

  it('never leaks jargon or dashes into any unattended message', () => {
    for (const status of [undefined, 'no-login', 'unreadable', 'no-token', 'expired-no-refresh', 'refresh-failed']) {
      const text = credentialGateMessage(status);
      expect(text).not.toMatch(/blob|JSON|parse|keychain item/i);
      expect(text).not.toContain('—');
      expect(text).not.toContain(' – ');
    }
  });
});