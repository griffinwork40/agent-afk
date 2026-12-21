/**
 * Tool schema for the `wait_for` built-in.
 *
 * Extracted into its own file to satisfy the 350-code-line ratchet on
 * `schemas.ts` (baselined files may shrink, never grow). Imported and
 * re-exported from `schemas.ts` so callers import from the primary module.
 *
 * @module agent/tools/schemas.wait-for
 */

import type { AnthropicToolDef } from './types.js';

export const waitForTool: AnthropicToolDef = {
  name: 'wait_for',
  category: 'shell',
  concurrencySafe: true,
  description:
    'Block on an external condition without consuming model turns. The poll loop runs in Node. ' +
    'Condition types: ' +
    '"url" — polls an HTTP/HTTPS endpoint until it returns the expected status (default: any 2xx). ' +
    '"file" — waits until a file exists (and optionally contains a substring). ' +
    '"process" — waits until a PID has exited (process.kill(pid, 0) → ESRCH). Only PIDs this session\'s bash tool spawned ' +
    '(the shell it launched, including the pid returned by bash run_in_background) are accepted; grandchildren and other PIDs are refused. ' +
    '"command" — runs a shell command repeatedly; exit 0 signals the condition is met. ' +
    'Set stdout_contains or stdout_equals to also require specific output (evaluated in Node ' +
    'on the command\'s stdout after exit 0). ' +
    'Canonical CI polling forms: ' +
    '`gh run view <run-id> --json conclusion --jq \'.conclusion\'` with stdout_equals set to "success" ' +
    '(waits for a workflow run to succeed; non-blocking unlike `gh run watch`); ' +
    '`npm view <pkg>@<version> version` with stdout_equals set to the version string ' +
    '(waits for a package version to appear on the registry). ' +
    'Example: stdout_contains set to "completed" with command "gh run list --limit 1 --json status --jq \'.[0].status\'". ' +
    'Note on `gh run view` + stdout_equals: a failed or cancelled run outputs "failure" or ' +
    '"cancelled", which never matches stdout_equals "success" — the poll runs to its full ' +
    'timeout. To stop on any terminal state instead of timing out, poll ' +
    '`gh run view <run-id> --json status --jq \'.status\'` with stdout_equals set to "completed" ' +
    '(every finished run reports it), then read the conclusion with a separate command. ' +
    'Command restrictions: no compound syntax (&&, ||, ;), no redirects, no shell ' +
    'expansion or substitution, and only allowlisted read-only commands (test, ls, cat, ' +
    'grep, git status, gh, npm view …). For file existence/content use type=file; for HTTP use ' +
    'type=url. Set cwd to run the command in a specific directory instead of writing ' +
    '"cd <dir> && <cmd>", which the poll policy refuses. ' +
    'The tool returns when the condition is met, the timeout elapses (status: timed_out), or ' +
    'the session is cancelled (status: cancelled). Timeout is NOT an error — the model can retry. ' +
    'Each call waits at most 600000ms (10 min; default 120000ms = 2 min). Larger timeout_ms ' +
    'values are capped and the result says so; to wait longer, call wait_for again. ' +
    'In interactive sessions the wait also ends early when the user types a message ' +
    '(status: yielded_to_user, not an error): end your turn so the user is heard, then re-issue ' +
    'the wait if still needed. ' +
    'URL waits are SSRF-guarded: private/loopback/link-local/cloud-metadata targets are rejected. ' +
    'Not for background subagent jobs (bg-* ids): their results are delivered automatically, so ' +
    'end your turn instead of waiting on a proxy signal. Never use a never-true command as a sleep. ' +
    'Use timeout_ms and poll_interval_ms to tune wait duration and check frequency.',
  input_schema: {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        enum: ['url', 'file', 'process', 'command'],
        description:
          'What to wait for: url (HTTP endpoint), file (filesystem path), ' +
          'process (PID exit), or command (shell exit 0).',
      },
      url: {
        type: 'string',
        description: 'For url type: the URL to poll (http/https only).',
      },
      method: {
        type: 'string',
        enum: ['HEAD', 'GET'],
        description: 'HTTP method to use (default: HEAD). Use GET when body_contains is set.',
      },
      expected_status: {
        type: 'number',
        description: 'Expected HTTP status code (default: any 2xx).',
      },
      body_contains: {
        type: 'string',
        description: 'Substring that must appear in the response body. Forces method to GET if unset.',
      },
      path: {
        type: 'string',
        description: 'For file type: absolute or relative path to watch.',
      },
      content_contains: {
        type: 'string',
        description: 'For file type: substring the file content must contain.',
      },
      pid: {
        type: 'number',
        description: 'For process type: PID to wait on (must be one this session\'s bash tool spawned). Condition is met when the process exits.',
      },
      command: {
        type: 'string',
        description: 'For command type: shell command to run. Condition is met when it exits 0.',
      },
      stdout_contains: {
        type: 'string',
        description:
          'For command type: condition is met when the command exits 0 AND its stdout ' +
          'contains this substring. Evaluated in Node on the raw stdout bytes decoded as UTF-8. ' +
          'An empty string always matches (every string contains the empty string). ' +
          'Note: stdout is matched raw (not trimmed) — unlike stdout_equals, which trims ' +
          'leading/trailing whitespace before comparing. ' +
          'Example: stdout_contains set to "completed" with command "gh run list --limit 1 --json status --jq \'.[0].status\'".',
      },
      stdout_equals: {
        type: 'string',
        description:
          'For command type: condition is met when the command exits 0 AND its stdout ' +
          '(trimmed of leading/trailing whitespace) equals this string exactly. ' +
          'Note: stdout is trimmed before comparing — unlike stdout_contains, which matches ' +
          'the raw untrimmed stdout. ' +
          'Example: stdout_equals set to "1.2.3" with command "npm view my-pkg@1.2.3 version" ' +
          'to wait for a package version to appear on the registry after publish.',
      },
      cwd: {
        type: 'string',
        description:
          'For command type: working directory to run the command in. ' +
          'Absolute or relative to the session root. Must be within the session\'s ' +
          'allowed roots. Use this instead of "cd <dir> && <cmd>" (which the poll ' +
          'policy refuses). Defaults to the session working directory.',
      },
      timeout_ms: {
        type: 'number',
        description: 'Maximum wait time in milliseconds (default: 120000, max: 600000).',
      },
      poll_interval_ms: {
        type: 'number',
        description: 'Delay between polls in milliseconds (default: 5000, min: 1000).',
      },
      backoff: {
        type: 'string',
        enum: ['none', 'linear', 'exponential'],
        description:
          'Backoff strategy for poll_interval_ms between misses ' +
          '(default: none = fixed interval).',
      },
    },
    required: ['type'],
  },
};
