/**
 * OS-level sandbox wrapper for bash tool spawns (issue #3845).
 *
 * // Contract: wraps a shell command in a platform-appropriate sandbox when
 * // `AFK_BASH_SANDBOX` is set. Three policies are supported:
 * //
 * //   workspace-write  Allow reads everywhere; confine writes to the session
 * //                    cwd/worktree and the child temp dir. Credential paths from
 * //                    the write-denylist floor are always denied.
 * //   read-only        Deny regular-file writes (standard device IO remains).
 * //   off              No-op; sandbox disabled.
 * //
 * // Platform behaviour:
 * //
 * //   macOS   — sandbox-exec -p <profile>. Deprecated in Xcode 14+ but
 * //             functional through macOS 15. Profile uses TinyScheme s-expr syntax.
 * //
 * //   Linux   — bwrap (bubblewrap) from trusted system locations.
 * //
 * //   Windows and every other platform: no mechanism exists. The string-based
 * //             guards remain active regardless of this setting.
 * //
 * // Failure contract: for any policy but 'off', buildSandboxedCommand either
 * // returns a wrapped command or throws; it never returns an unwrapped one.
 * // It throws SandboxUnavailableError only when the platform has no mechanism
 * // or the mechanism is not installed. Every other failure is a different
 * // error. Callers MUST refuse the spawn on any error, with one exception:
 * // spawnBashProcess may run a read-only agent's command unconfined, with a
 * // warning, on SandboxUnavailableError when AFK_BASH_SANDBOX did not
 * // explicitly require a sandbox.
 *
 * @module agent/tools/handlers/bash-sandbox
 */

import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { env } from '../../../config/env.js';
import { canonicalSandboxPath, sandboxWriteFloor, sandboxFloorAncestors, assertDisjointSandboxGrants, sandboxSchemeString } from './bash-sandbox.paths.js';
import { isBwrapKnownAbsent, probeBwrap } from './bash-sandbox.bwrap-probe.js';
import { SandboxUnavailableError } from './bash-sandbox.unavailable.js';

export { _resetBwrapCacheForTests, _forceBwrapUnavailableForTests } from './bash-sandbox.bwrap-probe.js';

// ── Types ─────────────────────────────────────────────────────────────────

/** Validated sandbox policy. */
export type SandboxPolicy = 'workspace-write' | 'read-only' | 'off';

/**
 * Result of {@link buildSandboxedCommand}.
 *
 * When `sandboxed` is false the fields `shell`/`args`/`command` reflect the
 * original unsandboxed invocation. When true, `shell` is the sandbox binary,
 * `args` are the pre-command arguments, and `command` is the original shell
 * command string passed as the final argument.
 */
export interface SandboxedCommand {
  /** The sandbox binary path, or the string `'sh'` tag for POSIX-shell fallback. */
  readonly shell: string;
  /** Arguments to pass to `shell` before the command string. */
  readonly args: readonly string[];
  /** The original shell command string. */
  readonly command: string;
  /** Whether a sandbox wrapper was applied. */
  readonly sandboxed: boolean;
}

// ── Policy parsing ─────────────────────────────────────────────────────────

const VALID_POLICIES = new Set<string>(['workspace-write', 'read-only', 'off']);

/**
 * Parse `AFK_BASH_SANDBOX` from the env object.
 * Returns `undefined` when unset or empty (sandbox disabled).
 * Throws on an unrecognised value.
 */
export function parseSandboxPolicy(): SandboxPolicy | undefined {
  const raw = env.AFK_BASH_SANDBOX;
  if (raw === undefined || raw === '') return undefined;
  const lower = raw.trim().toLowerCase();
  if (!VALID_POLICIES.has(lower)) {
    throw new Error(
      `AFK_BASH_SANDBOX="${raw}" is not a recognised policy. ` +
        `Accepted values: workspace-write | read-only | off.`,
    );
  }
  return lower as SandboxPolicy;
}

// ── macOS sandbox-exec ─────────────────────────────────────────────────────

/**
 * SBPL uses last-matching-rule precedence: all floor denies MUST follow grants.
 * Default allow deliberately preserves git, networking, IPC and ordinary process
 * operations. This is a filesystem write sandbox, not a secret-read sandbox.
 */
function buildMacosProfile(policy: SandboxPolicy, cwd: string, temp: string): string {
  const grants = policy === 'workspace-write' ? [cwd, temp] : [];
  const floor = sandboxWriteFloor();
  return [
    '(version 1)',
    '(allow default)',
    '(allow network*)',
    '(allow file-read*)',
    '(deny file-write*)',
    // Git opens /dev/null O_RDWR. This grants device IO, not regular-file writes.
    '(allow file-write-data (literal "/dev/null"))',
    ...grants.map((p) => `  (allow file-write* (subpath ${sandboxSchemeString(p)}))`),
    ...floor.map((p) => `  (deny file-write* (subpath ${sandboxSchemeString(p)}))`),
    // Prevent moving a protected subtree out from under its pathname deny.
    ...sandboxFloorAncestors(floor).map((p) => `  (deny file-write-unlink (literal ${sandboxSchemeString(p)}))`),
  ].join('\n');
}

/** A `<<` heredoc operator, but not a `<<<` here-string (which dash rejects). */
const HEREDOC_OPERATOR = /(?<!<)<<(?!<)/;

/**
 * Pick the macOS shell for a sandboxed command.
 *
 * // Invariant: a read-only command must need no writable path at all.
 * // macOS /bin/sh is bash 3.2, which stores every heredoc in a temp file under
 * // /var/tmp or /tmp. It ignores TMPDIR for this, so a private per-spawn temp
 * // directory cannot help; only a grant inside a shared directory would.
 * // /bin/dash (shipped with macOS) feeds heredocs through a pipe instead, so
 * // they work under the unchanged zero-grant profile. Use it only for read-only
 * // commands containing a heredoc, which bash could not run here anyway; all
 * // others keep /bin/sh. A false match (`1<<3`, a quoted `<<`) still runs under
 * // the same profile, but in a strictly POSIX shell.
 */
function macosShell(command: string, policy: SandboxPolicy): string {
  const name = policy === 'read-only' && HEREDOC_OPERATOR.test(command) ? 'dash' : 'sh';
  return path.posix.join('/', 'bin', name);
}

/**
 * Build the macOS sandbox-exec invocation.
 *
 * sandbox-exec is invoked as:
 *   /usr/bin/sandbox-exec -p <profile> <shell> -c <originalCommand>
 * where <shell> is /bin/sh, or /bin/dash (see {@link macosShell}).
 *
 * We resolve the shell binary path via POSIX composition (path.posix.join)
 * because this string is a macOS profile argument, not a Node host path. The
 * POSIX-guard rule (R1) fires only on spawn/execFile first-argument literals,
 * not on string values inside an array used as subsequent args.
 */
function buildMacosSandboxedCommand(
  command: string,
  policy: SandboxPolicy,
  cwd: string,
  temp: string,
): SandboxedCommand {
  const profile = buildMacosProfile(policy, cwd, temp);
  // The POSIX shell path is used as an argument to sandbox-exec (not as the
  // spawn command itself), so R1 does not apply here. We use path.posix.join
  // to make the intent explicit and satisfy R3 for any tooling that checks
  // path-construction style.
  const shBin = macosShell(command, policy);
  return {
    shell: path.posix.join('/', 'usr', 'bin', 'sandbox-exec'),
    args: ['-p', profile, shBin, '-c'],
    command,
    sandboxed: true,
  };
}

// ── Linux bwrap ────────────────────────────────────────────────────────────

/** Root is read-only; private proc/dev directories are remounted read-only.
 * Writable mounts must be wholly disjoint from the full live write floor.
 */
function buildLinuxBwrapCommand(
  command: string,
  policy: SandboxPolicy,
  cwd: string,
  temp: string,
  bwrapPath: string,
): SandboxedCommand {
  const root = path.posix.join('/');
  // A host /proc exposes other processes' writable /proc/PID/root aliases.
  // A private PID namespace + read-only proc mount closes that mount escape.
  const proc = path.posix.join('/', 'proc');
  const dev = path.posix.join('/', 'dev');
  const bwrapArgs: string[] = [
    '--ro-bind', root, root, '--cap-drop', 'ALL', '--unshare-pid',
    '--proc', proc, '--remount-ro', proc,
    // A read-only host /dev still permits IO to device nodes (including disks).
    // Expose only inert standard IO devices, in a read-only private directory.
    '--tmpfs', dev,
  ];
  for (const name of ['null', 'zero', 'full', 'random', 'urandom']) {
    const device = path.posix.join(dev, name);
    bwrapArgs.push('--dev-bind', device, device);
  }
  // Preserve standard descriptor aliases before sealing the private /dev.
  for (const [target, name] of [['fd', 'fd'], ['fd/0', 'stdin'], ['fd/1', 'stdout'], ['fd/2', 'stderr']] as const) {
    bwrapArgs.push('--symlink', path.posix.join(proc, 'self', target), path.posix.join(dev, name));
  }
  bwrapArgs.push('--remount-ro', dev);
  if (policy === 'workspace-write') {
    const grants = [...new Set([cwd, temp])];
    // Never let a later grant shadow private proc or expose writable kernel/device
    // interfaces, including ancestor/descendant and canonical-alias grants.
    const kernelRoots = ['proc', 'dev', 'sys'].map((name) => path.posix.join('/', name));
    assertDisjointSandboxGrants(grants, [...sandboxWriteFloor(), ...kernelRoots]);
    for (const grant of grants) bwrapArgs.push('--bind', grant, grant);
  }
  bwrapArgs.push('--', path.posix.join('/', 'bin', 'sh'), '-c');
  return { shell: bwrapPath, args: bwrapArgs, command, sandboxed: true };
}

// ── Platform dispatch ──────────────────────────────────────────────────────

// Shown only when AFK_BASH_SANDBOX required the sandbox: without it, an
// unavailable sandbox does not refuse the command.
const OPT_OUT_HINT =
  'Alternatively, unset AFK_BASH_SANDBOX or set it to "off" to run without sandboxing.';

/**
 * Build a sandboxed command invocation for the current platform and policy.
 *
 * // Contract: throws SandboxUnavailableError when the platform mechanism does not
 * // exist (Windows, other platforms, bwrap not installed on Linux), and a plain
 * // error for everything else. See the failure contract in the module header for
 * // the one caller that may continue after a SandboxUnavailableError.
 *
 * @param command   The raw shell command string from the model.
 * @param policy    The validated sandbox policy (not 'off').
 * @param cwd       Session cwd/worktree root (write-allow scope).
 */
export function buildSandboxedCommand(
  command: string,
  policy: SandboxPolicy,
  cwd: string | undefined,
  childTemp: string = tmpdir(),
): SandboxedCommand {
  if (policy === 'off') {
    return { shell: 'sh', args: [], command, sandboxed: false };
  }

  const platform = process.platform;

  if (platform === 'win32') {
    // Invariant: never return an unwrapped command here; the caller decides.
    throw new SandboxUnavailableError(
      `The "${policy}" bash sandbox is required but the OS-level bash sandbox is not ` +
        `supported on Windows. The sandbox mechanisms (sandbox-exec, bwrap) ` +
        `are macOS/Linux-only. ${OPT_OUT_HINT} ` +
        `Existing string-based path guards remain active regardless of this setting.`,
      'unsupported-platform',
      platform,
    );
  }

  const effectiveCwd = canonicalSandboxPath(cwd ?? process.cwd());
  // Relative TMPDIR is interpreted by the child from its effective cwd.
  const effectiveTemp = canonicalSandboxPath(path.resolve(effectiveCwd, childTemp));
  if (platform === 'darwin') {
    return buildMacosSandboxedCommand(command, policy, effectiveCwd, effectiveTemp);
  }

  // Only Linux supports this bwrap backend.
  if (platform !== 'linux') {
    throw new SandboxUnavailableError(
      `The "${policy}" bash sandbox is required but no sandbox mechanism is supported on ${platform}. ` +
        `${OPT_OUT_HINT} Existing string-based path guards remain active.`,
      'unsupported-platform',
      platform,
    );
  }

  const probe = probeBwrap();
  if (probe.status === 'ready') {
    return buildLinuxBwrapCommand(command, policy, effectiveCwd, effectiveTemp, probe.path);
  }
  if (probe.status === 'broken') {
    // Installed but unusable is not "unavailable": a plain error, so every caller refuses.
    throw new Error(
      `The "${policy}" bash sandbox is required and bubblewrap is installed at ${probe.path}, ` +
        `but "bwrap --version" failed. Repair or reinstall bubblewrap.`,
    );
  }

  throw new SandboxUnavailableError(
    `The "${policy}" bash sandbox is required but no sandbox mechanism is available on this ` +
      `Linux system. Install bubblewrap (bwrap) to enable sandboxing:\n` +
      `  Debian/Ubuntu: sudo apt-get install bubblewrap\n` +
      `  Fedora/RHEL:   sudo dnf install bubblewrap\n` +
      `  Alpine:        sudo apk add bubblewrap\n` +
      `${OPT_OUT_HINT} Existing string-based path guards remain active.`,
    'not-installed',
    platform,
  );
}

/**
 * Return a one-line description of the active sandbox for diagnostics.
 */
export function sandboxDescription(policy: SandboxPolicy): string {
  if (policy === 'off') return 'sandbox: off';
  if (process.platform === 'darwin') return `sandbox: sandbox-exec (${policy})`;
  if (process.platform === 'linux') {
    return isBwrapKnownAbsent() ? 'sandbox: unavailable (bubblewrap not installed)' : `sandbox: bwrap (${policy})`;
  }
  return `sandbox: unavailable on ${process.platform}`;
}
