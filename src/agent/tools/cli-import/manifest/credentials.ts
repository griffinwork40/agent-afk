/** Reject credential-bearing argument names and common inline secret formats.
 * This is a conservative filter, not a guarantee that arbitrary prose is safe. */
const credential = /(?:api[-_ ]?key|auth(?:orization)?\b|bearer\b|credentials?|password|passwd|secret|token|cookies?|private[-_ ]?key|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{10,}|:\/\/[^\s/]+@)/i;
export function containsCredential(value: unknown): boolean {
  if (typeof value === 'string') return credential.test(value);
  return !!value && typeof value === 'object' && Object.entries(value).some(([key, v]) => credential.test(key) || containsCredential(v));
}
