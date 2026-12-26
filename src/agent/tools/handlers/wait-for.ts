/**
 * Handler for the `wait_for` tool.
 *
 * Blocks on an external condition (URL, file, process, or command) without
 * consuming model turns — the poll loop runs entirely in Node. Returns a
 * structured result indicating whether the condition was met, timed out, or
 * cancelled. Timeout is NOT treated as an error so the model can decide to
 * retry or give up.
 *
 * @module agent/tools/handlers/wait-for
 */

import path from 'node:path';
import type { ToolHandler, ToolHandlerContext } from '../types.js';
import { resolveAndContain } from './_cwd-utils.js';
import { checkEgressTarget } from '../../../http-client/egress-guard.js';
import {
  evaluateUrl,
  evaluateFile,
  evaluateProcess,
  evaluateCommand,
} from './wait-for-conditions.js';
import type { WaitCondition } from './wait-for-conditions.js';
import {
  pollUntil,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  MIN_POLL_INTERVAL_MS,
} from './wait-for-poller.js';
import { errorMessage } from '../../../utils/errors.js';
import { isUserWaiting, yieldNotice } from '../user-yield.js';
import { clampNotes, TIMED_OUT_HINT } from './wait-for.limits.js';

// ---------------------------------------------------------------------------
// Input shape
// ---------------------------------------------------------------------------

interface WaitForInput {
  type?: unknown;
  // URL
  url?: unknown;
  method?: unknown;
  expected_status?: unknown;
  body_contains?: unknown;
  // File
  path?: unknown;
  content_contains?: unknown;
  // Process
  pid?: unknown;
  // Command
  command?: unknown;
  cwd?: unknown;
  stdout_contains?: unknown;
  stdout_equals?: unknown;
  // Common
  timeout_ms?: unknown;
  poll_interval_ms?: unknown;
  backoff?: unknown;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function parseInput(
  raw: unknown,
  context: ToolHandlerContext | undefined,
): { condition: WaitCondition; timeoutMs: number; pollIntervalMs: number; backoff: 'none' | 'linear' | 'exponential' } {
  if (typeof raw !== 'object' || raw === null) throw new Error('Input must be an object');
  const input = raw as WaitForInput;

  const type = input.type;
  if (typeof type !== 'string') throw new Error('"type" is required and must be a string');

  // Common options
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (input.timeout_ms !== undefined) {
    if (typeof input.timeout_ms !== 'number' || !Number.isFinite(input.timeout_ms)) {
      throw new Error('"timeout_ms" must be a finite number');
    }
    timeoutMs = Math.min(Math.max(0, input.timeout_ms), MAX_TIMEOUT_MS);
  }

  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  if (input.poll_interval_ms !== undefined) {
    if (typeof input.poll_interval_ms !== 'number' || !Number.isFinite(input.poll_interval_ms)) {
      throw new Error('"poll_interval_ms" must be a finite number');
    }
    pollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, input.poll_interval_ms);
  }

  const VALID_BACKOFFS = ['none', 'linear', 'exponential'] as const;
  let backoff: 'none' | 'linear' | 'exponential' = 'none';
  if (input.backoff !== undefined) {
    if (!VALID_BACKOFFS.includes(input.backoff as 'none')) {
      throw new Error(`"backoff" must be one of: ${VALID_BACKOFFS.join(', ')}`);
    }
    backoff = input.backoff as typeof backoff;
  }

  // Type-specific validation
  switch (type) {
    case 'url': {
      if (typeof input.url !== 'string' || input.url.trim() === '') {
        throw new Error('"url" is required for type "url"');
      }
      // When body_contains is supplied and the caller did not explicitly set a
      // method, default to GET: HEAD responses have no body, so body_contains
      // can never match against a HEAD response.
      const hasBodyContains = input.body_contains !== undefined;
      const method = input.method ?? (hasBodyContains ? 'GET' : 'HEAD');
      if (method !== 'HEAD' && method !== 'GET') {
        throw new Error('"method" must be "HEAD" or "GET"');
      }
      const condition: WaitCondition = {
        type: 'url',
        url: input.url,
        method: method as 'HEAD' | 'GET',
        ...(input.expected_status !== undefined ? { expected_status: Number(input.expected_status) } : {}),
        ...(hasBodyContains ? { body_contains: String(input.body_contains) } : {}),
      };
      return { condition, timeoutMs, pollIntervalMs, backoff };
    }
    case 'file': {
      if (typeof input.path !== 'string' || input.path.trim() === '') {
        throw new Error('"path" is required for type "file"');
      }
      // Resolve relative paths against the session's working directory rather
      // than process.cwd() (which reflects the AFK daemon's CWD, not the
      // project root the model is operating in).
      const base = context?.resolveBase;
      const resolvedPath =
        base !== undefined && !path.isAbsolute(input.path)
          ? path.resolve(base, input.path)
          : input.path;
      const condition: WaitCondition = {
        type: 'file',
        path: resolvedPath,
        // H-2: Pass the workspace root so evaluateFile can apply containment
        // and the read-denylist floor, matching read_file's containment model.
        workspaceRoot: base,
        ...(input.content_contains !== undefined ? { content_contains: String(input.content_contains) } : {}),
      };
      return { condition, timeoutMs, pollIntervalMs, backoff };
    }
    case 'process': {
      if (typeof input.pid !== 'number' || !Number.isInteger(input.pid) || input.pid <= 1) {
        throw new Error('"pid" is required for type "process" and must be an integer > 1');
      }
      const condition: WaitCondition = { type: 'process', pid: input.pid };
      return { condition, timeoutMs, pollIntervalMs, backoff };
    }
    case 'command': {
      if (typeof input.command !== 'string' || input.command.trim() === '') {
        throw new Error('"command" is required for type "command"');
      }
      // Resolve cwd: caller-supplied > context.resolveBase > undefined (process.cwd() fallback in evaluator).
      let resolvedCwd: string | undefined;
      if (input.cwd !== undefined) {
        if (typeof input.cwd !== 'string' || input.cwd.trim() === '') {
          throw new Error('"cwd" must be a non-empty string when provided');
        }
        // Resolve relative cwd against session root, and enforce containment so
        // the model cannot poll inside an arbitrary directory outside the workspace.
        resolvedCwd = resolveAndContain(input.cwd, context, 'read');
      } else {
        resolvedCwd = context?.resolveBase;
      }
      if (input.stdout_contains !== undefined && typeof input.stdout_contains !== 'string') {
        throw new Error('"stdout_contains" must be a string when provided');
      }
      if (input.stdout_equals !== undefined && typeof input.stdout_equals !== 'string') {
        throw new Error('"stdout_equals" must be a string when provided');
      }
      const condition: WaitCondition = {
        type: 'command',
        command: input.command,
        ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
        ...(input.stdout_contains !== undefined ? { stdout_contains: input.stdout_contains as string } : {}),
        ...(input.stdout_equals !== undefined ? { stdout_equals: input.stdout_equals as string } : {}),
      };
      return { condition, timeoutMs, pollIntervalMs, backoff };
    }
    default:
      throw new Error(`Unknown type "${type}". Must be one of: url, file, process, command`);
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/** Longest a single `command` evaluation may run before its child is killed. */
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * Signal for one `command` evaluation: fires on session cancellation, after
 * {@link COMMAND_TIMEOUT_MS}, or at the overall deadline, whichever is first.
 */
function commandSignal(session: AbortSignal, deadlineMs: number): AbortSignal {
  const limit = Math.max(1, Math.min(COMMAND_TIMEOUT_MS, deadlineMs - Date.now()));
  return AbortSignal.any([session, AbortSignal.timeout(limit)]);
}

export const waitForHandler: ToolHandler = async (
  input: unknown,
  signal: AbortSignal,
  context?: ToolHandlerContext,
) => {
  let parsed: ReturnType<typeof parseInput>;
  try {
    parsed = parseInput(input, context);
  } catch (err) {
    return {
      content: errorMessage(err),
      isError: true,
    };
  }

  const { condition, timeoutMs, pollIntervalMs, backoff } = parsed;

  // Eager SSRF pre-flight for URL type — fast-fail on obviously private targets
  // before entering the poll loop. The real per-hop SSRF gate is guardedFetch
  // inside evaluateUrl, which re-validates on every redirect hop and closes the
  // TOCTOU gap where a public URL 302s to a private IP after this check.
  if (condition.type === 'url') {
    const verdict = await checkEgressTarget(condition.url);
    if (!verdict.allowed) {
      return { content: `SSRF guard blocked: ${verdict.reason}`, isError: true };
    }
  }

  // Build evaluator closure for this condition.
  // url/file forward the poller's per-poll AbortSignal so a stalled I/O call is
  // aborted rather than blocking past the overall timeout. A command must not:
  // that signal fires after poll_interval_ms, so any slower command would be
  // killed on every attempt and the wait could never succeed.
  const deadlineMs = Date.now() + timeoutMs;
  const evaluate = (pollSignal: AbortSignal) => {
    switch (condition.type) {
      case 'url':    return evaluateUrl(condition, pollSignal);
      // M-2: Pass pollSignal to evaluateFile so a stalled readFile call is
      // aborted by the per-poll deadline rather than blocking past the overall
      // timeout.
      case 'file':   return evaluateFile(condition, pollSignal);
      case 'process': return Promise.resolve(evaluateProcess(condition, context?.spawnedPidRegistry));
      case 'command': return evaluateCommand(condition, commandSignal(signal, deadlineMs));
    }
  };

  // Yield contract: the dispatcher attaches userAttention only on top-level
  // interactive sessions. When the operator types while we wait, stop and hand
  // the turn back (their message is delivered at end of turn, not mid-turn).
  const attention = context?.userAttention;
  const pollResult = await pollUntil(evaluate, {
    timeout_ms: timeoutMs,
    poll_interval_ms: pollIntervalMs,
    backoff,
    signal,
    ...(attention !== undefined ? { shouldYield: () => isUserWaiting(attention) } : {}),
  });

  const summary =
    `Wait ${pollResult.status}: ${condition.type} condition ` +
    `(${pollResult.elapsed_ms}ms elapsed, ${pollResult.attempts} attempt${pollResult.attempts === 1 ? '' : 's'})` +
    (pollResult.result ? ` — ${pollResult.result.detail}` : '') +
    (pollResult.error ? ` — error: ${pollResult.error}` : '');
  // Clamp notices ride on every outcome (not just timed_out): a succeeded wait
  // that was capped still tells the model its requested value was not honoured.
  const notes = clampNotes(input);
  const noteSuffix = notes.length > 0 ? `\nNote: ${notes.join(' ')}` : '';

  if (pollResult.status === 'yielded_to_user') {
    return {
      content:
        `${summary}. Condition not met yet. ` +
        yieldNotice('Call wait_for again afterward if the condition is still needed.') +
        noteSuffix,
      isError: false,
    };
  }

  const hint = pollResult.status === 'timed_out' ? `. ${TIMED_OUT_HINT}` : '';
  return {
    content: summary + hint + noteSuffix,
    isError: pollResult.status === 'failed',
  };
};
