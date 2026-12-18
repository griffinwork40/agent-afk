/**
 * Routes for ATTACHED sessions: live REPLs in other processes that advertise
 * an attach socket. Intercepted in server.ts dispatch BEFORE the owned-only
 * handlers, so routes.ts keeps its ownership invariant untouched.
 *
 * Contract:
 *   - POST prompt forwards the text RAW (slash commands included: the REPL
 *     dispatches them) and never 409s busy: the REPL queues. 202 { queued }.
 *   - POST commands forwards the input raw the same way and answers with a
 *     no-op CommandResponse, so the composer's command path works unchanged.
 *   - POST interrupt forwards Esc. 200 even when idle (same as owned).
 *   - approve naming a terminal prompt id (`rp_…`) answers it through the
 *     prompt relay (routes.attached.approve.ts); any other approve, and every
 *     choices answer, refuses with 409 `answer_in_terminal`.
 *   - A send/interrupt the REPL REFUSES (ack ok:false: a picker or approval
 *     prompt is open, empty text) answers 409 `terminal_refused` with the
 *     REPL's reason as `message`; an unreachable REPL answers 502.
 * Anything else (owned, not attachable, other routes) returns false and falls
 * through to the regular handlers.
 *
 * @module web-server/routes.attached
 */
import type { ServerResponse } from 'node:http';
import { isSafeLedgerSessionId } from '../paths.js';
import { AttachRejectedError } from '../agent/attach/client.js';
import { errorMessage } from '../utils/errors.js';
import { isRecord } from '../utils/type-guards.js';
import { sendJson } from './routes.js';
import type { AttachManager } from './attach-manager.js';
import type { CommandResponse } from './shared/command-wire.js';
import { handleAttachedApprove } from './routes.attached.approve.js';

const ROUTE = /^\/api\/sessions\/([^/]+)\/(prompt|commands|interrupt|approve|choices\/[^/]+)$/;

export const ANSWER_IN_TERMINAL_MESSAGE =
  'This session runs in a terminal. Answer this prompt there; the browser can send, queue, stop and answer prompts it shows.';

export async function dispatchAttachedRoute(
  attach: AttachManager | undefined,
  owned: ReadonlySet<string>,
  res: ServerResponse,
  path: string,
  method: string,
  readBody: () => Promise<unknown>,
): Promise<boolean> {
  if (!attach || method !== 'POST') return false;
  const match = ROUTE.exec(path);
  if (!match?.[1] || !match[2]) return false;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return false;
  }
  if (!isSafeLedgerSessionId(id) || owned.has(id)) return false;
  if ((await attach.resolve(id)) === undefined) return false;
  const action = match[2];
  if (action === 'approve' && (await handleAttachedApprove(attach, res, await readBody(), id))) return true;
  if (action === 'approve' || action.startsWith('choices/')) {
    sendJson(res, 409, { error: 'answer_in_terminal', message: ANSWER_IN_TERMINAL_MESSAGE });
    return true;
  }
  if (action === 'interrupt') {
    await forward(res, () => attach.interrupt(id), () => sendJson(res, 200, { ok: true }));
    return true;
  }
  const body = await readBody();
  const field = action === 'prompt' ? 'text' : 'input';
  const text = isRecord(body) && typeof body[field] === 'string' ? body[field] : undefined;
  if (text === undefined || text.trim() === '') {
    sendJson(res, 400, { error: 'bad_request', message: `body must be { ${field}: string }` });
    return true;
  }
  await forward(res, () => attach.send(id, text), (result) => {
    if (action === 'prompt') {
      sendJson(res, 202, { ok: true, queued: result.queued });
      return;
    }
    const response: CommandResponse = { blocks: [], control: { kind: 'continue' } };
    sendJson(res, 200, response);
  });
  return true;
}

async function forward<T>(res: ServerResponse, op: () => Promise<T>, ok: (value: T) => void): Promise<void> {
  let value: T;
  try {
    value = await op();
  } catch (err) {
    if (err instanceof AttachRejectedError) {
      sendJson(res, 409, { error: 'terminal_refused', message: `The terminal refused: ${err.message}` });
      return;
    }
    sendJson(res, 502, { error: 'attach_failed', message: `Could not reach the terminal session: ${errorMessage(err)}` });
    return;
  }
  ok(value);
}
