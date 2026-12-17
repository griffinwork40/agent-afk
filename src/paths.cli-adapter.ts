/** User-scope Gmail paths. Discovery must never invoke a shell or run a candidate. */
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { env } from './config/env.js';
import { getAfkConfigDir, getAfkHome } from './paths.js';

const windows = process.platform === 'win32';
const executable = windows ? 'gog.exe' : 'gog';

export function getGmailPolicyPath(): string {
  return join(getAfkConfigDir(), 'gmail-policy.json');
}

export function getManagedGogBinPath(): string {
  return join(getAfkHome(), 'bin', executable);
}

function absoluteLocal(path: string): boolean {
  // win32.isAbsolute also accepts drive-relative roots and UNC/device paths.
  return windows ? /^[a-z]:[/\\][^:]*$/i.test(path) : isAbsolute(path);
}

function programFiles(): string {
  return join(parse(env.SystemRoot || homedir()).root, 'Program Files');
}

function systemDirs(): string[] {
  if (!windows) return ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/opt/local/bin', '/bin'];
  const programs = programFiles();
  return [join(programs, 'gogcli'), join(programs, 'gog')];
}

function under(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Node's Windows mode bits do not express ACLs. Restrict PATH and resolved
// targets to system application directories and per-user tool locations.
function windowsToolLocation(path: string): boolean {
  const home = homedir();
  const roots = [programFiles(), join(home, 'scoop'), join(home, 'bin'),
    join(home, '.local', 'bin'), join(home, 'AppData', 'Local', 'Programs'),
    join(home, 'AppData', 'Local', 'Microsoft', 'WinGet')];
  return roots.some(root => under(root, path));
}

function safeMode(info: Stats, path: string, ancestor: boolean): boolean {
  if (windows) return true;
  if (info.uid !== 0 && info.uid !== process.getuid?.()) return false;
  if (!(info.mode & 0o022)) return true;
  // Sticky, root-owned temp ancestors protect existing private children, not
  // a binary looked up directly in the shared directory.
  if (ancestor && info.uid === 0 && (info.mode & 0o1000)) return true;
  // Standard Homebrew directory permissions grant write to macOS admin.
  return process.platform === 'darwin' && info.isDirectory() && info.gid === 80 &&
    !(info.mode & 0o002) && /^\/(opt\/homebrew|usr\/local)(\/(bin|Cellar))?$/.test(path);
}

function trustedDirectory(dir: string, managed = false): boolean {
  const cwd = realpathSync.native(process.cwd());
  for (let path = dir; ; path = dirname(path)) {
    const info = statSync(path);
    if (!info.isDirectory() || !safeMode(info, path, path !== dir)) return false;
    if (path === dirname(path)) return true;
    if (path === cwd && (path !== homedir() || (!managed && path === dir))) return false;
    if (basename(path).toLowerCase() === 'node_modules') return false;
    // Homebrew itself is a git checkout, unlike an arbitrary PATH checkout.
    const brew = process.platform === 'darwin' && path === '/opt/homebrew';
    if (!brew && existsSync(join(path, '.git'))) return false;
  }
}

/** Check both discovery and publication against the same managed-directory policy. */
export function trustedGogInstallDir(dir: string): boolean {
  if (!absoluteLocal(dir) || dirname(dir) === parse(dir).root) return false;
  for (const path of [dirname(dir), dir]) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return false;
  }
  // Before mkdir, validate the closest existing ancestor too. Never create
  // children through an existing symlink at the AFK home or bin boundary.
  let parent = dir;
  while (parent !== dirname(parent) && !existsSync(parent)) parent = dirname(parent);
  return trustedDirectory(realpathSync.native(parent), true);
}

function discover(path: string, managed: boolean): string {
  try {
    if (!absoluteLocal(path) || (!managed && windows && !windowsToolLocation(path))) return '';
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry || (managed && !entry.isFile())) return '';
    const target = realpathSync.native(path);
    if (!absoluteLocal(target) || (!managed && windows && !windowsToolLocation(target))) return '';
    const info = statSync(target);
    if (!info.isFile() || !safeMode(info, target, false)) return '';
    accessSync(target, constants.X_OK);
    if (managed) return trustedGogInstallDir(dirname(path)) ? path : '';
    const sourceDir = realpathSync.native(dirname(path));
    if (!trustedDirectory(sourceDir)) return '';
    if (sourceDir !== dirname(target) && !trustedDirectory(dirname(target))) return '';
    return target;
  } catch {
    return ''; // Missing, inaccessible or dangling; never fall back to a bare name.
  }
}

/** Deny-list comparisons only: an override or managed install must not mask other copies. */
export function getPathGogCandidates(): string[] {
  return (env.PATH ?? '').split(delimiter).filter(absoluteLocal).map(dir => join(dir, executable));
}

/** Explicit overrides are authoritative, even if missing. A miss is never PATH-executable. */
export function getGogBinPath(): string {
  const override = env.AFK_GOG_BIN;
  if (override) return absoluteLocal(override) ? override : '';
  const managedPath = getManagedGogBinPath();
  const managed = discover(managedPath, true);
  if (managed) return managed;
  for (const dir of new Set([...systemDirs(), ...(env.PATH ?? '').split(delimiter)])) {
    if (!absoluteLocal(dir)) continue;
    const candidate = join(dir, executable);
    if (candidate === managedPath) continue;
    const found = discover(candidate, false);
    if (found) return found;
  }
  return '';
}
