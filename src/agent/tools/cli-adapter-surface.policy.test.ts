import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gmailEnabled, gmailSendEnabled } from '../../gmail/policy.js';
import { cliAdapterSchemas, cliAdapterToolNames, isGmailEnabled } from './cli-adapter-surface.js';

vi.mock('../../gmail/policy.js', () => ({ gmailEnabled: vi.fn(), gmailSendEnabled: vi.fn() }));

describe('Gmail runtime surface', () => {
  beforeEach(() => {
    vi.mocked(gmailEnabled).mockReturnValue(false);
    vi.mocked(gmailSendEnabled).mockReturnValue(false);
  });

  it('does not expose tools or allowlist names when Gmail is disabled', () => {
    vi.mocked(gmailSendEnabled).mockReturnValue(true);
    expect(isGmailEnabled()).toBe(false);
    expect(cliAdapterSchemas()).toEqual([]);
    expect(cliAdapterToolNames()).toEqual([]);
  });

  it('refreshes read and send scopes independently without reimporting schemas', () => {
    vi.mocked(gmailEnabled).mockReturnValue(true);
    expect(cliAdapterToolNames()).toEqual(['gmail_search', 'gmail_read']);
    vi.mocked(gmailSendEnabled).mockReturnValue(true);
    expect(cliAdapterToolNames()).toEqual(['gmail_search', 'gmail_read', 'gmail_send', 'gmail_reply', 'gmail_forward']);
    vi.mocked(gmailSendEnabled).mockReturnValue(false);
    expect(cliAdapterSchemas().map(tool => tool.name)).toEqual(['gmail_search', 'gmail_read']);
  });
});
