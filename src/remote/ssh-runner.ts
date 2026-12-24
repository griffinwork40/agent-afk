/**
 * Thin SSH transport for `remote_agent`. Injected as an interface so tests can
 * substitute an in-memory fake without spawning processes.
 *
 * Contract: every script is delivered to the remote via stdin and executed as
 * `exec /bin/sh -s`. This bypasses the remote login shell entirely — sshd
 * passes the fixed string `exec /bin/sh -s` to the user's login shell for
 * parsing, which is safe because it contains no caller-supplied data. The
 * script itself arrives on stdin, which ssh pipes directly to the remote process
 * without shell re-parsing. All caller-supplied payloads (prompt, keychain
 * password) are embedded INSIDE the script as quoted heredocs — nothing follows
 * the script on stdin. Options: `BatchMode=yes` (never prompt for a password),
 * `ConnectTimeout=5` (a sleeping host fails fast), and ServerAlive probes (a
 * dead link is noticed within ~45 s, which is what lets the follow loop
 * reconnect).
 *
 * @module remote/ssh-runner
 */

import { spawn } from 'node:child_process';

export interface SshExecResult {
  /** Exit code; `null` when killed by a signal. ssh itself uses 255 for connection failures. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SshExecOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SshStreamOptions {
  signal: AbortSignal;
  /** Called per complete stdout line. Return `'stop'` to end the stream early. */
  onLine: (line: string) => 'continue' | 'stop';
}

export interface SshRunner {
  exec(target: string, script: string, opts?: SshExecOptions): Promise<SshExecResult>;
  stream(target: string, script: string, opts: SshStreamOptions): Promise<SshExecResult>;
}

/** Exit code ssh reports for connection/auth failures. */
export const SSH_CONNECT_FAILURE = 255;

const SSH_OPTIONS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
];
const MAX_STDERR = 16_384;
/**
 * L6-05: Maximum bytes buffered for a single unfinished follow line in the
 * stream transport.  Aligns with the reply cap applied by the tool formatter
 * (capForModel / MODEL_CAP_BYTES = 100_000 in handlers/remote-agent.ts) so a
 * runaway line cannot consume unbounded memory before the formatter clips the
 * final reply.
 */
const MAX_STREAM_BUF = 100_000;

/**
 * Build the argv passed to the local `ssh` binary.
 *
 * The remote command is the fixed string `exec /bin/sh -s`. It contains no
 * caller-supplied data, so the remote login shell (bash, zsh, fish, …) cannot
 * mis-parse it regardless of quoting rules. The script itself is delivered on
 * stdin, which ssh pipes directly to the remote process without shell
 * re-parsing.
 */
export function sshArgs(target: string): string[] {
  return [...SSH_OPTIONS, '--', target, 'exec /bin/sh -s'];
}

function spawnSsh(
  target: string,
  script: string,
  signal: AbortSignal | undefined,
  onStdout: (chunk: string, stop: () => void) => void,
  timeoutMs?: number,
  collectStdout = true,
): Promise<SshExecResult> {
  return new Promise((resolve) => {
    const child = spawn('ssh', sshArgs(target), { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let stopRequested = false;
    const stop = (): void => {
      stopRequested = true;
      if (child.exitCode === null) child.kill('SIGTERM');
    };
    const timer = timeoutMs !== undefined ? setTimeout(stop, timeoutMs) : undefined;
    const onAbort = (): void => stop();
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr });
    };
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => { if (collectStdout) stdout += chunk; onStdout(chunk, stop); });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_STDERR) stderr += chunk;
    });
    child.on('error', (err) => { stderr += String(err.message); finish(null); });
    // Invariant: after a requested stop, settle on 'exit', not 'close'. A
    // grandchild (the remote follow script's backgrounded `tail -f`, or any
    // process ssh left behind) can keep the stdout pipe open indefinitely, so
    // 'close' may never fire; the output we wanted has already been consumed.
    child.on('exit', (code) => {
      if (!stopRequested) return;
      child.stdout.destroy();
      child.stderr.destroy();
      finish(code);
    });
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => { /* remote closed stdin early; exit code reports the failure */ });
    // The script is the complete stdin — all payloads are embedded inside it.
    child.stdin.end(script);
    if (signal?.aborted) stop();
  });
}

/** Default runner backed by the local OpenSSH client. */
export const defaultSshRunner: SshRunner = {
  exec(target, script, opts = {}) {
    return spawnSsh(target, script, opts.signal, () => {}, opts.timeoutMs);
  },
  async stream(target, script, opts) {
    let buf = '';
    let stopped = false;
    const res = await spawnSsh(target, script, opts.signal, (chunk, stop) => {
      if (stopped) return;
      buf += chunk;
      // L6-05: cap the per-line accumulator so a line without a newline cannot
      // grow the buffer without bound.  When the cap is hit, truncate to the
      // cap and emit the truncated fragment as a complete line so the event
      // collector can handle (and discard) it gracefully.
      if (buf.length > MAX_STREAM_BUF) {
        const truncated = buf.slice(0, MAX_STREAM_BUF);
        buf = buf.slice(MAX_STREAM_BUF);
        if (opts.onLine(truncated) === 'stop') { stopped = true; stop(); return; }
      }
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (opts.onLine(line) === 'stop') { stopped = true; stop(); return; }
        nl = buf.indexOf('\n');
      }
    }, undefined, false);
    // Keep only the trailing fragment in the result; full lines went to onLine.
    return { ...res, stdout: buf };
  },
};
