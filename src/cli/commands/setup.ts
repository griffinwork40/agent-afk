/**
 * `afk setup <target>` — one-shot environment setup wizards.
 *
 *   afk setup              → help listing subcommands
 *   afk setup terminal     → configure tmux mouse/scrollback + Hyper copy-count
 *   afk setup terminal -y  → apply every change without prompting
 *
 * Credentials live under `afk login` (which previously owned the `setup`
 * alias); this group is for terminal/environment ergonomics only.
 *
 * @module cli/commands/setup
 */

import type { Command } from 'commander';
import { createInterface } from 'node:readline/promises';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import nodePath from 'node:path';
import { palette } from '../palette.js';
import {
  isTmuxInstalled,
  parseTmuxConf,
  TMUX_MIN_HISTORY_LIMIT,
} from './doctor-checks.terminal.js';

interface TerminalOpts {
  yes?: boolean;
}

type StepResult = 'ok' | 'skipped' | 'failed' | 'n/a';

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** Ask a Y/n question; default yes. Non-TTY without --yes answers no. */
async function confirm(question: string, opts: TerminalOpts): Promise<boolean> {
  if (opts.yes) return true;
  if (!process.stdin.isTTY) {
    console.log(palette.meta(`  ${question} → skipped (non-interactive; re-run with --yes)`));
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`  ${question} [Y/n] `)).trim().toLowerCase();
    return answer === '' || answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

async function setupTmux(opts: TerminalOpts): Promise<StepResult> {
  console.log(palette.heading('\ntmux'));
  if (!isTmuxInstalled()) {
    console.log(palette.meta('  tmux not installed — skipping'));
    return 'n/a';
  }
  const confPath = nodePath.join(homedir(), '.tmux.conf');
  const { mouseOn, historyLimit } = parseTmuxConf((await readOptional(confPath)) ?? '');
  const limitOk = historyLimit !== null && historyLimit >= TMUX_MIN_HISTORY_LIMIT;
  if (mouseOn && limitOk) {
    console.log(palette.success(`  ✓ mouse on, history-limit ${historyLimit} — already configured`));
    return 'ok';
  }
  if (!(await confirm('Add tmux mouse + scrollback settings?', opts))) {
    console.log(palette.warning('  ✗ tmux left unchanged'));
    return 'skipped';
  }
  // Only append what is missing; a later `set -g` line overrides an earlier one.
  const lines = ['', '# AFK terminal setup — mouse scroll + scrollback'];
  if (!mouseOn) lines.push('set -g mouse on');
  if (!limitOk) lines.push('set -g history-limit 50000');
  try {
    await appendFile(confPath, lines.join('\n') + '\n', 'utf8');
  } catch (err) {
    console.log(palette.error(`  ✗ could not write ${confPath}: ${(err as Error).message}`));
    return 'failed';
  }
  try {
    // Fails harmlessly when no tmux server is running.
    execSync(`tmux source-file ${JSON.stringify(confPath)}`, { stdio: 'ignore' });
    console.log(palette.meta('  reloaded running tmux server'));
  } catch {
    /* no tmux server — settings apply on next tmux start */
  }
  console.log(palette.success(`  ✓ updated ${confPath}`));
  return 'ok';
}

async function setupHyper(opts: TerminalOpts): Promise<StepResult> {
  console.log(palette.heading('\nHyper'));
  const hyperPath = nodePath.join(homedir(), '.hyper.js');
  const localPluginDir = nodePath.join(homedir(), '.hyper_plugins', 'local', 'hyper-copy-count');
  const body = await readOptional(hyperPath);
  if (body === null) {
    console.log(palette.meta('  ~/.hyper.js not found — skipping'));
    return 'n/a';
  }

  const pluginInstalled = existsSync(localPluginDir);
  const pluginInConfig = body.includes('hyper-copy-count');

  // Clone the plugin from GitHub if not already present.
  if (!pluginInstalled) {
    console.log(palette.warning('  ✗ hyper-copy-count not installed'));
    if (await confirm('Clone hyper-copy-count from GitHub into ~/.hyper_plugins/local/?', opts)) {
      try {
        execSync(
          `git clone https://github.com/dragonlightintl/hyper-copy-count.git ${JSON.stringify(localPluginDir)}`,
          { stdio: 'ignore' },
        );
        console.log(palette.success('  ✓ cloned to ~/.hyper_plugins/local/hyper-copy-count'));
      } catch {
        console.log(palette.error('  ✗ git clone failed — clone manually:'));
        console.log(palette.brand('    git clone https://github.com/dragonlightintl/hyper-copy-count ~/.hyper_plugins/local/hyper-copy-count'));
      }
    }
  } else {
    console.log(palette.success('  ✓ hyper-copy-count present in ~/.hyper_plugins/local/'));
  }

  // .hyper.js is arbitrary JS — never auto-edit it; show what to add.
  if (!pluginInConfig) {
    console.log(palette.info('\n  Add to localPlugins in ~/.hyper.js:'));
    console.log(palette.brand('    localPlugins: ["hyper-copy-count"],'));
    console.log(palette.info('  Then restart Hyper.'));
  } else {
    console.log(palette.success('  ✓ hyper-copy-count already in ~/.hyper.js'));
  }

  console.log(palette.info('\n  Enable the AFK copy count indicator:'));
  console.log(palette.brand("    echo 'AFK_COPY_COUNT_INDICATOR=1' >> ~/.afk/config/afk.env"));

  return pluginInConfig && pluginInstalled ? 'ok' : 'skipped';
}

function summaryMark(r: StepResult): string {
  switch (r) {
    case 'ok':
      return palette.success('✓ configured');
    case 'skipped':
      return palette.warning('• action needed');
    case 'failed':
      return palette.error('✗ failed');
    default:
      return palette.meta('– not detected');
  }
}

async function runTerminalSetup(opts: TerminalOpts): Promise<void> {
  console.log(palette.heading('AFK Terminal Setup'));
  const tmux = await setupTmux(opts);
  const hyper = await setupHyper(opts);
  console.log(palette.heading('\nSummary'));
  console.log(`  tmux   ${summaryMark(tmux)}`); // console-ok: segments pre-styled
  console.log(`  Hyper  ${summaryMark(hyper)}`); // console-ok: segments pre-styled
  console.log(palette.meta('\nRun `afk doctor` to verify your setup.'));
  if (tmux === 'failed') process.exitCode = 1;
}

export function registerSetupCommand(program: Command): void {
  const setup = program
    .command('setup')
    .description('Configure your environment for AFK (see subcommands; credentials: `afk login`)');

  setup
    .command('terminal')
    .description('Configure tmux mouse scrollback and the Hyper copy-count indicator')
    .option('-y, --yes', 'Apply all changes without prompting')
    .action(async (opts: TerminalOpts) => {
      await runTerminalSetup(opts);
    });

  setup.action(() => {
    setup.help();
  });
}
