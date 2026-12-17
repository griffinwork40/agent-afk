// Only return fixed text. execFile errors can contain the entire argv (including
// recipients and message body), and even Google's diagnostic URLs can be private.
const diagnostics: readonly [RegExp, string, string][] = [
  [/\bENOENT\b|gog: command not found/i, 'gog-not-found',
    'Install gog or check the AFK_GOG_BIN path, then run afk gmail check.'],
  [/\b(EACCES|EPERM)\b/i, 'gog-not-executable',
    'Check the gog installation and executable permissions.'],
  [/gmail sending is blocked|gmail[-_]no[-_]send|config no-send|read-only mode/i, 'send-blocked',
    'Gmail sending is blocked by gog. Review the account’s read-only and no-send policies.'],
  [/unknown (flag|command)|unrecognized option|unexpected argument/i, 'gog-incompatible',
    'Update gog to a compatible version and run afk gmail check.'],
  [/invalid_client|unauthorized_client|client secret (invalid|missing)|deleted_client/i, 'oauth-client-invalid',
    'Import valid Desktop OAuth client credentials locally, then reauthorize Gmail.'],
  [/credentials\.json|oauth client credentials missing|no oauth client|missing client credentials/i, 'oauth-client-missing',
    'Import your Desktop OAuth client JSON with afk gmail import-client <file> in a local terminal.'],
  [/invalid_grant|token (?:has been |is )?(?:expired|revoked)|expired or revoked|invalid_rapt/i, 'token-revoked',
    'Google authorization expired or was revoked. Run afk gmail authorize <email> locally.'],
  [/no auth for|refresh token missing|no (?:stored )?(?:refresh )?token|invalid credentials|unauthenticated|\b401\b/i, 'auth-required',
    'Authorize the selected account locally with afk gmail authorize <email>.'],
  [/keyring|keychain|no tty|interaction is not allowed|passphrase|secret service/i, 'keyring-locked',
    'Unlock the gog keyring in your local session and run afk gmail check again.'],
  [/accessNotConfigured|service_disabled|api (?:is |has )?(?:not enabled|disabled|not been used)/i, 'gmail-api-disabled',
    'Enable the Gmail API in the OAuth client’s Google Cloud project and wait for the change to propagate.'],
  [/insufficient[ _-]?(?:authentication )?(?:scope|permission)|invalid_scope|scope_insufficient|missing .*scope/i, 'insufficient-scopes',
    'Reauthorize this account locally for Gmail read access. Request send access only if intended.'],
  [/rate[ _-]?limit|quota exceeded|quotaExceeded|resource_exhausted|too many requests|\b429\b/i, 'rate-limited',
    'Google’s request limit was reached. Wait before retrying and check Gmail quotas.'],
  [/access_denied|admin_policy_enforced|domainPolicy|\b403\b|forbidden|access blocked/i, 'access-denied',
    'Check Google consent, OAuth test users and Workspace administrator restrictions for this account.'],
  [/missing --account|account mismatch|wrong account/i, 'account-mismatch',
    'Check the selected Gmail address and reauthorize the matching primary account locally.'],
  [/ETIMEDOUT|timed? ?out|deadline exceeded/i, 'timeout',
    'Gmail timed out. Check the network and keyring; check Sent before retrying a send.'],
  [/ENOTFOUND|ECONN|EAI_AGAIN|network is unreachable|no such host|dial tcp|\b50[0234]\b/i, 'network-error',
    'Check connectivity to Google. Check Sent before retrying a send.'],
  [/ERR_CHILD_PROCESS_STDIO_MAXBUFFER|invalid-response/i, 'invalid-response',
    'Unexpected gog response. Check the installed version and run afk gmail check.'],
];

function diagnosticText(detail: unknown): string {
  const text = Buffer.isBuffer(detail) ? detail.subarray(0, 8192).toString() : detail;
  return typeof text === 'string' ? text.slice(0, 8192).replace(/^Command failed: [^\n]*/i, '') : '';
}

// v0.49.0 internal/cmd/root_output.go emits an error envelope on stdout.
// Ignore ordinary stdout entirely: a failed command may have partial mail results.
function envelopeMessage(stdout: unknown): string {
  const text = diagnosticText(stdout);
  if (!text.trimStart().startsWith('{')) return '';
  try {
    const envelope = JSON.parse(text);
    const error = envelope?.error;
    if (Object.keys(envelope).length === 1 && Number.isInteger(error?.code) && typeof error.class === 'string') {
      return diagnosticText(error.message);
    }
  } catch {
    // Not an error envelope.
  }
  return '';
}

export function gmailFailure(error: unknown): { reason: string; message: string } {
  const e = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {};
  // Prefer gog's diagnostic over Node's command echo.
  const detail = envelopeMessage(e['stdout']) || (e['stderr'] ?? (typeof error === 'string' ? error : e['message']));
  const code = typeof e['code'] === 'string' ? e['code'] : '';
  const text = e['killed'] === true ? 'timeout' : `${code} ${diagnosticText(detail)}`;
  for (const [pattern, reason, message] of diagnostics) {
    if (pattern.test(text)) return { reason, message };
  }
  return {
    reason: 'gog-failed',
    message: 'Gmail command failed. Run afk gmail check and check Sent before retrying a send.',
  };
}
