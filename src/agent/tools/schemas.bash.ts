/**
 * Tool schema for the `bash` built-in.
 *
 * Extracted into its own file to satisfy the 350-code-line ratchet on
 * `schemas.ts` (baselined files may shrink, never grow). Imported and
 * re-exported from `schemas.ts` so callers import from the primary module.
 *
 * The description adapts its shell-syntax guidance to whichever shell is
 * active at process start — POSIX `/bin/sh` on macOS/Linux, Git Bash or
 * PowerShell on Windows — so the model generates compatible commands.
 *
 * @module agent/tools/schemas.bash
 */

import type { AnthropicToolDef } from './types.js';
import { bashToolShellGuidance } from '../../utils/resolve-shell.js';

export const bashTool: AnthropicToolDef = {
  name: 'bash',
  category: 'shell',
  concurrencySafe: false,
  description:
    'Execute a shell command and return its stdout and stderr. ' +
    'Use for running programs, installing packages, git operations, and any task that requires a shell. ' +
    'For reading or writing files prefer the typed file tools (read_file, write_file, edit_file, grep, glob): ' +
    'they support per-call user approval and produce structured output. ' +
    `${bashToolShellGuidance()} Long-running commands should use timeout_ms. ` +
    'Do not background with `&` or `nohup`: the call waits on the open output pipe and the process is killed or left untracked. ' +
    'For a program that must keep running while you work (a long search, a model server, a dev server), set run_in_background: true. ' +
    'It returns at once with a job_id and log_path; a <background-process-result> notice arrives when the process exits; ' +
    'inspect it with get_background_job_health and stop it with cancel_background_job. Background jobs end with the session. ' +
    'Output is capped to a ~100KB head+tail view (the start and end are kept, the middle elided with a notice), so the command still runs to completion and you keep the real exit code and the tail (test/build summaries, final errors). For the full body of a verbose command, filter it (`| tail -n`, `--quiet`, narrower flags) or redirect to a file and read slices. Commands emitting extreme output (>8MB) are terminated. ' +
    'On headless sessions (daemon, afk chat, subagents), commands that name credential paths (SSH keys, cloud ' +
    'credentials, AFK config) and interpreter one-liners (python -c, node -e, sh -c, ...) that reference them are ' +
    'blocked; interactive sessions only block commands that may write to the AFK config dir or OS service dirs.',
  input_schema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'The shell command to execute.',
      },
      timeout_ms: {
        type: 'number',
        description:
          'Optional timeout in milliseconds (default 120000, max 600000). ' +
          'The command is killed if it exceeds this duration. ' +
          'Values above the maximum are clamped to the maximum and noted in the tool result. ' +
          'With run_in_background this is the maximum runtime instead (default 7200000 = 2 h, max 86400000 = 24 h, min 1000).',
      },
      run_in_background: {
        type: 'boolean',
        description:
          'Start the command as a supervised background process and return immediately with a job_id. ' +
          'Top-level interactive sessions only. Output goes to a log file, not to this result.',
      },
    },
    required: ['command'],
  },
};
