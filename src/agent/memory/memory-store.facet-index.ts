import { join } from 'node:path';
import { getSessionsDir, validateSessionId } from '../../paths.js';
import { detectSecrets } from '../../global-chat/secret-detect.js';
import { debugLog } from '../../utils/debug.js';
import { readJsonFileLoose } from '../../utils/json-file.js';
import { readRecord } from '../outcomes/store.js';
import { extractFirstPrompt, extractUserContent, isPreamble } from '../session/preamble-strip.js';
import { redactInlineSecrets } from '../session/prompt-dump.js';
import { readSessionMeta } from '../session/session-meta.js';
import type { FacetFtsStore } from './facet-fts-store.js';
import { redactAwsSecretKeys } from './memory-store.facet-index.redact.js';

// Per session, in UTF-16 units: 12 Ki for user turns and 1.5 Ki each for
// session metadata and outcomes. The goal is stored whole (#6020) and limited
// where search results are read. Share the turn budget evenly so a large
// opening prompt cannot crowd out follow-ups.
const USER_TEXT_CAP = 12 * 1024;
const METADATA_CAP = 1536;
const TURN_CAP = 2048;
const CWD_CAP = 512;

// Facets older than this version hold a goal cut at CUT_GOAL_LENGTH UTF-16
// units, in the cached file itself (see FACET_VERSION v17 in facets/schema.ts).
const FULL_GOAL_FACET_VERSION = 17;
const CUT_GOAL_LENGTH = 1000;

export interface FacetIndexFields {
  session_id: string;
  brief_summary: string;
  underlying_goal: string;
  primary_success: string;
  decisions: string;
  start_time?: string;
  cwd?: string;
  /** Git branch and evidence paths. */
  extra_text?: string;
  /** Excerpts of user turns; deleted together with the session file they came from. */
  user_text?: string;
  /** Name (without `.json`) of the session file `user_text` came from. */
  sidecar_id?: string;
  /** PR links, commit subjects and changed files; kept apart so they can be updated alone. */
  outcome_text?: string;
  /**
   * Bit set of the enrichment sources the projection saw: 2 = session turns,
   * 1 = the outcome record. A projection that did not see the turns never
   * replaces a row with a higher value; if it saw the outcome record, it updates only `outcome_text`.
   */
  sources?: number;
}

export interface FacetIndexSource {
  sidecarId: string;
  cwd?: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

// Scrub before truncating so a credential straddling a cap is still detected.
// Omit a field/turn entirely if a known credential remains after inline
// redaction (including a PEM header, whose key body is not a detected span).
function scrub(value: string, cap = Infinity, before = '', after = ''): string {
  const redacted = redactInlineSecrets(redactAwsSecretKeys(value, before, after));
  return detectSecrets(redacted).length ? '' : redacted.trim().slice(0, cap);
}

function userText(sidecar: Record<string, unknown> | undefined): string {
  const turns = sidecar?.['turns'];
  if (!Array.isArray(turns)) return '';
  // Reserve room for recent follow-ups even in sessions with thousands of turns.
  // At the full 256 turns each turn gets about 47 characters (USER_TEXT_CAP /
  // 256); turns before the last 256 are not indexed. Documented in the memory guide.
  const messages = turns.map((turn) => {
    const raw = text(object(turn)?.['user']);
    return isPreamble(raw) ? extractUserContent(raw) : raw;
  }).filter(Boolean).slice(-256);
  if (!messages.length) return '';
  const allowance = Math.min(TURN_CAP, Math.floor(USER_TEXT_CAP / messages.length) - 1);
  return messages
    .map((message, i) => scrub(message ?? '', allowance, messages[i - 1] ?? '', messages[i + 1] ?? ''))
    .filter(Boolean).join('\n');
}

function readSidecar(sidecarId: string): Record<string, unknown> | undefined {
  try {
    validateSessionId(sidecarId);
    return object(readJsonFileLoose<unknown>(join(getSessionsDir(), `${sidecarId}.json`)));
  } catch {
    return undefined;
  }
}

function hasCutGoal(facet: Record<string, unknown>): boolean {
  const version = facet['facet_version'];
  if (typeof version === 'number' && version >= FULL_GOAL_FACET_VERSION) return false;
  return text(facet['underlying_goal']).length >= CUT_GOAL_LENGTH;
}

/** The whole goal from the session file, or '' when it is gone or cannot be indexed safely. */
function goalFromSidecar(sidecar: Record<string, unknown> | undefined): string {
  const turns = sidecar?.['turns'];
  if (!Array.isArray(turns)) return '';
  return scrub(extractFirstPrompt(turns.map((turn) => ({ user: text(object(turn)?.['user']) }))));
}

export interface GoalRepair {
  session_id: string;
  /** The indexed form of the cut goal; a row holding anything else is left alone. */
  cut: string;
  full: string;
}

/** The goal correction for one cached facet, or undefined when none is needed or possible. */
export function projectGoalRepair(raw: unknown, sidecarId: string): GoalRepair | undefined {
  const facet = object(raw);
  const sessionId = text(facet?.['session_id']).trim();
  if (!facet || !sessionId || !hasCutGoal(facet)) return undefined;
  const full = goalFromSidecar(readSidecar(sidecarId));
  return full ? { session_id: sessionId, cut: scrub(text(facet['underlying_goal'])), full } : undefined;
}

function storedOutcomes(sessionId: string) {
  try {
    // Use the structured result if the existing asynchronous outcome pass
    // has already persisted it. Never run git or parse raw tool output here.
    return readRecord(sessionId)?.outcomes;
  } catch {
    return undefined;
  }
}

function sessionStart(value: unknown, fallback: unknown): string | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  const date = new Date(Number.isFinite(ms) ? ms : typeof fallback === 'number' ? fallback : NaN);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}

function joinMetadata(values: string[]): string {
  return [...new Set(values.map((value) => scrub(value, METADATA_CAP)).filter(Boolean))]
    .join('\n').slice(0, METADATA_CAP);
}

/**
 * Shared projection for live writes, late re-indexes and rebuilds; only these
 * fields can enter search. Pure apart from reading the retained session files.
 */
export function projectFacet(raw: unknown, source?: FacetIndexSource): FacetIndexFields | undefined {
  const facet = object(raw);
  const sessionId = text(facet?.['session_id']).trim();
  if (!facet || !sessionId) return undefined;
  const sidecar = source && readSidecar(source.sidecarId);
  const meta = source && readSessionMeta(sessionId);
  const outcomes = source && storedOutcomes(sessionId);
  const cwd = scrub(source?.cwd || text(sidecar?.['cwd']) || text(meta?.cwd), CWD_CAP);
  const metadataText = joinMetadata([
    text(meta?.gitHead?.branch),
    ...strings(facet['evidence_pointers']).filter((path) => path !== facet['source_session_path']),
  ]);
  const outcomeText = joinMetadata([
    text(object(facet['yield_tracking'])?.['pr_url']),
    ...(outcomes?.prs.map((pr) => pr.url) ?? []),
    ...(outcomes?.commits.map((commit) => commit.subject) ?? []),
    ...(outcomes?.filesChanged ?? []),
  ]);
  const decisions = facet['decisions'];
  return {
    session_id: sessionId,
    brief_summary: scrub(text(facet['brief_summary']), 400),
    underlying_goal: (hasCutGoal(facet) && goalFromSidecar(sidecar)) || scrub(text(facet['underlying_goal'])),
    primary_success: scrub(text(facet['primary_success']), 160),
    decisions: scrub(Array.isArray(decisions) ? strings(decisions).join(' ') : text(decisions), 384),
    start_time: sessionStart(facet['start_time'], sidecar?.['startedAt'] ?? meta?.startedAt),
    cwd,
    extra_text: metadataText,
    user_text: userText(sidecar),
    ...(source ? { sidecar_id: source.sidecarId } : {}),
    outcome_text: outcomeText,
    sources: (sidecar ? 2 : 0) + (outcomes ? 1 : 0),
  };
}

/** Project and upsert one facet. Never throws: the index is additive. */
export function indexFacetIntoStore(store: FacetFtsStore, raw: unknown, source?: FacetIndexSource): void {
  try {
    const fields = projectFacet(raw, source);
    if (fields) store.indexFacet(fields);
  } catch (err) {
    debugLog('facet-fts-store: facet projection failed (non-fatal):', String(err));
  }
}
