import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveStandaloneInstall, standaloneNpmPrefixArgs } from './standalone-install.js';

function touch(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return path;
}

describe('resolveStandaloneInstall', () => {
  let home: string;
  let root: string;
  let execPath: string;
  let entrypoint: string;
  let launcher: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'afk-standalone-')));
    root = join(home, '.local', 'share', 'agent-afk');
    execPath = touch(join(root, 'node', 'bin', 'node'));
    entrypoint = touch(join(root, 'node', 'lib', 'node_modules', 'agent-afk', 'dist', 'cli.mjs'));
    launcher = touch(join(root, 'bin', 'afk'));
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('finds the launcher and npm prefix when running from the install', () => {
    expect(resolveStandaloneInstall({ home, execPath, entrypoint })).toEqual({
      npmPrefix: join(root, 'node'),
      launcher,
    });
    expect(standaloneNpmPrefixArgs({ home, execPath, entrypoint })).toEqual(['--prefix', join(root, 'node')]);
  });

  it('ignores a source checkout run with the private Node', () => {
    const checkout = touch(join(home, 'src', 'dist', 'cli.mjs'));
    expect(resolveStandaloneInstall({ home, execPath, entrypoint: checkout })).toBeUndefined();
  });

  it('ignores another Node running the installed entrypoint', () => {
    const other = touch(join(home, 'other', 'node'));
    expect(resolveStandaloneInstall({ home, execPath: other, entrypoint })).toBeUndefined();
  });

  it('does not match a sibling directory that shares the prefix', () => {
    const sibling = touch(join(root, 'node-old', 'bin', 'node'));
    expect(resolveStandaloneInstall({ home, execPath: sibling, entrypoint })).toBeUndefined();
  });

  it('returns undefined without a launcher or an install', () => {
    rmSync(launcher);
    expect(resolveStandaloneInstall({ home, execPath, entrypoint })).toBeUndefined();
    expect(resolveStandaloneInstall({ home: join(home, 'empty'), execPath, entrypoint })).toBeUndefined();
    expect(standaloneNpmPrefixArgs({ home: join(home, 'empty'), execPath, entrypoint })).toEqual([]);
  });
});
