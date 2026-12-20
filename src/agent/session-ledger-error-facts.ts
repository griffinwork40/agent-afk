/**
 * Structured facts about a provider error, extracted when the error is
 * projected into the session ledger.
 *
 * Contract: pure data extraction, no classification. Readers of the ledger
 * (the web dashboard, `afk telegram watch`, cost reports) decide what a
 * failure means; this module only copies the machine-readable fields the
 * thrown value already carries, so they do not have to parse prose. Every
 * field except `errorName` is optional and omitted when absent. `errorName`
 * is written for every Error (`'Error'` for a plain one): it is the marker
 * that lets a reader tell a record written with these facts (classify it,
 * falling back to "unknown") from an older message-only record (render the
 * message as before).
 *
 * No SDK import and no classifier import: the shapes are duck-typed, the same
 * way `cli/errors/classifier.ts` and `providers/shared/model-rejected-error.ts`
 * read them.
 *
 * @module agent/session-ledger-error-facts
 */

import { parseRetryAfterMs } from './providers/shared/retry-after.js';

/** Machine-readable facts recorded on a ledger `error` record. */
export interface LedgerErrorFacts {
  /** HTTP status of the failed provider request (e.g. 401, 404, 429, 529). */
  status?: number;
  /** Provider error type from the response body (e.g. `not_found_error`). */
  errorType?: string;
  /** Provider or system error code (e.g. `model_not_found`, `ECONNREFUSED`). */
  errorCode?: string;
  /** Error class name (`err.name`, or the constructor name when that is more
   *  specific); `'Error'` for a plain Error. Omitted only for a non-Error throw. */
  errorName?: string;
  /** Provider's retry delay hint (`retry-after-ms` / `retry-after` header), in ms. */
  retryAfterMs?: number;
  /** When a usage limit resets (ISO 8601), when the error carries it. */
  resetsAt?: string;
}

type Rec = Record<string, unknown>;

function asRec(v: unknown): Rec | undefined {
  return v !== null && typeof v === 'object' ? (v as Rec) : undefined;
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * The provider error body. Anthropic SDK errors nest it in an envelope
 * (`err.error = { type: 'error', error: { type, message } }`); OpenAI SDK
 * errors store it flat (`err.error = { type, code, message }`).
 */
function errorBody(err: Rec): Rec | undefined {
  const outer = asRec(err['error']);
  if (outer === undefined) return undefined;
  const inner = asRec(outer['error']);
  return inner ?? outer;
}

function errorName(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  if (err.name !== 'Error') return err.name;
  // SDK error classes do not set `.name`; their constructor name is the
  // specific one (class names survive the build: minifyIdentifiers is off).
  const ctor = err.constructor.name;
  return ctor.length > 0 ? ctor : 'Error';
}

function withName(facts: LedgerErrorFacts, err: unknown): LedgerErrorFacts {
  const name = errorName(err);
  return name !== undefined ? { ...facts, errorName: name } : facts;
}

function factsOf(err: Rec): LedgerErrorFacts {
  const body = errorBody(err);
  const status = typeof err['status'] === 'number' ? err['status'] : undefined;
  const bodyType = nonEmpty(body?.['type']);
  const errorType = (bodyType !== undefined && bodyType !== 'error' ? bodyType : undefined) ?? nonEmpty(err['type']);
  const errorCode = nonEmpty(err['code']) ?? nonEmpty(body?.['code']);
  const retryAfterMs = parseRetryAfterMs(err);
  const info = asRec(err['info']);
  const resetsAt = info?.['resetsAt'] instanceof Date ? info['resetsAt'].toISOString() : undefined;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(errorType !== undefined ? { errorType } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

/**
 * Extract {@link LedgerErrorFacts} from a thrown value. Fields missing on the
 * error itself are filled from its `cause` (a wrapping error such as
 * `UsageLimitError` keeps the raw SDK error there). Never throws.
 */
export function extractLedgerErrorFacts(err: unknown): LedgerErrorFacts {
  const rec = asRec(err);
  if (rec === undefined) return {};
  try {
    const own = factsOf(rec);
    const cause = asRec(rec['cause']);
    const inherited = cause !== undefined ? factsOf(cause) : {};
    return withName({ ...inherited, ...own }, err);
  } catch {
    return withName({}, err);
  }
}
