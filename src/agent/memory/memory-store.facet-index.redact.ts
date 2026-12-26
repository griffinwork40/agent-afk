/** Context-aware redaction of AWS secret access keys for the session index. */

// Exactly 40 base64 characters, or the visible head of one that an upstream
// summary cut off with an ellipsis.
const CANDIDATE = /(?<![A-Za-z0-9/+])(?:[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])|[A-Za-z0-9/+]{20,39}(?=…))/g;
const NEARBY = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|secret|credential|passw|token|\baws\b|(?:access|api|private)[\s_-]*key/i;
const WINDOW = 200;

/**
 * An AWS secret key has no distinguishing prefix, so shape alone cannot tell
 * it from other 40-character tokens. Redact one only when an AWS access key id
 * or a secret-like label is within WINDOW characters. Single-case tokens are
 * always kept: git SHAs are something this index must find. `before` and
 * `after` are the neighbouring turns, for a key pasted in a turn of its own.
 */
export function redactAwsSecretKeys(value: string, before = '', after = ''): string {
  return value.replace(CANDIDATE, (token: string, offset: number) => {
    if (!/[a-z]/.test(token) || !/[A-Z]/.test(token)) return token;
    const end = offset + token.length;
    const lead = `${before.slice(-WINDOW)}\n${value.slice(Math.max(0, offset - WINDOW), offset)}`.slice(-WINDOW);
    const trail = `${value.slice(end, end + WINDOW)}\n${after.slice(0, WINDOW)}`.slice(0, WINDOW);
    return NEARBY.test(lead) || NEARBY.test(trail) ? '<REDACTED>' : token;
  });
}
