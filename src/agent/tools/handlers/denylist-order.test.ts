/**
 * Pins the ORDER of both builtin denylists, and the static read exception when
 * two builtin roots resolve to the same directory.
 *
 * A refusal names the first matching root, so moving an entry changes what
 * operators see even though the same paths stay blocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { safeRealpath } from './write-denylist.js';

const realPlatform = process.platform;
let home: string;

/** Import both lists fresh: they are built once, at module load. */
async function load(platform: NodeJS.Platform = realPlatform) {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.resetModules();
  vi.doMock('os', async () => {
    const actual = await vi.importActual<typeof import('os')>('os');
    const patched = { ...actual, homedir: () => home };
    return { ...patched, default: patched };
  });
  const read = await import('./read-denylist.js');
  const write = await import('./write-denylist.js');
  const short = (list: readonly string[], prefix: string): string[] =>
    list.map((p) => p.replace(prefix, '~'));
  return {
    isReadDenied: read.isReadDenied,
    read: short(read.BUILTIN_READ_DENYLIST, write.safeRealpath(home)),
    write: short(write.BUILTIN_WRITE_DENYLIST, home),
  };
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'afk-denylist-order-')));
  vi.stubEnv('USERPROFILE', 'W:\\user');
  vi.stubEnv('APPDATA', 'W:\\roaming');
  vi.stubEnv('LOCALAPPDATA', 'W:\\local');
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  vi.doUnmock('os');
  vi.resetModules();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const READ = [
  '~/.aws', '~/.gnupg', '~/.config/gcloud', '~/.afk/config', '~/.npmrc', '~/.docker/config.json',
  '~/.git-credentials', '~/.netrc', '~/.config/gh/hosts.yml', '~/.kube/config',
  '/etc/shadow', '/etc/sudoers', '/private/etc/master.passwd', '~/.password-store',
  ...['Google/Chrome', 'Chromium', 'BraveSoftware', 'Microsoft Edge', 'Arc', 'Firefox'].map(
    (name) => `~/Library/Application Support/${name}`,
  ),
];
const READ_WIN32 = [
  'W:\\user\\.aws', 'W:\\user\\.gnupg',
  'W:\\roaming\\gcloud', 'W:\\roaming\\Docker', 'W:\\roaming\\Mozilla\\Firefox',
  'W:\\local\\Google\\Chrome', 'W:\\local\\Chromium', 'W:\\local\\BraveSoftware', 'W:\\local\\Microsoft\\Edge',
];
const WRITE = [
  '~/.aws', '~/.gnupg', '~/.config/gcloud',
  '/etc', '/System', '/private/etc', '/usr/local/etc',
  '~/.afk/config', '~/.afk/state', '~/.npmrc', '~/.docker/config.json',
  '~/Library/LaunchAgents', '~/Library/LaunchDaemons', '/Library/LaunchAgents', '/Library/LaunchDaemons',
  '~/.config/systemd',
];
const WRITE_WIN32 = ['W:\\roaming\\gcloud', 'W:\\roaming\\Docker', 'W:\\user\\.aws', 'W:\\user\\.gnupg'];

describe('builtin denylist order', () => {
  it('is stable on POSIX', async () => {
    const lists = await load('linux');
    expect(lists.read).toEqual(READ);
    expect(lists.write).toEqual(WRITE);
  });

  it('is stable on win32', async () => {
    const lists = await load('win32');
    expect(lists.read).toEqual([...READ, ...READ_WIN32]);
    expect(lists.write).toEqual([...WRITE, ...WRITE_WIN32]);
  });
});

describe('static read exception with two roots on one directory', () => {
  it('keeps mcp.json readable, and its siblings denied', async () => {
    const config = join(home, '.afk', 'config');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'mcp.json'), '{}');
    // Stands in for a dotfiles alias where ~/.aws is symlinked to ~/.afk/config,
    // producing two builtin entries that resolve to the same directory.
    symlinkSync(config, join(home, '.aws'), 'junction');
    // Guard: both paths must resolve to the same real directory, otherwise the
    // test does not exercise the two-roots-on-one-directory exclusion at all.
    expect(safeRealpath(join(home, '.aws'))).toBe(safeRealpath(config));
    const { isReadDenied } = await load();
    expect(isReadDenied(join(config, 'mcp.json')).denied).toBe(false);
    expect(isReadDenied(join(config, 'afk.env')).denied).toBe(true);
  });
});
