import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGmailPolicyPath, getGogBinPath, getManagedGogBinPath } from './paths.js';

const fixture = vi.hoisted(() => ({ root: '' }));
// Avoid consulting any host installation; Windows trusts specific per-user locations.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, lstatSync(path: string, options: { throwIfNoEntry: false }) {
    if (/^gog(\.exe)?$/.test(basename(path)) && !path.startsWith(fixture.root + sep)) return undefined;
    return fs.lstatSync(path, options);
  } };
});
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), homedir: () => fixture.root,
}));

let home: string;
let tools: string;
let bin: string;
function executable(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, bin);
  writeFileSync(path, 'fixture', { mode: 0o700 });
  return path;
}

beforeEach(() => {
  fixture.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'gog-paths-')));
  home = join(fixture.root, 'afk');
  tools = join(fixture.root, 'bin');
  bin = process.platform === 'win32' ? 'gog.exe' : 'gog';
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_GOG_BIN', '');
  vi.stubEnv('PATH', tools);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(fixture.root, { recursive: true, force: true });
});

describe('trusted gog discovery', () => {
  it('uses user-scope config and prioritizes explicit override, managed, then PATH', () => {
    expect(getGmailPolicyPath()).toBe(join(home, 'config', 'gmail-policy.json'));
    expect(getManagedGogBinPath()).toBe(join(home, 'bin', bin));
    expect(getGogBinPath()).toBe('');
    const installed = executable(tools);
    expect(getGogBinPath()).toBe(installed);
    const managed = executable(join(home, 'bin'));
    expect(getGogBinPath()).toBe(managed);
    const explicit = join(fixture.root, 'missing', bin);
    vi.stubEnv('AFK_GOG_BIN', explicit);
    expect(getGogBinPath()).toBe(explicit);
    vi.stubEnv('AFK_GOG_BIN', bin);
    expect(getGogBinPath()).toBe('');
  });

  it('rejects relative, empty, checkout, cwd and non-file candidates', () => {
    const repo = join(tools, 'checkout');
    const cwd = join(tools, 'cwd');
    const folder = join(tools, 'folder');
    const deps = join(tools, 'node_modules', '.bin');
    executable(deps);
    executable(repo);
    writeFileSync(join(repo, '.git'), 'gitdir: worktree');
    executable(cwd);
    mkdirSync(join(folder, bin), { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.stubEnv('PATH', ['', '.', 'bin', repo, folder, cwd, deps].join(delimiter));
    expect(getGogBinPath()).toBe('');
  });

  it('does not accept a managed directory junction through PATH either', () => {
    executable(tools);
    mkdirSync(home, { mode: 0o700 });
    const dir = dirname(getManagedGogBinPath());
    symlinkSync(tools, dir, 'junction');
    vi.stubEnv('PATH', dir);
    expect(getGogBinPath()).toBe('');
  });

  it('does not follow managed directory links or PATH links into a project', () => {
    const target = join(tools, 'project');
    executable(target);
    mkdirSync(join(target, '.git'));
    mkdirSync(home);
    symlinkSync(target, dirname(getManagedGogBinPath()), 'junction');
    const alias = join(tools, 'alias');
    symlinkSync(target, alias, 'junction');
    vi.stubEnv('PATH', alias);
    expect(getGogBinPath()).toBe('');
  });

  it('requires executable files without unsafe write permissions or ancestors', () => {
    const dir = join(tools, 'tool');
    const path = executable(dir);
    vi.stubEnv('PATH', dir);
    if (process.platform === 'win32') {
      vi.stubEnv('PATH', dirname(executable(join(fixture.root, 'Downloads'))));
      expect(getGogBinPath()).toBe('');
    } else {
      for (const mode of [0o600, 0o720, 0o702]) {
        chmodSync(path, mode);
        expect(getGogBinPath()).toBe('');
      }
      chmodSync(path, 0o700);
      chmodSync(tools, 0o777);
      expect(getGogBinPath()).toBe('');
      chmodSync(tools, 0o700);
    }
    vi.stubEnv('PATH', dir);
    expect(getGogBinPath()).toBe(path);
  });
});
