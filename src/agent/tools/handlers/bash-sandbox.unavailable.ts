/**
 * Typed "the OS sandbox does not exist on this host" signal, and the wording
 * shown when a read-only agent's bash runs without it.
 *
 * // Contract: {@link SandboxUnavailableError} means exactly one thing: this
 * // platform has no supported sandbox mechanism, or the mechanism is not
 * // installed. It is thrown before anything is spawned. A mechanism that is
 * // present but broken, a bad path, a grant conflict or a failing command must
 * // use any other error, because this type is what permits
 * // `spawnBashProcess` to run a read-only agent's command unconfined.
 * // Callers must test the type, never the message text.
 * //
 * // The wording must never call the unconfined mode read-only, protected,
 * // sandboxed or confined: the command-level checks can be missed.
 *
 * @module agent/tools/handlers/bash-sandbox.unavailable
 */

/** Why no sandbox exists on this host. */
export type SandboxUnavailableReason = 'unsupported-platform' | 'not-installed';

export class SandboxUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: SandboxUnavailableReason,
    readonly platform: string,
  ) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

function describeReason(err: SandboxUnavailableError): string {
  if (err.reason === 'not-installed') return 'bubblewrap (bwrap) is not installed in /usr/bin, /usr/local/bin or /usr/sbin';
  return `afk has no OS sandbox for ${err.platform === 'win32' ? 'Windows' : err.platform}`;
}

function describeRemedy(err: SandboxUnavailableError): string {
  const isolate = err.reason === 'not-installed'
    ? 'To get isolation, install bubblewrap (e.g. sudo apt-get install bubblewrap) and restart afk.'
    : 'To get isolation, run afk on macOS, or on Linux with bubblewrap installed.';
  return `${isolate} To refuse unsandboxed bash instead, set AFK_BASH_SANDBOX=read-only (it applies to every agent's bash).`;
}

/** Operator-facing warning, shown once per session. */
export function sandboxUnavailableWarning(err: SandboxUnavailableError): string {
  return (
    `OS sandbox unavailable: ${describeReason(err)}. ` +
    `Filesystem isolation is NOT enforced for bash commands run by read-only agents in this session. ` +
    `Only command-level checks apply, and they can miss commands that write files. ${describeRemedy(err)}`
  );
}

/** Model-facing note for the first unconfined command of one bash handler. */
export function unconfinedCommandNote(err: SandboxUnavailableError): string {
  return (
    `[sandbox unavailable] ${describeReason(err)}. ` +
    `Filesystem isolation is NOT enforced for this command or later bash commands in this session. ` +
    `Only command-level checks apply, and they can miss commands that write files, so do not run anything that writes. ` +
    describeRemedy(err)
  );
}

/** Model-facing note for every later unconfined command. */
export const UNCONFINED_COMMAND_SHORT_NOTE =
  '[sandbox unavailable] Filesystem isolation was NOT enforced for this command; only command-level checks applied.';

/**
 * Per-handler annotator: the first unconfined result carries the full note,
 * later ones the short one. Other results pass through untouched.
 *
 * Invariant: the note is a SUFFIX, so the command's own output or error stays
 * first for readers that look at the head of a result.
 */
export function createUnconfinedAnnotator(): <T extends { content: string }>(
  result: T, err: SandboxUnavailableError | undefined,
) => T {
  let explained = false;
  return (result, err) => {
    if (err === undefined) return result;
    const note = explained ? UNCONFINED_COMMAND_SHORT_NOTE : unconfinedCommandNote(err);
    explained = true;
    return { ...result, content: result.content === '' ? note : `${result.content}\n\n${note}` };
  };
}
