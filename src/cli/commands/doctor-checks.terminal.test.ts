import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import nodePath from 'path';
import {
  parseTmuxConf,
  checkTmuxTerminal,
  checkHyperCopyCount,
} from './doctor-checks.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(nodePath.join(tmpdir(), 'afk-term-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const installed = () => true;

describe('parseTmuxConf', () => {
  it('detects mouse on and the highest history-limit, ignoring comments', () => {
    const body = '# set -g mouse on\nset -g mouse on\nset -g history-limit 2000\nset-option -g history-limit 50000\n';
    expect(parseTmuxConf(body)).toEqual({ mouseOn: true, historyLimit: 50000 });
  });
  it('reports nothing for an empty or commented-out file', () => {
    expect(parseTmuxConf('# set -g mouse on\n')).toEqual({ mouseOn: false, historyLimit: null });
  });
});

describe('checkTmuxTerminal', () => {
  it('returns null when tmux is not installed', async () => {
    expect(await checkTmuxTerminal({ tmuxInstalled: () => false, homeDir: home })).toBeNull();
  });
  it('fails when ~/.tmux.conf is missing', async () => {
    const c = await checkTmuxTerminal({ tmuxInstalled: installed, homeDir: home });
    expect(c?.state).toBe('fail');
    expect(c?.fix).toContain('afk setup terminal');
  });
  it('warns when mouse is on but scrollback is low', async () => {
    await writeFile(nodePath.join(home, '.tmux.conf'), 'set -g mouse on\nset -g history-limit 2000\n');
    const c = await checkTmuxTerminal({ tmuxInstalled: installed, homeDir: home });
    expect(c?.state).toBe('warn');
    expect(c?.fix).toContain('history-limit 50000');
  });
  it('passes when mouse is on and history-limit >= 10000', async () => {
    await writeFile(nodePath.join(home, '.tmux.conf'), 'set -g mouse on\nset -g history-limit 10000\n');
    expect((await checkTmuxTerminal({ tmuxInstalled: installed, homeDir: home }))?.state).toBe('pass');
  });
});

describe('checkHyperCopyCount', () => {
  it('returns null when ~/.hyper.js is absent', async () => {
    expect(await checkHyperCopyCount({ homeDir: home })).toBeNull();
  });
  it('passes when hyper-copy-count is referenced', async () => {
    await writeFile(nodePath.join(home, '.hyper.js'), 'module.exports = { localPlugins: ["hyper-copy-count"] };');
    expect((await checkHyperCopyCount({ homeDir: home }))?.state).toBe('pass');
  });
  it('warns when hyper-copy-count is missing', async () => {
    await writeFile(nodePath.join(home, '.hyper.js'), 'module.exports = { plugins: [] };');
    const c = await checkHyperCopyCount({ homeDir: home });
    expect(c?.state).toBe('warn');
    expect(c?.fix).toContain('AFK_COPY_COUNT_INDICATOR=1');
  });
});
