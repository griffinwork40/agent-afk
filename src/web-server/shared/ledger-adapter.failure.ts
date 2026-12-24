/**
 * Failure classification for ledger `error` records, from the structured
 * facts the ledger writer records (see agent/session-ledger-error-facts.ts).
 *
 * Contract: reads structured fields only (`status`, `errorType`, `errorCode`,
 * `errorName`, `retryAfterMs`, `resetsAt`), never the message prose, so a
 * provider rewording its message cannot change the class. A record written
 * before those fields existed carries none of them and gets no `failure`
 * class: the dashboard then renders it exactly as before (the raw message).
 * Browser-safe: no imports, bundled into the dashboard.
 *
 * @module web-server/shared/ledger-adapter.failure
 */

/** Plain-language failure classes the dashboard has copy for. */
export type FailureClass =
  | 'model'
  | 'auth'
  | 'rate_limit'
  | 'overloaded'
  | 'context'
  | 'usage_limit'
  | 'budget'
  | 'network'
  | 'timeout'
  | 'stalled'
  | 'unknown';

/** Structured fields of an `error` transcript item, minus its id. */
export interface ErrorItemFields {
  message: string;
  failure?: FailureClass;
  status?: number;
  retryAfterMs?: number;
  resetsAt?: string;
}

type Rec = Record<string, unknown>;

const s = (r: Rec, k: string): string | undefined => (typeof r[k] === 'string' ? (r[k] as string) : undefined);
const n = (r: Rec, k: string): number | undefined => (typeof r[k] === 'number' ? (r[k] as number) : undefined);

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET']);
const NETWORK_NAMES = new Set(['APIConnectionError', 'APIConnectionTimeoutError', 'StreamIncompleteError']);
// TimeoutError → wall-clock timeout (classifier.ts §4); IdleWatchdogError → stall.
// Both were previously lumped into 'network' which showed misleading copy.
const TIMEOUT_NAMES = new Set(['TimeoutError']);
const STALLED_NAMES = new Set(['IdleWatchdogError']);
const AUTH_TYPES = new Set(['authentication_error', 'permission_error']);
const AUTH_NAMES = new Set(['AuthenticationError', 'PermissionDeniedError']);
const MODEL_CODES = new Set(['model_not_found', 'model_rejected']);

/** True when the record carries any structured fact (i.e. it is not a legacy record). */
function hasFacts(r: Rec): boolean {
  return ['status', 'errorType', 'errorCode', 'errorName', 'retryAfterMs', 'resetsAt'].some((k) => r[k] !== undefined);
}

/**
 * Classify an `error` ledger record. Order: most specific first, mirroring
 * the priority of cli/errors/classifier.ts (usage limit before plain 429).
 */
export function classifyLedgerError(r: Rec): FailureClass | undefined {
  if (!hasFacts(r)) return undefined;
  const status = n(r, 'status');
  const type = s(r, 'errorType');
  const code = s(r, 'errorCode');
  const name = s(r, 'errorName');
  if (name === 'BudgetExceededError') return 'budget';
  if (name === 'UsageLimitError' || code === 'usage_limit_reached' || r['resetsAt'] !== undefined) return 'usage_limit';
  if (status === 401 || status === 403
    || (type !== undefined && AUTH_TYPES.has(type)) || (name !== undefined && AUTH_NAMES.has(name))) return 'auth';
  // OpenAI's structured code. Anthropic reports an over-long prompt as a plain
  // 400 invalid_request_error, which stays 'unknown' (no prose parsing).
  if (code === 'context_length_exceeded') return 'context';
  if (status === 404 || type === 'not_found_error' || name === 'ModelRejectedError' || (code !== undefined && MODEL_CODES.has(code))) return 'model';
  if (status === 429 || type === 'rate_limit_error') return 'rate_limit';
  if (status === 529 || status === 503 || type === 'overloaded_error') return 'overloaded';
  if (name !== undefined && TIMEOUT_NAMES.has(name)) return 'timeout';
  if (name !== undefined && STALLED_NAMES.has(name)) return 'stalled';
  if ((code !== undefined && NETWORK_CODES.has(code)) || (name !== undefined && NETWORK_NAMES.has(name))) return 'network';
  return 'unknown';
}

/** Build the fields of an `error` transcript item from a ledger record. */
export function errorItemFields(r: Rec): ErrorItemFields {
  const failure = classifyLedgerError(r);
  const status = n(r, 'status');
  const retryAfterMs = n(r, 'retryAfterMs');
  const resetsAt = s(r, 'resetsAt');
  return {
    message: s(r, 'message') ?? 'error',
    ...(failure !== undefined ? { failure } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}
