/**
 * Contract: egress redaction for the live narration line. Every string that leaves the process in a narration request, and
 * every model reply that reaches a sink (spinner, tab title, presence file),
 * passes through {@link redactNarrationText}. Evidence windows are cut BEFORE
 * they reach the prompt, and a cut can split a secret so that
 * `detectSecrets` (prefix / length / both-PEM-delimiter patterns) no longer
 * matches its fragment. So redaction runs on a bounded scan window first, and
 * {@link redactWindow} then handles what a cut can leave behind:
 *   1. an unterminated PEM block is secret up to the cut edge, either way;
 *   2. the partial token touching a cut edge is dropped;
 *   3. long opaque runs (32+ chars of token charset) are scrubbed as a
 *      backstop, with an exemption for ordinary file paths.
 * A status line never needs long opaque strings, so over-redaction is fine.
 *
 * @module cli/narration/narration-redact
 */

import { redactInlineSecrets } from '../../agent/session/prompt-dump.js';
import { detectSecrets } from '../../global-chat/secret-detect.js';
import { stripGhostControlChars } from '../input/suggest-sanitize.js';

/** Max raw chars scanned per evidence source; bounds work on the stream hot path. */
export const NARRATE_SCAN_MAX = 4_096;

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*-----/g;
const PEM_END = /-----END [A-Z0-9 ]*-----/g;
const OPAQUE_RUN = /[A-Za-z0-9+/=_-]{32,}/g;
/** Characters that may belong to a token; a cut inside a run of these leaves a fragment. */
const EDGE_TOKEN_HEAD = /^[^\s"'`,;()[\]{}<>]+/;
const EDGE_TOKEN_TAIL = /[^\s"'`,;()[\]{}<>]+$/;

function hasMix(seg: string): boolean {
  return /\d/.test(seg) && /[a-z]/.test(seg) && /[A-Z]/.test(seg);
}

/**
 * Whether a 32+ char token-charset run is opaque. Runs without a slash are
 * opaque when they carry a digit or mixed case (so `kebab-case-words` and
 * plain lowercase survive). Runs with slashes are paths unless a segment is
 * itself opaque-looking (16+ chars with digit + both cases, or 32+ chars
 * with any digit, which covers a lowercase-hex token in a URL path) or two
 * or more shorter segments are (base64 with scattered slashes).
 */
function isOpaqueRun(run: string): boolean {
  if (!run.includes('/')) return /\d/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run));
  const segs = run.split('/');
  if (segs.some((s) => (s.length >= 16 && hasMix(s)) || (s.length >= 32 && /\d/.test(s)))) return true;
  return segs.filter((s) => s.length >= 8 && hasMix(s)).length >= 2;
}

function redactPemEdges(text: string): string {
  let out = text;
  // Head: an END marker with no BEGIN before it means the block's start was cut.
  const firstEnd = [...out.matchAll(PEM_END)][0];
  if (firstEnd !== undefined) {
    const before = out.slice(0, firstEnd.index);
    if (!PEM_BEGIN.test(before)) {
      out = '[REDACTED:private_key]' + out.slice(firstEnd.index + firstEnd[0].length);
    }
    PEM_BEGIN.lastIndex = 0;
  }
  // Tail: a BEGIN marker with no END after it means the block's end was cut.
  const lastBegin = [...out.matchAll(PEM_BEGIN)].at(-1);
  if (lastBegin !== undefined) {
    const after = out.slice(lastBegin.index + lastBegin[0].length);
    if (!PEM_END.test(after)) out = out.slice(0, lastBegin.index) + '[REDACTED:private_key]';
    PEM_END.lastIndex = 0;
  }
  return out;
}

/** Scrub secrets, then control characters. Never throws. Unbounded: callers bound the input. */
export function redactNarrationText(text: string): string {
  let out = text;
  const spans = detectSecrets(out);
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (span === undefined) continue;
    out = out.slice(0, span.start) + `[REDACTED:${span.kind}]` + out.slice(span.end);
  }
  out = redactPemEdges(out);
  out = out.replace(OPAQUE_RUN, (run) => (isOpaqueRun(run) ? '[REDACTED]' : run));
  return stripGhostControlChars(redactInlineSecrets(out).replace(/\s+/g, ' '));
}

/**
 * Redact a window that may have been cut from a longer string. `headCut` /
 * `tailCut` say which edges are cuts; the partial token touching a cut edge
 * is dropped before redaction so its fragment can never match nothing and
 * slip through.
 */
export function redactWindow(text: string, edges: { headCut?: boolean; tailCut?: boolean }): string {
  let out = text;
  if (edges.headCut === true) out = out.replace(EDGE_TOKEN_HEAD, '…');
  if (edges.tailCut === true) out = out.replace(EDGE_TOKEN_TAIL, '…');
  return redactNarrationText(out);
}

/** Keep the first `max` chars of already-redacted text, dropping a cut partial token. */
export function headOf(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max).replace(EDGE_TOKEN_TAIL, '') + '…';
}

/** Keep the last `max` chars of already-redacted text, dropping a cut partial token. */
export function tailOf(text: string, max: number): string {
  if (text.length <= max) return text;
  return '…' + text.slice(-max).replace(EDGE_TOKEN_HEAD, '');
}
