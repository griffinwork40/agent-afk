/**
 * Answering an ATTACHED session's terminal prompt from the browser (prompt
 * relay, see cli/commands/interactive/prompt-relay.ts).
 *
 * Contract: terminal prompt ids carry the `rp_` prefix (web-owned bridge ids
 * are `el_N`), so POST /api/approve routes by id alone, like owned approvals.
 *   - 200 { ok: true }: this answer won; the terminal prompt closes.
 *   - 409 `already_answered`: another tab or the terminal answered first, or
 *     the prompt was interrupted.
 *   - 404 `unknown_request`: the id was never a live terminal prompt.
 *   - 502: the terminal is unreachable.
 * The response body is normalized exactly as for owned sessions: anything
 * but an explicit accept/skip/cancel declines.
 *
 * @module web-server/routes.attached.approve
 */
import type { ServerResponse } from 'node:http';
import { errorMessage } from '../utils/errors.js';
import { isRecord } from '../utils/type-guards.js';
import { sendJson } from './routes.js';
import { normalizeResult } from './elicitation-web.js';
import type { AttachManager } from './attach-manager.js';

/** True when `requestId` names a terminal prompt (relay id), not a web-owned one. */
export function isTerminalPromptId(requestId: unknown): requestId is string {
  return typeof requestId === 'string' && requestId.startsWith('rp_');
}

/**
 * Handle POST /api/approve (or the per-session approve route) for a terminal
 * prompt. Returns false when the body does not name one, so the caller falls
 * through to the web-owned bridge.
 */
export async function handleAttachedApprove(
  attach: AttachManager | undefined,
  res: ServerResponse,
  body: unknown,
  sessionId?: string,
): Promise<boolean> {
  const requestId = isRecord(body) ? body['requestId'] : undefined;
  if (!attach || !isTerminalPromptId(requestId)) return false;
  const owner = attach.sessionForPrompt(requestId) ?? sessionId;
  if (owner === undefined) {
    sendOutcome(res, attach.wasAnswered(requestId) ? 'already_answered' : 'unknown', requestId);
    return true;
  }
  if (sessionId !== undefined && owner !== sessionId) {
    sendJson(res, 404, { error: 'unknown_request', message: `no pending prompt ${requestId} in session ${sessionId}` });
    return true;
  }
  try {
    sendOutcome(res, await attach.answer(owner, requestId, normalizeResult(isRecord(body) ? body['response'] : undefined)), requestId);
  } catch (err) {
    sendJson(res, 502, { error: 'attach_failed', message: `Could not reach the terminal session: ${errorMessage(err)}` });
  }
  return true;
}

function sendOutcome(res: ServerResponse, outcome: 'ok' | 'unknown' | 'already_answered', requestId: string): void {
  if (outcome === 'ok') sendJson(res, 200, { ok: true });
  else if (outcome === 'already_answered') {
    sendJson(res, 409, { error: 'already_answered', message: 'This prompt was already answered (in another tab or the terminal).' });
  } else sendJson(res, 404, { error: 'unknown_request', message: `no pending elicitation with id ${requestId}` });
}
